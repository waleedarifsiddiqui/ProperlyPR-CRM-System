import { and, count, eq, gte, isNull, lt, ne, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, tasks, users } from "@/db/schema";
import { needsHelp, needsHelpText, rampAt, rampLabel, type NeedsHelpFlag } from "@/lib/goal-ramps";
import { GOAL_METRIC_INFO, GOAL_METRICS, isWorkingDay, paceFor, periodRange, weekStart, type GoalMetric } from "@/lib/goals";
import { isUuid } from "@/lib/lead-query";
import {
  scorecardHref,
  type ScorecardDiscipline,
  type ScorecardGoal,
  type ScorecardTrendRow,
  type ScorecardView,
  type ScorecardWeek,
} from "@/lib/scorecard";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { requireUser } from "./auth";
import { loadRepContests } from "./contests";
import { NotFoundError } from "./errors";
import { goalHistory, goalOnFrom, listHref, metricCounts, rampHistory, streakFor } from "./goals";
import { displayName } from "./lead-summary";
import { obligationKind, obligationTask, obligationTaskJoin, leadStateSql } from "./obligation";

/**
 * Unit 4.5b (done rules docs/done/reporting.md 15, 4 and 17): the per-rep
 * scorecard for 1-on-1s, at /leaderboard/[userId].
 *
 * Who sees it: an admin opens any approved rep's; a rep opens only their own.
 * Anyone else, an unknown id, an admin's id or a rep who isn't approved: not
 * found (`NotFoundError`, the page calls `notFound()`), so no other person's
 * number is ever sent to a rep. The needs-help flags are filled in only for
 * an admin ("flagged to admins only").
 *
 * What it shows, all US Eastern and counted exactly as 4.5a counts
 * (src/server/goals.ts `metricCounts`):
 * - the four goals in force today (a ramp goal while it lasts, "Ramp goal
 *   (week 2 of 6)"), the count in the current period and the pace;
 * - a 4-week trend: the count for each of the last 4 weeks (Monday to
 *   Sunday, this week so far) against the goal then in force (the goal
 *   history and ramps, as `goalFor`): for calls, the sum of each working
 *   day's calls-per-day goal; for meetings, the weekly goal on the week's
 *   last day counted; deals won and revenue show each week's count with no
 *   goal (a monthly goal doesn't split into weeks);
 * - follow-up discipline: 4.3a's Sales Analytics (`origin/unit/4.3a`) isn't
 *   at this unit's base, so this computes the same definitions itself from
 *   `tasks` and the shared obligation (src/server/obligation.ts): steps (not
 *   custom tasks) marked done on time (at or before due) or late, credited to
 *   who marked them done, else the owner, per week; open steps the rep owns
 *   that are past due now; and the rep's leads that owe nothing next now
 *   (obligation kind 'none', leaving out Trash, Closed for now and Never
 *   called, where nothing is owed by design);
 * - the daily call streak, and the upcoming and running contests they are in
 *   (their own rank and count only).
 *
 * Reads only (rule 17), except that reading closes a contest whose end date
 * has passed (`settleEndedContests`, a `contests` row).
 */

type Reader = Database;

const WHEN: Record<"day" | "week" | "month", string> = { day: "today", week: "this week", month: "this month" };

/** The rep the scorecard is about, if the viewer may open it. */
async function scorecardSubject(db: Reader, viewer: { id: string; role: string }, userId: unknown): Promise<{ id: string; name: string }> {
  if (typeof userId !== "string" || !isUuid(userId)) throw new NotFoundError();
  // A rep: only their own (checked before any read, so another person's existence isn't revealed either).
  if (viewer.role !== "admin" && userId !== viewer.id) throw new NotFoundError();
  const [row] = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row || row.role !== "rep" || row.status !== "approved") throw new NotFoundError();
  return { id: row.id, name: displayName(row) ?? row.email };
}

/** The last 4 weeks, Monday to Sunday, oldest first; the current one runs to today. */
function lastFourWeeks(today: string): ScorecardWeek[] {
  const thisWeek = weekStart(today);
  return [3, 2, 1, 0].map((back) => {
    const from = addDays(thisWeek, -7 * back);
    const current = back === 0;
    return { from, to: current ? today : addDays(from, 6), current };
  });
}

/** Steps done on time and late per week, credited to who marked them done (else the owner). */
async function stepsDonePerWeek(db: Reader, userId: string, weeks: ScorecardWeek[]): Promise<{ onTime: number; late: number }[]> {
  return Promise.all(
    weeks.map(async (week) => {
      const [row] = await db
        .select({
          onTime: sql<number>`count(*) filter (where ${tasks.completedAt} <= ${tasks.dueAt})`.mapWith(Number),
          late: sql<number>`count(*) filter (where ${tasks.completedAt} > ${tasks.dueAt})`.mapWith(Number),
        })
        .from(tasks)
        .where(
          and(
            eq(tasks.status, "done"),
            ne(tasks.type, "custom"),
            sql`coalesce(${tasks.completedById}, ${tasks.ownerId}) = ${userId}`,
            gte(tasks.completedAt, easternInstant(week.from)),
            lt(tasks.completedAt, easternInstant(addDays(week.to, 1))),
          ),
        );
      return { onTime: row?.onTime ?? 0, late: row?.late ?? 0 };
    }),
  );
}

async function loadDiscipline(db: Reader, userId: string, weeks: ScorecardWeek[], now: Date, today: string): Promise<ScorecardDiscipline> {
  const [perWeek, [overdue], [without]] = await Promise.all([
    stepsDonePerWeek(db, userId, weeks),
    db
      .select({ n: count() })
      .from(tasks)
      .innerJoin(leads, eq(tasks.leadId, leads.id))
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(
        and(
          eq(tasks.status, "open"),
          ne(tasks.type, "custom"),
          eq(tasks.ownerId, userId),
          lt(tasks.dueAt, now),
          // Unit 5.5a (cadences.md 2): a step paused after the lead replied isn't due, so it isn't overdue either.
          isNull(tasks.pausedAt),
          isNull(leads.deletedAt),
          isNull(organizations.deletedAt),
        ),
      ),
    db
      .select({ n: count() })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(obligationTask, obligationTaskJoin)
      .where(
        and(
          eq(leads.assignedRepId, userId),
          isNull(leads.deletedAt),
          isNull(organizations.deletedAt),
          sql`${obligationKind} = 'none'`,
          sql`${leadStateSql(today)} not in ('in_trash', 'closed_for_now', 'never_called')`,
        ),
      ),
  ]);
  return { weeks: perWeek, overdueNow: Number(overdue?.n ?? 0), withoutNextStep: Number(without?.n ?? 0) };
}

/**
 * One rep's scorecard. `NotFoundError` for anyone the viewer may not see (see
 * the file comment).
 */
export async function getScorecard(userId: unknown, options: { now?: Date } = {}): Promise<ScorecardView> {
  const viewer = await requireUser();
  const now = options.now ?? new Date();
  const db = await getDb();
  const rep = await scorecardSubject(db, viewer, userId);
  const admin = viewer.role === "admin";
  const today = easternDate(now);
  const weeks = lastFourWeeks(today);

  const ramps = await rampHistory(db, [rep.id]);
  const histories = new Map(await Promise.all(GOAL_METRICS.map(async (m) => [m, await goalHistory(db, m, "rep", rep.id)] as const)));
  const goalOn = (metric: GoalMetric) => goalOnFrom(histories.get(metric) ?? [], ramps.get(`${rep.id}:${metric}`) ?? []);

  // The four goals now.
  const goals: ScorecardGoal[] = [];
  const flags: NeedsHelpFlag[] = [];
  let callGoal: number | null = null;
  for (const metric of GOAL_METRICS) {
    const info = GOAL_METRIC_INFO[metric];
    const range = periodRange(info.period, today);
    const target = goalOn(metric)(today);
    if (metric === "calls_per_day") callGoal = target;
    const ramp = rampAt(ramps.get(`${rep.id}:${metric}`) ?? [], today);
    const done = (await metricCounts(db, metric, range, [rep.id])).get(rep.id) ?? 0;
    goals.push({
      metric,
      label: info.label,
      target,
      ramp: ramp ? rampLabel(ramp, today) : null,
      done,
      when: WHEN[info.period],
      pace: target !== null ? paceFor(metric, target, done, today) : null,
      href: listHref(metric, range, rep.id, viewer),
    });
    // Admins only (reporting.md 15): the rep's own scorecard never carries a flag.
    if (admin && target !== null) {
      const flag = needsHelp(metric, target, done, today);
      if (flag) flags.push({ ...flag, userId: rep.id, name: rep.name, text: needsHelpText(rep.name, flag), href: scorecardHref(rep.id) });
    }
  }

  // The 4-week trend, against the goal then in force.
  const trend: ScorecardTrendRow[] = [];
  for (const metric of GOAL_METRICS) {
    const info = GOAL_METRIC_INFO[metric];
    const on = goalOn(metric);
    const rampsOf = ramps.get(`${rep.id}:${metric}`) ?? [];
    const cells = await Promise.all(
      weeks.map(async (week) => {
        const counted = (await metricCounts(db, metric, { from: week.from, to: addDays(week.to, 1) }, [rep.id])).get(rep.id) ?? 0;
        const days = Array.from({ length: 7 }, (_, i) => addDays(week.from, i)).filter((d) => d <= week.to);
        let goal: number | null = null;
        if (metric === "calls_per_day") {
          const working = days.filter(isWorkingDay);
          const goals = working.map(on);
          goal = goals.some((g) => g !== null) ? goals.reduce<number>((sum, g) => sum + (g ?? 0), 0) : null;
        } else if (metric === "meetings_per_week") {
          goal = on(week.to);
        } else {
          // Monthly goals don't split into weeks.
          goal = null;
        }
        return { count: counted, goal, ramp: days.some((d) => rampAt(rampsOf, d) !== null) };
      }),
    );
    trend.push({ metric, label: info.label, cells });
  }

  const [discipline, streak, contests] = await Promise.all([
    loadDiscipline(db, rep.id, weeks, now, today),
    streakFor(db, rep.id, today),
    loadRepContests(db, rep.id, today),
  ]);

  return {
    today,
    rep,
    admin,
    self: viewer.id === rep.id,
    goals,
    weeks,
    trend,
    discipline,
    streak,
    callGoal,
    contests,
    flags,
  };
}
