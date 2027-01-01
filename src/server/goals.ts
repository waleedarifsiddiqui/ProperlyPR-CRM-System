import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, goalRamps, goalSettings, goals, leads, leadStatusHistory, organizations, users } from "@/db/schema";
import { WON_STATUSES } from "@/lib/deal";
import {
  isCalendarDate,
  needsHelp,
  needsHelpText,
  parseRampWeeks,
  RAMP_START_WINDOW_DAYS,
  rampAt,
  rampEnd,
  rampLabel,
  type NeedsHelpFlag,
  type RampEntry,
  type RampLabel,
} from "@/lib/goal-ramps";
import { isUuid } from "@/lib/lead-query";
import { scorecardHref } from "@/lib/scorecard";
import {
  computeStreak,
  DEFAULT_LEADERBOARD_METRIC,
  GOAL_METRIC_INFO,
  GOAL_METRICS,
  goalAt,
  isGoalMetric,
  isGoalScope,
  isLeaderboardPeriod,
  leaderboardRange,
  paceFor,
  parseGoalTarget,
  periodRange,
  rankBoard,
  streakWindowStart,
  type DateRange,
  type GoalHistoryEntry,
  type GoalMetric,
  type GoalCellEntry,
  type GoalCellView,
  type GoalScope,
  type GoalsSettingsView,
  type LeaderboardBase,
  type LeaderboardPeriod,
  type LeaderboardView,
  type MyGoalLine,
  type PaceView,
  type RampView,
  type Streak,
  type TeamGoalLine,
} from "@/lib/goals";
import { addDays, daysBetween, easternDate, easternInstant } from "@/lib/time";
import { requireAdmin, requireUser, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { InvalidInputError } from "./errors";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Unit 4.5a (done rules docs/done/reporting.md 11, 12, 13 and 17): goals and
 * quotas, pace on Today, the team goal, the leaderboard and streaks. Every
 * number is computed live from the stored rows; there is no job and no
 * stored counter. Nothing here writes to leads, calls or tasks (rule 17):
 * the only writes are a new `goals` row (`setGoal`) and the leaderboard's
 * default metric (`setLeaderboardMetric`), both admins only.
 *
 * Who is counted: **active reps**, users with role Rep and status Approved
 * (pending and disabled people are left out; admins aren't on the board).
 *
 * What counts, per rep, in US Eastern calendar periods (src/lib/goals.ts):
 * - **Calls made** (calls per day): `calls` rows with `direction =
 *   'outgoing'` (JustCall's word for outbound), `missed = false`, whose
 *   JustCall agent is the rep (`agentUserId`), started (`startedAt`) during
 *   the period. Answered or not: a dial is a call made. Calls from both
 *   JustCall and the Sales Dialer count; calls JustCall hasn't reported yet
 *   don't.
 * - **Meetings booked** (per week): the rep's own status changes to Meeting
 *   booked (`lead_status_history`, kind `status_change`, `toStatus =
 *   'meeting_booked'`, `changedById` the rep) from another status, during the
 *   period. Every way a person books a meeting writes one (the outcome
 *   buttons, the status box, the board, a bulk change and booking on the
 *   company calendar, which logs Meeting booked through the same path);
 *   logging Meeting booked again on a lead already in it (a reschedule) is
 *   not a new meeting. A JustCall "Appointment Booked" disposition has no
 *   author in the CRM, so it isn't credited to anyone.
 * - **Deals won** (per month): leads whose status the rep changed to Won
 *   (unit 4.1b; `WON_STATUSES` in src/lib/deal.ts) from another status
 *   (`lead_status_history`, kind `status_change`, `changedById` the rep),
 *   during the period, credited like meetings booked. Each lead counts once
 *   per rep, and only while it is still Won and not in Trash (a Won put back
 *   with the toast's Undo, or moved on, no longer counts; the same rule as
 *   the Forecast's "Won so far", src/server/forecast.ts).
 * - **Revenue** (per month): the sum of those won leads' deal values
 *   (`leads.deal_value_cents`, unit 4.1), in whole US dollars (the cents
 *   summed, then rounded). A won lead with no deal value counts $0 toward
 *   revenue (it still counts as a deal won).
 *
 * Unit 4.5b (done rules reporting.md 14–17): contests (src/server/contests.ts)
 * and the scorecard (src/server/scorecard.ts) count through `metricCounts`
 * here, so every number means the same everywhere. Ramp goals: `goalFor`
 * reads a rep's ramp (`goal_ramps`) first, so Today's pace, the team goal,
 * the streak and the scorecard use the ramp while it lasts (the leaderboard
 * still ranks raw counts); Settings keeps showing and setting the normal goal
 * (`normalGoalFor`). The needs-help flag (admins' Today) is computed live in
 * `loadTodayPace`. The writes added: `goal_ramps` rows (`setRamp`,
 * `endRamp`) and the `goal_settings` celebrations switch (`setCelebrations`),
 * admins only.
 */

type Reader = Database | Tx;

const RANGE_LABEL: Record<"day" | "week" | "month", string> = { day: "today", week: "this week", month: "this month" };

/** The people on the board and in the team goal: approved reps, by name. */
export async function activeReps(db: Reader): Promise<{ id: string; name: string }[]> {
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.role, "rep"), eq(users.status, "approved")))
    .orderBy(asc(users.name), asc(users.email));
  return rows.map((r) => ({ id: r.id, name: displayName(r) ?? r.email }));
}

/**
 * The goal in force on `onDate` for one rep or the team (reporting.md 11):
 * the row with the latest `effectiveFrom` on or before the date, the latest
 * written first. Null: no goal (never set, or removed).
 *
 * Unit 4.5b (reporting.md 15, "a ramp goal replaces the normal goal while it
 * lasts"): for a rep, a ramp in force on the date (`goal_ramps`) comes first.
 */
export async function goalFor(db: Reader, metric: GoalMetric, scope: GoalScope, userId: string | null, onDate: string): Promise<number | null> {
  if (scope === "rep" && userId) {
    const ramp = await rampFor(db, metric, userId, onDate);
    if (ramp) return ramp.target;
  }
  return normalGoalFor(db, metric, scope, userId, onDate);
}

/** The normal goal (`goals` only, no ramp) in force on `onDate`: what Settings sets and shows. */
async function normalGoalFor(db: Reader, metric: GoalMetric, scope: GoalScope, userId: string | null, onDate: string): Promise<number | null> {
  const [row] = await db
    .select({ target: goals.target })
    .from(goals)
    .where(
      and(
        eq(goals.metric, metric),
        eq(goals.scope, scope),
        scope === "team" || !userId ? isNull(goals.userId) : eq(goals.userId, userId),
        lte(goals.effectiveFrom, onDate),
      ),
    )
    .orderBy(desc(goals.effectiveFrom), desc(goals.createdAt), desc(goals.id))
    .limit(1);
  return row?.target ?? null;
}

/**
 * Unit 4.5b: the ramp in force on `onDate` for one rep and metric (`startsOn`
 * ≤ date < `endsOn`, the latest written first), or null.
 */
export async function rampFor(db: Reader, metric: GoalMetric, userId: string, onDate: string): Promise<(RampEntry & { label: RampLabel }) | null> {
  const [row] = await db
    .select({ target: goalRamps.target, startsOn: goalRamps.startsOn, endsOn: goalRamps.endsOn, weeks: goalRamps.weeks, createdAt: goalRamps.createdAt })
    .from(goalRamps)
    .where(and(eq(goalRamps.userId, userId), eq(goalRamps.metric, metric), lte(goalRamps.startsOn, onDate), gt(goalRamps.endsOn, onDate)))
    .orderBy(desc(goalRamps.createdAt), desc(goalRamps.id))
    .limit(1);
  if (!row) return null;
  const entry = { ...row, createdAt: row.createdAt.toISOString() };
  return { ...entry, label: rampLabel(entry, onDate) };
}

/** Unit 4.5b: every ramp row of some reps for one metric (or all metrics), keyed `userId:metric`, for `rampAt`. */
export async function rampHistory(db: Reader, userIds: readonly string[], metric?: GoalMetric): Promise<Map<string, RampEntry[]>> {
  const result = new Map<string, RampEntry[]>();
  if (userIds.length === 0) return result;
  const rows = await db
    .select({
      userId: goalRamps.userId,
      metric: goalRamps.metric,
      target: goalRamps.target,
      startsOn: goalRamps.startsOn,
      endsOn: goalRamps.endsOn,
      weeks: goalRamps.weeks,
      createdAt: goalRamps.createdAt,
    })
    .from(goalRamps)
    .where(and(inArray(goalRamps.userId, [...userIds]), metric ? eq(goalRamps.metric, metric) : undefined))
    .orderBy(asc(goalRamps.startsOn), asc(goalRamps.createdAt));
  for (const row of rows) {
    const key = `${row.userId}:${row.metric}`;
    const list = result.get(key) ?? [];
    list.push({ target: row.target, startsOn: row.startsOn, endsOn: row.endsOn, weeks: row.weeks, createdAt: row.createdAt.toISOString() });
    result.set(key, list);
  }
  return result;
}

/** The ramp label of one rep and metric on `onDate` from `rampHistory`'s map, or null. */
function rampLabelFrom(ramps: Map<string, RampEntry[]>, userId: string, metric: GoalMetric, onDate: string): RampLabel | null {
  const ramp = rampAt(ramps.get(`${userId}:${metric}`) ?? [], onDate);
  return ramp ? rampLabel(ramp, onDate) : null;
}

/** The instants an Eastern date range covers: [start of `from`, start of `to`). */
function instants(range: DateRange): { start: Date; end: Date } {
  return { start: easternInstant(range.from), end: easternInstant(range.to) };
}

/**
 * Each rep's count of one metric over an Eastern date range (see the file
 * comment for what counts). Reps with nothing have no entry.
 */
export async function metricCounts(db: Reader, metric: GoalMetric, range: DateRange, userIds: readonly string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (userIds.length === 0) return result;
  const { start, end } = instants(range);
  if (metric === "calls_per_day") {
    const rows = await db
      .select({ userId: calls.agentUserId, n: count() })
      .from(calls)
      .where(
        and(
          eq(calls.direction, "outgoing"),
          eq(calls.missed, false),
          inArray(calls.agentUserId, [...userIds]),
          gte(calls.startedAt, start),
          lt(calls.startedAt, end),
        ),
      )
      .groupBy(calls.agentUserId);
    for (const row of rows) if (row.userId) result.set(row.userId, Number(row.n));
    return result;
  }
  if (metric === "deals_won_per_month" || metric === "revenue_per_month") {
    const won = [...WON_STATUSES];
    // One row per (rep, lead): a lead won twice in the month by the same rep counts once.
    const rows = await db
      .selectDistinct({ userId: leadStatusHistory.changedById, leadId: leads.id, cents: leads.dealValueCents })
      .from(leadStatusHistory)
      .innerJoin(leads, eq(leadStatusHistory.leadId, leads.id))
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(
        and(
          eq(leadStatusHistory.kind, "status_change"),
          inArray(leadStatusHistory.toStatus, won),
          sql`${leadStatusHistory.fromStatus} is distinct from ${leadStatusHistory.toStatus}`,
          inArray(leadStatusHistory.changedById, [...userIds]),
          gte(leadStatusHistory.createdAt, start),
          lt(leadStatusHistory.createdAt, end),
          // Still Won and not in Trash, as the Forecast's "Won so far".
          inArray(leads.status, won),
          isNull(leads.deletedAt),
          isNull(organizations.deletedAt),
        ),
      );
    const cents = new Map<string, number>();
    for (const row of rows) {
      if (!row.userId) continue;
      result.set(row.userId, (result.get(row.userId) ?? 0) + 1);
      cents.set(row.userId, (cents.get(row.userId) ?? 0) + Number(row.cents ?? 0));
    }
    if (metric === "revenue_per_month") {
      // Whole US dollars; a won lead with no deal value adds nothing.
      for (const [id, c] of cents) result.set(id, Math.round(c / 100));
    }
    return result;
  }
  // meetings_per_week
  const rows = await db
    .select({ userId: leadStatusHistory.changedById, n: count() })
    .from(leadStatusHistory)
    .where(
      and(
        eq(leadStatusHistory.kind, "status_change"),
        eq(leadStatusHistory.toStatus, "meeting_booked"),
        sql`${leadStatusHistory.fromStatus} is distinct from 'meeting_booked'`,
        inArray(leadStatusHistory.changedById, [...userIds]),
        gte(leadStatusHistory.createdAt, start),
        lt(leadStatusHistory.createdAt, end),
      ),
    )
    .groupBy(leadStatusHistory.changedById);
  for (const row of rows) if (row.userId) result.set(row.userId, Number(row.n));
  return result;
}

/** One rep's outgoing calls per Eastern day since `from` (YYYY-MM-DD → count), for the streak. */
async function callsPerDay(db: Reader, userId: string, from: string, to: string): Promise<Map<string, number>> {
  const { start, end } = instants({ from, to });
  const day = sql<string>`to_char(${calls.startedAt} at time zone 'America/New_York', 'YYYY-MM-DD')`;
  const rows = await db
    .select({ day, n: count() })
    .from(calls)
    .where(
      and(
        eq(calls.direction, "outgoing"),
        eq(calls.missed, false),
        eq(calls.agentUserId, userId),
        gte(calls.startedAt, start),
        lt(calls.startedAt, end),
      ),
    )
    .groupBy(day);
  return new Map(rows.map((r) => [r.day, Number(r.n)]));
}

/** Every goal row of one rep (or the team) for one metric, oldest first, for `goalAt`. */
export async function goalHistory(db: Reader, metric: GoalMetric, scope: GoalScope, userId: string | null): Promise<GoalHistoryEntry[]> {
  const rows = await db
    .select({ target: goals.target, effectiveFrom: goals.effectiveFrom, createdAt: goals.createdAt })
    .from(goals)
    .where(and(eq(goals.metric, metric), eq(goals.scope, scope), scope === "team" || !userId ? isNull(goals.userId) : eq(goals.userId, userId)))
    .orderBy(asc(goals.effectiveFrom), asc(goals.createdAt));
  return rows.map((r) => ({ target: r.target, effectiveFrom: r.effectiveFrom, createdAt: r.createdAt.toISOString() }));
}

/**
 * The goal in force on each date for one rep and metric, in memory: the ramp
 * in force that day (unit 4.5b), else the normal goal (`goalAt`). The same
 * answer as `goalFor`, for loops over many days.
 */
export function goalOnFrom(history: readonly GoalHistoryEntry[], ramps: readonly RampEntry[]): (date: string) => number | null {
  return (date) => rampAt(ramps, date)?.target ?? goalAt(history, date);
}

/**
 * The daily call streak of one rep on `today` (computed from calls and the
 * goal history; reporting.md 13). Unit 4.5b: a ramp's calls-per-day goal is
 * the goal on its days.
 */
export async function streakFor(db: Reader, userId: string, today: string): Promise<Streak> {
  const [history, ramps] = await Promise.all([
    goalHistory(db, "calls_per_day", "rep", userId),
    rampHistory(db, [userId], "calls_per_day").then((m) => m.get(`${userId}:calls_per_day`) ?? []),
  ]);
  if (history.length === 0 && ramps.length === 0) return { days: 0, todayMet: false, atRisk: false, capped: false };
  const window = streakWindowStart(today);
  const firsts = [...(history[0] ? [history[0].effectiveFrom] : []), ...ramps.map((r) => r.startsOn)].sort();
  const first = firsts[0];
  const perDay = await callsPerDay(db, userId, first > window ? first : window, addDays(today, 1));
  return computeStreak(today, (date) => perDay.get(date) ?? 0, goalOnFrom(history, ramps));
}

// --- Today: pace and the team goal (reporting.md 12) ----------------------------------------

/** Where a number on Today or the board leads (reporting.md 6's spirit), or null where no list exists. */
export function listHref(metric: GoalMetric, range: DateRange, userId: string | null, viewer: CurrentUser): string | null {
  if (metric === "calls_per_day") {
    const params = new URLSearchParams();
    if (userId) params.set("rep", userId);
    params.set("from", range.from);
    params.set("to", addDays(range.to, -1));
    return `/calls?${params.toString()}`;
  }
  if (metric === "meetings_per_week") {
    // The Meetings page lists meetings booked on the company calendar; admins can narrow it to who booked them.
    return viewer.role === "admin" && userId ? `/meetings?organizer=${userId}` : "/meetings";
  }
  // Deals won and revenue: the Organizations list filtered to Won (and to the rep's leads). It lists the
  // leads Won now, whenever they were won, by the lead's rep; the month and who made the change aren't filters.
  const params = new URLSearchParams({ status: [...WON_STATUSES].join(",") });
  if (userId) params.set("rep", userId);
  return `/organizations?${params.toString()}`;
}


/**
 * Today's pace block for the signed-in person. A rep: their own goals in
 * force today with the pace for each (only metrics with a goal), and the
 * daily call streak. An admin: the team goal for each metric, the team's
 * total and each active rep's share.
 */
export async function getTodayPace(options: { now?: Date } = {}): Promise<PaceView> {
  const user = await requireUser();
  // Read the clock only after the session (cookies) has made the render dynamic (cacheComponents).
  const now = options.now ?? new Date();
  return loadTodayPace(await getDb(), user, now);
}

export async function loadTodayPace(db: Reader, user: CurrentUser, now: Date): Promise<PaceView> {
  const today = easternDate(now);
  if (user.role !== "admin") {
    const lines: MyGoalLine[] = [];
    let callGoal: number | null = null;
    for (const metric of GOAL_METRICS) {
      const info = GOAL_METRIC_INFO[metric];
      const ramp = await rampFor(db, metric, user.id, today);
      const target = ramp ? ramp.target : await normalGoalFor(db, metric, "rep", user.id, today);
      if (metric === "calls_per_day") callGoal = target;
      if (target === null) continue;
      const range = periodRange(info.period, today);
      const done = (await metricCounts(db, metric, range, [user.id])).get(user.id) ?? 0;
      lines.push({
        metric,
        label: info.label,
        target,
        pace: paceFor(metric, target, done, today),
        href: listHref(metric, range, user.id, user),
        ramp: ramp?.label ?? null,
      });
    }
    // A streak needs a call goal in its history; with none ever set there is nothing to count.
    const streak = await streakFor(db, user.id, today);
    return { kind: "rep", today, lines, streak, callGoal };
  }
  const reps = await activeReps(db);
  const ids = reps.map((r) => r.id);
  const lines: TeamGoalLine[] = [];
  const flags: NeedsHelpFlag[] = [];
  const ramps = await rampHistory(db, ids);
  for (const metric of GOAL_METRICS) {
    const info = GOAL_METRIC_INFO[metric];
    const range = periodRange(info.period, today);
    const [target, counts, repGoals] = await Promise.all([
      goalFor(db, metric, "team", null, today),
      metricCounts(db, metric, range, ids),
      Promise.all(reps.map((r) => goalFor(db, metric, "rep", r.id, today))),
    ]);
    const rows = reps.map((r, i) => ({
      id: r.id,
      name: r.name,
      count: counts.get(r.id) ?? 0,
      goal: repGoals[i],
      href: listHref(metric, range, r.id, user),
      ramp: rampLabelFrom(ramps, r.id, metric, today),
    }));
    // Unit 4.5b (reporting.md 15): a rep under 60% of pace by mid-period, for admins only. Computed live.
    for (const row of rows) {
      if (row.goal === null) continue;
      const flag = needsHelp(metric, row.goal, row.count, today);
      if (flag) flags.push({ ...flag, userId: row.id, name: row.name, text: needsHelpText(row.name, flag), href: scorecardHref(row.id) });
    }
    lines.push({
      metric,
      label: info.label,
      when: RANGE_LABEL[info.period],
      target,
      total: rows.reduce((sum, r) => sum + r.count, 0),
      href: listHref(metric, range, null, user),
      reps: rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    });
  }
  return { kind: "admin", today, lines, flags };
}

// --- Leaderboard (reporting.md 13) ----------------------------------------------------------


/** The leaderboard's default metric (admins pick it on Settings). */
async function loadLeaderboardMetric(db: Reader): Promise<GoalMetric> {
  const [row] = await db.select({ metric: goalSettings.leaderboardMetric }).from(goalSettings).where(eq(goalSettings.id, "default")).limit(1);
  return row && isGoalMetric(row.metric) ? row.metric : DEFAULT_LEADERBOARD_METRIC;
}

/** Unit 4.5b (reporting.md 16): celebrations are on unless an admin turned them off. */
async function loadCelebrationsEnabled(db: Reader): Promise<boolean> {
  const [row] = await db.select({ on: goalSettings.celebrationsEnabled }).from(goalSettings).where(eq(goalSettings.id, "default")).limit(1);
  return row ? row.on : true;
}

/**
 * The full board for one metric and period, every active rep ranked, with no
 * viewer (unit 6.5: the live Sheet's "Goals & leaderboard" tab, where the
 * user chose "One Sheet, everyone sees all"). `getLeaderboard` shapes the same
 * board by the viewer's role for the app.
 */
export async function loadLeaderboardRanks(
  db: Reader,
  metric: GoalMetric,
  period: LeaderboardPeriod,
  now: Date,
): Promise<{ range: DateRange; ranked: { id: string; name: string; count: number; rank: number }[] }> {
  const range = leaderboardRange(period, easternDate(now));
  const reps = await activeReps(db);
  const counts = await metricCounts(
    db,
    metric,
    range,
    reps.map((r) => r.id),
  );
  return { range, ranked: rankBoard(reps.map((r) => ({ id: r.id, name: r.name, count: counts.get(r.id) ?? 0 }))) };
}

export async function getLeaderboard(input: { period?: unknown; metric?: unknown } = {}, options: { now?: Date } = {}): Promise<LeaderboardView> {
  const user = await requireUser();
  const now = options.now ?? new Date();
  const db = await getDb();
  const defaultMetric = await loadLeaderboardMetric(db);
  const period: LeaderboardPeriod = isLeaderboardPeriod(input.period) ? input.period : "today";
  const metric: GoalMetric = isGoalMetric(input.metric) ? input.metric : defaultMetric;
  const today = easternDate(now);
  const { range, ranked } = await loadLeaderboardRanks(db, metric, period, now);
  const total = ranked.reduce((sum, r) => sum + r.count, 0);
  const base: LeaderboardBase = {
    period,
    metric,
    defaultMetric,
    range,
    size: ranked.length,
    average: ranked.length ? Math.round((total / ranked.length) * 10) / 10 : 0,
    total,
  };
  const href = (id: string) => listHref(metric, range, id, user);
  if (user.role === "admin") {
    const ramps = await rampHistory(
      db,
      ranked.map((r) => r.id),
      metric,
    );
    return {
      ...base,
      kind: "admin",
      entries: ranked.map((r) => ({
        rank: r.rank,
        id: r.id,
        name: r.name,
        count: r.count,
        href: href(r.id),
        ramp: rampLabelFrom(ramps, r.id, metric, today),
      })),
    };
  }
  const mine = ranked.find((r) => r.id === user.id);
  const myRamp = mine ? await rampFor(db, metric, user.id, today) : null;
  return {
    ...base,
    kind: "rep",
    me: mine ? { id: user.id, rank: mine.rank, count: mine.count, href: href(user.id), ramp: myRamp?.label ?? null } : null,
  };
}

// --- Settings: "Goals and quotas" (admins; reporting.md 11) ---------------------------------


/** Unit 4.5b: each rep's ramps for Settings, newest first, keyed by rep. */
async function loadRampViews(db: Reader, userIds: readonly string[], today: string): Promise<Map<string, RampView[]>> {
  const result = new Map<string, RampView[]>();
  if (userIds.length === 0) return result;
  const rows = await db
    .select({
      id: goalRamps.id,
      userId: goalRamps.userId,
      metric: goalRamps.metric,
      target: goalRamps.target,
      startsOn: goalRamps.startsOn,
      endsOn: goalRamps.endsOn,
      weeks: goalRamps.weeks,
      endedAt: goalRamps.endedAt,
      createdAt: goalRamps.createdAt,
      setByName: users.name,
      setByEmail: users.email,
    })
    .from(goalRamps)
    .leftJoin(users, eq(goalRamps.setById, users.id))
    .where(inArray(goalRamps.userId, [...userIds]))
    .orderBy(desc(goalRamps.createdAt), desc(goalRamps.id));
  for (const row of rows) {
    const state: RampView["state"] = row.startsOn > today ? "upcoming" : row.endsOn > today ? "current" : "ended";
    const list = result.get(row.userId) ?? [];
    list.push({
      id: row.id,
      metric: row.metric,
      target: row.target,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      weeks: row.weeks,
      state,
      label: state === "current" ? rampLabel(row, today).text : null,
      setByName: row.setByEmail ? displayName({ name: row.setByName, email: row.setByEmail }) : null,
      createdAt: row.createdAt.toISOString(),
      endedEarly: row.endedAt !== null,
    });
    result.set(row.userId, list);
  }
  return result;
}

async function loadGoalsSettings(db: Reader, now: Date): Promise<GoalsSettingsView> {
  const today = easternDate(now);
  const reps = await activeReps(db);
  const repIds = reps.map((r) => r.id);
  const [ramps, approvals] = await Promise.all([
    loadRampViews(db, repIds, today),
    repIds.length
      ? db.select({ id: users.id, approvedAt: users.approvedAt }).from(users).where(inArray(users.id, repIds))
      : Promise.resolve([] as { id: string; approvedAt: Date | null }[]),
  ]);
  const approvedOn = new Map(approvals.map((a) => [a.id, a.approvedAt ? easternDate(a.approvedAt) : null]));
  const all = await db
    .select({
      id: goals.id,
      scope: goals.scope,
      userId: goals.userId,
      metric: goals.metric,
      target: goals.target,
      effectiveFrom: goals.effectiveFrom,
      createdAt: goals.createdAt,
      setByName: users.name,
      setByEmail: users.email,
    })
    .from(goals)
    .leftJoin(users, eq(goals.setById, users.id))
    .orderBy(desc(goals.effectiveFrom), desc(goals.createdAt), desc(goals.id));
  const byCell = new Map<string, GoalCellEntry[]>();
  for (const row of all) {
    const key = `${row.scope}:${row.userId ?? "team"}:${row.metric}`;
    const list = byCell.get(key) ?? [];
    list.push({
      id: row.id,
      target: row.target,
      effectiveFrom: row.effectiveFrom,
      createdAt: row.createdAt.toISOString(),
      setByName: row.setByEmail ? displayName({ name: row.setByName, email: row.setByEmail }) : null,
    });
    byCell.set(key, list);
  }
  const cellsFor = (scope: GoalScope, userId: string | null): Record<GoalMetric, GoalCellView> => {
    const cells = {} as Record<GoalMetric, GoalCellView>;
    for (const metric of GOAL_METRICS) {
      const history = byCell.get(`${scope}:${userId ?? "team"}:${metric}`) ?? [];
      // Newest first: the first entry on or before today is the one in force.
      const current = history.find((h) => h.effectiveFrom <= today) ?? null;
      cells[metric] = { target: current?.target ?? null, since: current?.effectiveFrom ?? null, history };
    }
    return cells;
  };
  return {
    today,
    rows: [
      { scope: "team", userId: null, name: "Team", cells: cellsFor("team", null), ramps: [], approvedOn: null },
      ...reps.map((r) => ({
        scope: "rep" as const,
        userId: r.id,
        name: r.name,
        cells: cellsFor("rep", r.id),
        ramps: ramps.get(r.id) ?? [],
        approvedOn: approvedOn.get(r.id) ?? null,
      })),
    ],
    leaderboardMetric: await loadLeaderboardMetric(db),
    celebrationsEnabled: await loadCelebrationsEnabled(db),
  };
}

/** Settings → "Goals and quotas" (admins). */
export async function getGoalsSettings(options: { now?: Date } = {}): Promise<GoalsSettingsView> {
  await requireAdmin();
  const now = options.now ?? new Date();
  return loadGoalsSettings(await getDb(), now);
}

/**
 * Sets one goal (admins): a new `goals` row applying from today (Eastern),
 * never an edit of an old one, so the history stays. `target` empty removes
 * the goal from today. The rep must be an approved rep. Refused with a
 * reason: an unknown scope or metric, a bad target, or the same goal as the
 * one in force.
 */
export async function setGoal(input: unknown, options: { now?: Date } = {}): Promise<GoalsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  const { scope, userId, metric, target: rawTarget } = (input ?? {}) as Record<string, unknown>;
  if (!isGoalScope(scope)) throw new InvalidInputError("Choose the team or a rep.");
  if (!isGoalMetric(metric)) throw new InvalidInputError("Choose one of the four goals.");
  const parsed = parseGoalTarget(metric, rawTarget);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  let repId: string | null = null;
  if (scope === "rep") {
    if (typeof userId !== "string" || !isUuid(userId)) throw new InvalidInputError("Choose a rep.");
    const [rep] = await db.select({ id: users.id, role: users.role, status: users.status }).from(users).where(eq(users.id, userId)).limit(1);
    if (!rep || rep.role !== "rep" || rep.status !== "approved") {
      throw new InvalidInputError("Goals are set for approved reps only. Reload the page to see the current team.");
    }
    repId = rep.id;
  }
  const today = easternDate(now);
  // The normal goal (a ramp, unit 4.5b, doesn't change what Settings sets).
  const current = await normalGoalFor(db, metric, scope, repId, today);
  if (current === parsed.target) {
    throw new InvalidInputError(parsed.target === null ? "There is no goal to remove." : "That is already the goal.");
  }
  await db.transaction(async (tx) => {
    await tx.insert(goals).values({ scope, userId: repId, metric, target: parsed.target, effectiveFrom: today, setById: admin.id });
    // Unit 6.3 (done rule platform.md 7): the goal as it was and is from today.
    await audit(tx, {
      actor: admin,
      action: "settings.goal_changed",
      target: { type: "settings", id: `goal:${scope}:${repId ?? "team"}:${metric}`, label: `Goal: ${GOAL_METRIC_INFO[metric].label} (${repId ? await repLabel(tx, repId) : "team"})` },
      before: { target: current },
      after: { target: parsed.target },
      details: { scope, userId: repId, metric, effectiveFrom: today },
    });
  });
  return loadGoalsSettings(db, now);
}

/** The leaderboard's default metric (admins). */
export async function setLeaderboardMetric(input: unknown, options: { now?: Date } = {}): Promise<GoalsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  if (!isGoalMetric(input)) throw new InvalidInputError("Choose one of the four goals.");
  const db = await getDb();
  const values = { leaderboardMetric: input, updatedById: admin.id, updatedAt: new Date() };
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ leaderboardMetric: goalSettings.leaderboardMetric }).from(goalSettings).where(eq(goalSettings.id, "default")).for("update").limit(1);
    await tx
      .insert(goalSettings)
      .values({ id: "default", ...values })
      .onConflictDoUpdate({ target: goalSettings.id, set: values });
    // Unit 6.3: null before means the default was in use (never saved).
    if ((before?.leaderboardMetric ?? null) !== input) {
      await audit(tx, {
        actor: admin,
        action: "settings.leaderboard_metric_changed",
        target: { type: "settings", id: "leaderboard_metric", label: "Leaderboard default metric" },
        before: { leaderboardMetric: before?.leaderboardMetric ?? null },
        after: { leaderboardMetric: input },
      });
    }
  });
  return loadGoalsSettings(db, now);
}

/** Unit 4.5b (reporting.md 16): turns the team's celebration notifications on or off (admins). */
export async function setCelebrations(input: unknown, options: { now?: Date } = {}): Promise<GoalsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  if (typeof input !== "boolean") throw new InvalidInputError("Choose on or off.");
  const db = await getDb();
  const values = { celebrationsEnabled: input, updatedById: admin.id, updatedAt: new Date() };
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ celebrationsEnabled: goalSettings.celebrationsEnabled }).from(goalSettings).where(eq(goalSettings.id, "default")).for("update").limit(1);
    await tx
      .insert(goalSettings)
      .values({ id: "default", ...values })
      .onConflictDoUpdate({ target: goalSettings.id, set: values });
    // Unit 6.3: null before means the default was in use (never saved).
    if ((before?.celebrationsEnabled ?? null) !== input) {
      await audit(tx, {
        actor: admin,
        action: "settings.celebrations_changed",
        target: { type: "settings", id: "celebrations", label: "Celebrations" },
        before: { celebrationsEnabled: before?.celebrationsEnabled ?? null },
        after: { celebrationsEnabled: input },
      });
    }
  });
  return loadGoalsSettings(db, now);
}

/** Unit 6.3: a rep's name for an audit row's record ("Sehar", or the address). */
async function repLabel(db: Reader, userId: string): Promise<string> {
  const [row] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  return row ? (displayName(row) ?? row.email) : "a removed user";
}

// --- Unit 4.5b: ramp goals (reporting.md 15) ------------------------------------------------

/** An approved rep by id, or an `InvalidInputError`. */
async function approvedRep(db: Reader, userId: unknown): Promise<string> {
  if (typeof userId !== "string" || !isUuid(userId)) throw new InvalidInputError("Choose a rep.");
  const [rep] = await db.select({ id: users.id, role: users.role, status: users.status }).from(users).where(eq(users.id, userId)).limit(1);
  if (!rep || rep.role !== "rep" || rep.status !== "approved") {
    throw new InvalidInputError("Ramp goals are set for approved reps only. Reload the page to see the current team.");
  }
  return rep.id;
}

/**
 * Sets a ramp for one rep (admins): from `startsOn` (US Eastern) for `weeks`
 * weeks, a reduced target for each metric given (at least one; empty means
 * that metric keeps its normal goal). Each target must be a valid goal and,
 * when the rep has a normal goal for the metric on the start date, lower
 * than it. A ramp already set for the same rep and metric that would overlap
 * is ended where the new one starts (kept in the history). Writes only
 * `goal_ramps` rows.
 */
export async function setRamp(input: unknown, options: { now?: Date } = {}): Promise<GoalsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  const today = easternDate(now);
  const { userId, startsOn, weeks: rawWeeks, targets } = (input ?? {}) as Record<string, unknown>;
  if (!isCalendarDate(startsOn)) throw new InvalidInputError("Choose the date the ramp starts.");
  if (Math.abs(daysBetween(today, startsOn)) > RAMP_START_WINDOW_DAYS) {
    throw new InvalidInputError("Choose a start date within six months of today.");
  }
  const weeks = parseRampWeeks(rawWeeks);
  if (!weeks.ok) throw new InvalidInputError(weeks.error);
  const endsOn = rampEnd(startsOn, weeks.weeks);
  if (endsOn <= today) throw new InvalidInputError("That ramp would already be over. Choose a later start or more weeks.");
  const given = (targets && typeof targets === "object" ? targets : {}) as Record<string, unknown>;
  const db = await getDb();
  const repId = await approvedRep(db, userId);
  const chosen: { metric: GoalMetric; target: number }[] = [];
  for (const metric of GOAL_METRICS) {
    const parsed = parseGoalTarget(metric, given[metric]);
    if (!parsed.ok) throw new InvalidInputError(`${GOAL_METRIC_INFO[metric].label}: ${parsed.error}`);
    if (parsed.target === null) continue;
    const normal = await normalGoalFor(db, metric, "rep", repId, startsOn);
    if (normal !== null && parsed.target >= normal) {
      throw new InvalidInputError(
        `${GOAL_METRIC_INFO[metric].label}: a ramp goal is lower than the normal goal (${normal.toLocaleString("en-US")} on the start date).`,
      );
    }
    chosen.push({ metric, target: parsed.target });
  }
  if (chosen.length === 0) throw new InvalidInputError("Enter a ramp goal for at least one metric.");
  await db.transaction(async (tx) => {
    const label = await repLabel(tx, repId);
    for (const { metric, target } of chosen) {
      // A ramp already set for this rep and metric stops where the new one starts (kept for the past weeks it covered).
      const cut = await tx
        .update(goalRamps)
        .set({ endsOn: sql`greatest(${goalRamps.startsOn}, ${startsOn}::date)`, endedAt: now, endedById: admin.id })
        .where(and(eq(goalRamps.userId, repId), eq(goalRamps.metric, metric), gt(goalRamps.endsOn, startsOn)))
        .returning({ id: goalRamps.id });
      const [row] = await tx
        .insert(goalRamps)
        .values({ userId: repId, metric, target, startsOn, endsOn, weeks: weeks.weeks, setById: admin.id })
        .returning({ id: goalRamps.id });
      // Unit 6.3 (done rule platform.md 7).
      await audit(tx, {
        actor: admin,
        action: "settings.ramp_set",
        target: { type: "settings", id: `ramp:${row.id}`, label: `Ramp: ${GOAL_METRIC_INFO[metric].label} (${label})` },
        after: { target, startsOn, endsOn, weeks: weeks.weeks },
        details: { userId: repId, metric, endedEarlierRamps: cut.length },
      });
    }
  });
  return loadGoalsSettings(db, now);
}

/**
 * Ends a rep's ramp (admins): every ramp of theirs still current or upcoming
 * stops today (US Eastern), so the normal goals apply from today; past weeks
 * keep the ramp they had. Refused when there is none.
 */
export async function endRamp(input: unknown, options: { now?: Date } = {}): Promise<GoalsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  const today = easternDate(now);
  const { userId } = (input ?? {}) as Record<string, unknown>;
  const db = await getDb();
  const repId = await approvedRep(db, userId);
  const ended = await db.transaction(async (tx) => {
    const rows = await tx
      .update(goalRamps)
      .set({ endsOn: sql`greatest(${goalRamps.startsOn}, ${today}::date)`, endedAt: now, endedById: admin.id })
      .where(and(eq(goalRamps.userId, repId), gt(goalRamps.endsOn, today)))
      .returning({ id: goalRamps.id, metric: goalRamps.metric, endsOn: goalRamps.endsOn });
    // Unit 6.3: one row per ramp ended (what was its end date is in the history; now it ends today).
    if (rows.length) {
      const label = await repLabel(tx, repId);
      await audit(
        tx,
        rows.map((r) => ({
          actor: admin,
          action: "settings.ramp_ended" as const,
          target: { type: "settings" as const, id: `ramp:${r.id}`, label: `Ramp: ${GOAL_METRIC_INFO[r.metric as GoalMetric]?.label ?? r.metric} (${label})` },
          after: { endsOn: r.endsOn },
          details: { userId: repId, metric: r.metric },
        })),
      );
    }
    return rows;
  });
  if (ended.length === 0) throw new InvalidInputError("There is no ramp to end.");
  return loadGoalsSettings(db, now);
}
