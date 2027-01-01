import { and, count, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, users } from "@/db/schema";
import {
  CONNECTED_CALL_TYPE,
  EMPTY_COUNTS,
  emptySourceCounts,
  INTERESTED_STATUS,
  LEGACY_CONNECTED_MIN_SECONDS,
  MEETING_STATUS,
  periodBounds,
  trendWeeks,
  WON_STATUS,
  type AnalyticsCounts,
  type AnalyticsPeriod,
  type AnalyticsPerson,
  type AnalyticsRow,
  type DispositionCount,
  type PersonAnalytics,
  type SalesAnalytics,
  type SourceConversion,
  type SourceConversionCounts,
  type SourceConversionRow,
  sourcesToList,
} from "@/lib/analytics";
import { isLeadSource, type LeadSource } from "@/lib/lead-source";
import { isUuid } from "@/lib/lead-query";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { requireUser, type CurrentUser } from "./auth";
import { NotFoundError } from "./errors";
import { displayName } from "./lead-summary";
import { leadStateSql, obligationKind, obligationTask, obligationTaskJoin } from "./obligation";

/**
 * Sales Analytics (unit 4.3a; done rules docs/done/reporting.md 4, 7, 8, 9,
 * 17). Reads only: nothing here writes a row, and nothing is fetched from
 * JustCall or Instantly (rule 9). Every number is computed live from the
 * CRM's own tables, with the definitions written in src/lib/analytics.ts:
 *
 * - Calls: `calls` (the JustCall webhook's rows), by `agent_user_id`, by
 *   `started_at`.
 * - Conversion: `lead_status_history` status changes to Interested and
 *   Meeting booked, by `changed_by_id`, else the lead's rep.
 * - Follow-up discipline: `tasks` marked done (by `completed_by_id`, else the
 *   owner); leads without a next step from the shared obligation
 *   (src/server/obligation.ts, the SQL Today reads); first follow-up from the
 *   first `logs_outcome` status change to the next task marked done.
 * - Emails: `lead_emails` and `lead_email_messages` (sent from the CRM), and
 *   `received_emails` and `lead_email_messages` (replies from leads).
 * - Coaching (unit 4.6): `call_scores` that are done, on the person's calls
 *   (`calls.agent_user_id`), by the call's `started_at`.
 *
 * Who sees whom (rule 4): admins get every person's row and the team total;
 * a rep gets only their own row and the team average, never another
 * person's name, id or numbers (`loadSalesAnalytics`, `loadPersonAnalytics`).
 * The people are the approved users: every rep, and admins with anything to
 * count in the period. The team total adds up those people only (a pending or
 * disabled account's activity isn't in it).
 *
 * All periods are US Eastern days (src/lib/time.ts). One page load runs each
 * query once over nine ranges: the eight trend weeks and the period itself.
 */

interface Range {
  start: Date;
  end: Date;
}

/** The team row's key in the per-range maps (no user id is the empty string). */
const TEAM = "";
/** Unit 4.2: the same key, for callers of `loadRangeCounts`. */
export const ANALYTICS_TEAM_KEY = TEAM;

type CountsByRange = Map<string, AnalyticsCounts>[];

function ts(instant: Date): SQL {
  return sql`${instant.toISOString()}::timestamptz`;
}

/** `(values (0, s, e), ...) as r(i, s, e)`: the ranges as a table to join on. */
function rangesTable(ranges: readonly Range[]): SQL {
  return sql`(values ${sql.join(
    ranges.map((r, i) => sql`(${i}::int, ${ts(r.start)}, ${ts(r.end)})`),
    sql`, `,
  )}) as r(i, s, e)`;
}

function idList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
}

const num = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** `grouping(uid) = 1` is the team row of `group by grouping sets ((r.i, uid), (r.i))`. */
interface GroupedRow {
  i: number;
  uid: string | null;
  g: number;
  [column: string]: unknown;
}

function bucket(byRange: CountsByRange, row: GroupedRow): AnalyticsCounts {
  const key = num(row.g) === 1 ? TEAM : (row.uid ?? TEAM);
  const map = byRange[num(row.i)];
  let counts = map.get(key);
  if (!counts) {
    counts = { ...EMPTY_COUNTS, won: WON_STATUS === null ? null : 0 };
    map.set(key, counts);
  }
  return counts;
}

/** Connected (src/lib/analytics.ts, open question 431), on a `calls c` row. */
const connectedSql = sql`(case
  when c.call_type is null then coalesce(c.duration_seconds, 0) >= ${sql.raw(String(LEGACY_CONNECTED_MIN_SECONDS))}
  else regexp_replace(lower(c.call_type), '[^a-z]', '', 'g') = ${CONNECTED_CALL_TYPE} end)`;

/**
 * Every count for `ids` in each range, per person and for the team (the
 * people in `ids` together). `snapshot` is the range index, if any, whose
 * "leads without a next step" is taken now from the shared obligation.
 */
async function countsFor(
  db: Database,
  ids: readonly string[],
  ranges: readonly Range[],
  snapshot: readonly number[],
  now: Date,
): Promise<CountsByRange> {
  const byRange: CountsByRange = ranges.map(() => new Map());
  // Every range has a team row, even with nothing to count.
  for (const map of byRange) map.set(TEAM, { ...EMPTY_COUNTS, won: WON_STATUS === null ? null : 0 });
  if (!ids.length || !ranges.length) return byRange;
  const r = rangesTable(ranges);
  const minStart = ts(new Date(Math.min(...ranges.map((x) => x.start.getTime()))));
  const maxEnd = ts(new Date(Math.max(...ranges.map((x) => x.end.getTime()))));
  const people = idList(ids);
  const moveStatuses = [INTERESTED_STATUS, MEETING_STATUS, ...(WON_STATUS ? [WON_STATUS] : [])];

  const [callRows, moveRows, stepRows, firstRows, sentRows, replyRows, noStepRows, coachingRows] = await Promise.all([
    // Calls made, connected and talk time: outgoing calls by the person, by start time.
    db.execute<GroupedRow>(sql`
      select r.i, c.agent_user_id as uid, grouping(c.agent_user_id)::int as g,
        count(*)::int as made,
        count(*) filter (where ${connectedSql})::int as connected,
        coalesce(sum(c.duration_seconds) filter (where ${connectedSql}), 0)::float8 as talk
      from calls c
      join ${r} on c.started_at >= r.s and c.started_at < r.e
      where c.direction = 'outgoing' and c.agent_user_id in (${people})
        and c.started_at >= ${minStart} and c.started_at < ${maxEnd}
      group by grouping sets ((r.i, c.agent_user_id), (r.i))`),
    // Leads moved to Interested / Meeting booked (/ Won): each lead once per status per range.
    db.execute<GroupedRow>(sql`
      select r.i, a.uid, grouping(a.uid)::int as g,
        count(distinct a.lead_id) filter (where a.to_status = ${INTERESTED_STATUS})::int as interested,
        count(distinct a.lead_id) filter (where a.to_status = ${MEETING_STATUS})::int as meetings,
        count(distinct a.lead_id) filter (where a.to_status::text = ${WON_STATUS ?? ""})::int as won
      from (
        select h.lead_id, h.to_status, h.created_at, coalesce(h.changed_by_id, l.assigned_rep_id) as uid
        from lead_status_history h
        join leads l on l.id = h.lead_id
        where h.kind = 'status_change'
          and h.to_status::text in (${sql.join(
            moveStatuses.map((s) => sql`${s}`),
            sql`, `,
          )})
          and h.from_status is distinct from h.to_status
          and h.created_at >= ${minStart} and h.created_at < ${maxEnd}
      ) a
      join ${r} on a.created_at >= r.s and a.created_at < r.e
      where a.uid in (${people})
      group by grouping sets ((r.i, a.uid), (r.i))`),
    // Steps marked done: on time (at or before due) or overdue (after), custom tasks left out.
    db.execute<GroupedRow>(sql`
      select r.i, a.uid, grouping(a.uid)::int as g,
        count(*) filter (where a.completed_at <= a.due_at)::int as on_time,
        count(*) filter (where a.completed_at > a.due_at)::int as late
      from (
        select t.completed_at, t.due_at, coalesce(t.completed_by_id, t.owner_id) as uid
        from tasks t
        where t.status = 'done' and t.type <> 'custom'
          and t.completed_at >= ${minStart} and t.completed_at < ${maxEnd}
      ) a
      join ${r} on a.completed_at >= r.s and a.completed_at < r.e
      where a.uid in (${people})
      group by grouping sets ((r.i, a.uid), (r.i))`),
    // Days to first follow-up: a lead's first logged outcome in the range, to the first step set by it
    // or later (created no earlier than the outcome's own transaction) and then marked done.
    db.execute<GroupedRow>(sql`
      select r.i, a.uid, grouping(a.uid)::int as g,
        count(a.next_done)::int as leads,
        coalesce(sum(extract(epoch from (a.next_done - a.at)) / 86400.0), 0)::float8 as days
      from (
        select f.at, f.uid,
          (select min(t.completed_at) from tasks t
            where t.lead_id = f.lead_id and t.status = 'done' and t.type <> 'custom'
              and t.created_at >= f.at - interval '1 second' and t.completed_at > f.at) as next_done
        from (
          select h.lead_id, h.created_at as at, coalesce(h.changed_by_id, l.assigned_rep_id) as uid
          from lead_status_history h
          join leads l on l.id = h.lead_id
          where h.kind = 'status_change' and h.logs_outcome
            and h.created_at >= ${minStart} and h.created_at < ${maxEnd}
            and not exists (
              select 1 from lead_status_history e
              where e.lead_id = h.lead_id and e.kind = 'status_change' and e.logs_outcome
                and (e.created_at < h.created_at or (e.created_at = h.created_at and e.id < h.id))
            )
        ) f
      ) a
      join ${r} on a.at >= r.s and a.at < r.e
      where a.uid in (${people})
      group by grouping sets ((r.i, a.uid), (r.i))`),
    // Emails sent from the CRM, the leads emailed, and how many of those wrote back afterwards.
    db.execute<GroupedRow>(sql`
      select p.i, p.uid, grouping(p.uid)::int as g,
        coalesce(sum(p.n), 0)::int as sent,
        count(distinct p.lead_id)::int as leads,
        count(distinct p.lead_id) filter (where p.replied)::int as replied
      from (
        select s.i, s.uid, s.lead_id, s.n,
          (exists (select 1 from received_emails re
              where re.lead_id = s.lead_id and re.dismissed_at is null and re.received_at > s.first_at)
            or exists (select 1 from lead_email_messages m
              where m.lead_id = s.lead_id and m.direction = 'in' and not m.is_auto_reply and m.message_at > s.first_at)) as replied
        from (
          select r.i, e.uid, e.lead_id, count(*)::int as n, min(e.at) as first_at
          from (
            select le.lead_id, le.sent_by_id as uid, le.sent_at as at from lead_emails le
            where le.sent_at >= ${minStart} and le.sent_at < ${maxEnd}
            union all
            select m.lead_id, m.sent_by_id, m.message_at from lead_email_messages m
            where m.source = 'crm' and m.direction = 'out' and m.message_at >= ${minStart} and m.message_at < ${maxEnd}
          ) e
          join ${r} on e.at >= r.s and e.at < r.e
          where e.uid in (${people})
          group by r.i, e.uid, e.lead_id
        ) s
      ) p
      group by grouping sets ((p.i, p.uid), (p.i))`),
    // Replies received on the person's leads (the lead's rep now), auto-replies left out.
    db.execute<GroupedRow>(sql`
      select r.i, l.assigned_rep_id as uid, grouping(l.assigned_rep_id)::int as g, count(*)::int as replies
      from (
        select re.lead_id, re.received_at as at from received_emails re
        where re.lead_id is not null and re.dismissed_at is null
          and re.received_at >= ${minStart} and re.received_at < ${maxEnd}
        union all
        select m.lead_id, m.message_at from lead_email_messages m
        where m.direction = 'in' and not m.is_auto_reply and m.message_at >= ${minStart} and m.message_at < ${maxEnd}
      ) x
      join leads l on l.id = x.lead_id
      join ${r} on x.at >= r.s and x.at < r.e
      where l.assigned_rep_id in (${people})
      group by grouping sets ((r.i, l.assigned_rep_id), (r.i))`),
    // Leads without a next step, now: the shared obligation owes nothing (no open step, no booked
    // meeting, not a first call), leaving out Trash, a contact stop (its kind isn't 'none') and Closed for now.
    snapshot.length
      ? db
          .select({ uid: leads.assignedRepId, n: count() })
          .from(leads)
          .innerJoin(organizations, eq(leads.organizationId, organizations.id))
          .leftJoin(obligationTask, obligationTaskJoin)
          .where(
            and(
              inArray(leads.assignedRepId, [...ids]),
              isNull(leads.deletedAt),
              isNull(organizations.deletedAt),
              sql`${obligationKind} = 'none'`,
              sql`${leadStateSql(easternDate(now))} not in ('in_trash', 'closed_for_now', 'never_called')`,
            ),
          )
          .groupBy(leads.assignedRepId)
      : Promise.resolve([] as { uid: string | null; n: number }[]),
    // Unit 4.6: coaching scores (done) on the person's calls, made or taken, by the call's start and its agent
    // now (so a score follows its call through a user merge, like the call counts above).
    db.execute<GroupedRow>(sql`
      select r.i, c.agent_user_id as uid, grouping(c.agent_user_id)::int as g,
        count(*)::int as scored,
        coalesce(sum(s.questions_asked), 0)::int as asked,
        coalesce(sum(s.questions_total), 0)::int as total,
        coalesce(sum(s.talk_ratio), 0)::float8 as share_sum,
        count(s.talk_ratio)::int as share_calls,
        coalesce(sum(jsonb_array_length(s.objections)), 0)::int as objections
      from call_scores s
      join calls c on c.id = s.call_id
      join ${r} on c.started_at >= r.s and c.started_at < r.e
      where s.status = 'done' and c.agent_user_id in (${people})
        and c.started_at >= ${minStart} and c.started_at < ${maxEnd}
      group by grouping sets ((r.i, c.agent_user_id), (r.i))`),
  ]);

  for (const row of callRows.rows) {
    const c = bucket(byRange, row);
    c.callsMade = num(row.made);
    c.connected = num(row.connected);
    c.talkSeconds = num(row.talk);
  }
  for (const row of moveRows.rows) {
    const c = bucket(byRange, row);
    c.interested = num(row.interested);
    c.meetingsBooked = num(row.meetings);
    if (WON_STATUS !== null) c.won = num(row.won);
  }
  for (const row of stepRows.rows) {
    const c = bucket(byRange, row);
    c.stepsOnTime = num(row.on_time);
    c.stepsLate = num(row.late);
  }
  for (const row of firstRows.rows) {
    const c = bucket(byRange, row);
    c.firstFollowUpLeads = num(row.leads);
    c.firstFollowUpDays = num(row.days);
  }
  for (const row of sentRows.rows) {
    const c = bucket(byRange, row);
    c.emailsSent = num(row.sent);
    c.leadsEmailed = num(row.leads);
    c.leadsReplied = num(row.replied);
  }
  for (const row of replyRows.rows) {
    bucket(byRange, row).replies = num(row.replies);
  }
  for (const row of coachingRows.rows) {
    const c = bucket(byRange, row);
    c.scoredCalls = num(row.scored);
    c.questionsAsked = num(row.asked);
    c.questionsTotal = num(row.total);
    c.talkShareSum = num(row.share_sum);
    c.talkShareCalls = num(row.share_calls);
    c.objections = num(row.objections);
  }
  for (const i of snapshot) {
    let team = 0;
    for (const id of ids) {
      const n = num(noStepRows.find((row) => row.uid === id)?.n);
      bucket(byRange, { i, uid: id, g: 0 }).noNextStep = n;
      team += n;
    }
    bucket(byRange, { i, uid: null, g: 1 }).noNextStep = team;
  }
  return byRange;
}

/** Whether a row has anything to count (an admin with nothing is left off the table). */
function hasActivity(c: AnalyticsCounts): boolean {
  return (
    c.callsMade +
      c.interested +
      c.meetingsBooked +
      (c.won ?? 0) +
      c.stepsOnTime +
      c.stepsLate +
      (c.noNextStep ?? 0) +
      c.firstFollowUpLeads +
      c.emailsSent +
      c.replies +
      c.scoredCalls >
    0
  );
}

/**
 * Unit 4.2 (the Overview's today's activity): the counts for `ids` over the
 * given ranges (instants, end exclusive), per person and for the team (key
 * `ANALYTICS_TEAM_KEY`), one map per range in the order given. The same
 * queries and definitions as the Sales Analytics table, without the "no next
 * step" snapshot. Reads only.
 */
export async function loadRangeCounts(
  db: Database,
  ids: readonly string[],
  ranges: readonly { start: Date; end: Date }[],
  now: Date = new Date(),
): Promise<Map<string, AnalyticsCounts>[]> {
  return countsFor(db, ids, ranges, [], now);
}

/** The approved people as the table lists them: reps by name, then admins by name (unit 4.2: the Overview's too). */
export async function loadPeople(db: Database): Promise<AnalyticsPerson[]> {
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(eq(users.status, "approved"));
  const people = rows.map((r) => ({ id: r.id, name: displayName(r) ?? r.email, role: r.role }));
  const byName = (a: AnalyticsPerson, b: AnalyticsPerson) => a.name.localeCompare(b.name, "en-US", { sensitivity: "base" });
  return [...people.filter((p) => p.role === "rep").sort(byName), ...people.filter((p) => p.role === "admin").sort(byName)];
}

/** The nine ranges: the eight trend weeks (indexes 0–7), then the period (index 8). */
function rangesFor(period: AnalyticsPeriod) {
  const weeks = trendWeeks(period.today);
  const ranges: Range[] = weeks.map((w) => ({ start: easternInstant(w.from), end: easternInstant(addDays(w.to, 1)) }));
  ranges.push(periodBounds(period));
  const periodIndex = weeks.length;
  // "No next step" is a snapshot taken now: for the period when it includes today, and the current week.
  const snapshot = [weeks.length - 1, ...(period.includesToday ? [periodIndex] : [])];
  return { weeks, ranges, periodIndex, snapshot };
}

function trendOf(byRange: CountsByRange, weeks: number, key: string): AnalyticsCounts[] {
  return byRange.slice(0, weeks).map((map) => map.get(key) ?? { ...EMPTY_COUNTS, won: WON_STATUS === null ? null : 0 });
}

interface TeamData {
  people: AnalyticsPerson[];
  /** The people on the table: every rep, and admins with anything in the period. */
  listed: AnalyticsPerson[];
  byRange: CountsByRange;
  weeks: ReturnType<typeof trendWeeks>;
  periodIndex: number;
}

async function loadTeamData(db: Database, period: AnalyticsPeriod, now: Date): Promise<TeamData> {
  const people = await loadPeople(db);
  const { weeks, ranges, periodIndex, snapshot } = rangesFor(period);
  const byRange = await countsFor(
    db,
    people.map((p) => p.id),
    ranges,
    snapshot,
    now,
  );
  const inPeriod = byRange[periodIndex];
  const listed = people.filter((p) => p.role === "rep" || hasActivity(inPeriod.get(p.id) ?? EMPTY_COUNTS));
  return { people, listed, byRange, weeks, periodIndex };
}

function personRow(data: TeamData, person: AnalyticsPerson, withTrend: boolean): AnalyticsRow {
  // A person with nothing in the period has no entry; the snapshot ("no next step") always gives
  // everyone one when it was taken for the period.
  const counts = data.byRange[data.periodIndex].get(person.id) ?? { ...EMPTY_COUNTS, won: WON_STATUS === null ? null : 0 };
  return {
    kind: "person",
    person,
    counts,
    people: 1,
    trend: withTrend ? trendOf(data.byRange, data.weeks.length, person.id) : null,
  };
}

function teamRow(data: TeamData, kind: "team_total" | "team_average"): AnalyticsRow {
  return {
    kind,
    person: null,
    counts: data.byRange[data.periodIndex].get(TEAM)!,
    people: Math.max(1, data.listed.length),
    trend: trendOf(data.byRange, data.weeks.length, TEAM),
  };
}

/**
 * The Sales Analytics table for `user` (see the file comment for who sees
 * whom). Admins: one row per listed person (the trend only on their own row,
 * if they are listed), then Team total with its trend. Reps: their own row
 * and Team average, both with their trends.
 */
export async function loadSalesAnalytics(db: Database, user: CurrentUser, period: AnalyticsPeriod, now: Date = new Date()): Promise<SalesAnalytics> {
  const [data, bySource] = await Promise.all([loadTeamData(db, period, now), loadSourceConversion(db, user, period)]);
  let rows: AnalyticsRow[];
  if (user.role === "admin") {
    rows = [...data.listed.map((p) => personRow(data, p, p.id === user.id)), teamRow(data, "team_total")];
  } else {
    const self: AnalyticsPerson = data.people.find((p) => p.id === user.id) ?? { id: user.id, name: displayName(user) ?? user.email, role: user.role };
    rows = [personRow(data, self, true), teamRow(data, "team_average")];
  }
  return { period, viewerRole: user.role, viewerId: user.id, rows, weeks: data.weeks, bySource };
}

/**
 * Unit 4.3b (done rule lead-source.md 3; reporting.md 4, 7-9 as 4.3a applies
 * them): conversion by source for the period, in US Eastern days. Per source:
 * leads added (`leads.created_at`), and leads moved to Interested, Meeting
 * booked and Won, each lead once per status, counted as `countsFor` counts
 * the Conversion group (status changes whose `from_status` differs). Admins:
 * every lead. Reps: only the leads whose rep they are now, so no one else's
 * numbers reach them (rule 4). Reads only.
 */
export async function loadSourceConversion(db: Database, user: CurrentUser, period: AnalyticsPeriod): Promise<SourceConversion> {
  const { start, end } = periodBounds(period);
  const own = user.role !== "admin";
  const mine = own ? sql`and l.assigned_rep_id = ${user.id}::uuid` : sql``;
  const moveStatuses = [INTERESTED_STATUS, MEETING_STATUS, ...(WON_STATUS ? [WON_STATUS] : [])];
  const [addedRows, moveRows] = await Promise.all([
    db.execute<{ source: string; added: number }>(sql`
      select l.source, count(*)::int as added
      from leads l
      where l.created_at >= ${ts(start)} and l.created_at < ${ts(end)} ${mine}
      group by l.source`),
    db.execute<{ source: string; interested: number; meetings: number; won: number }>(sql`
      select l.source,
        count(distinct h.lead_id) filter (where h.to_status = ${INTERESTED_STATUS})::int as interested,
        count(distinct h.lead_id) filter (where h.to_status = ${MEETING_STATUS})::int as meetings,
        count(distinct h.lead_id) filter (where h.to_status::text = ${WON_STATUS ?? ""})::int as won
      from lead_status_history h
      join leads l on l.id = h.lead_id
      where h.kind = 'status_change'
        and h.to_status::text in (${sql.join(
          moveStatuses.map((status) => sql`${status}`),
          sql`, `,
        )})
        and h.from_status is distinct from h.to_status
        and h.created_at >= ${ts(start)} and h.created_at < ${ts(end)} ${mine}
      group by l.source`),
  ]);
  const bySource = new Map<LeadSource, SourceConversionCounts>();
  const countsOf = (source: string): SourceConversionCounts | null => {
    if (!isLeadSource(source)) return null;
    let counts = bySource.get(source);
    if (!counts) {
      counts = emptySourceCounts();
      bySource.set(source, counts);
    }
    return counts;
  };
  for (const row of addedRows.rows) {
    const c = countsOf(row.source);
    if (c) c.added = num(row.added);
  }
  for (const row of moveRows.rows) {
    const c = countsOf(row.source);
    if (!c) continue;
    c.interested = num(row.interested);
    c.meetingsBooked = num(row.meetings);
    if (WON_STATUS !== null) c.won = num(row.won);
  }
  const all: SourceConversionRow[] = [...bySource].map(([source, counts]) => ({ source, ...counts }));
  const rows = sourcesToList(all).map((source) => ({ source, ...(bySource.get(source) ?? emptySourceCounts()) }));
  const total = emptySourceCounts();
  for (const row of rows) {
    total.added += row.added;
    total.interested += row.interested;
    total.meetingsBooked += row.meetingsBooked;
    if (total.won !== null) total.won += row.won ?? 0;
  }
  return { scope: own ? "own" : "all", rows, total };
}

/** `loadSalesAnalytics` for the signed-in person. */
export async function getSalesAnalytics(period: AnalyticsPeriod): Promise<SalesAnalytics> {
  const user = await requireUser();
  return loadSalesAnalytics(await getDb(), user, period);
}

/** How many dispositions the detail page lists by name. */
const TOP_DISPOSITIONS = 6;

/**
 * One person's numbers for the detail page (`/sales-analytics/[userId]`):
 * admins may open any approved person; a rep only themselves (anyone else,
 * and an unknown or unapproved id, is "not found", so a rep can't learn who
 * exists). With the team average for comparison and the top dispositions on
 * the person's calls (either direction) in the period.
 */
export async function loadPersonAnalytics(
  db: Database,
  user: CurrentUser,
  personId: string,
  period: AnalyticsPeriod,
  now: Date = new Date(),
): Promise<PersonAnalytics> {
  const notFound = new NotFoundError("There is no one with that link on Sales Analytics, or it isn't yours to see.");
  if (!isUuid(personId)) throw notFound;
  if (user.role !== "admin" && personId !== user.id) throw notFound;
  const data = await loadTeamData(db, period, now);
  const person = data.people.find((p) => p.id === personId);
  if (!person) throw notFound;
  const { start, end } = periodBounds(period);
  const dispositionRows = await db.execute<{ disposition: string | null; calls: number }>(sql`
    select nullif(btrim(c.disposition), '') as disposition, count(*)::int as calls
    from calls c
    where c.agent_user_id = ${person.id}::uuid and c.started_at >= ${ts(start)} and c.started_at < ${ts(end)}
    group by 1
    order by 2 desc, 1 asc nulls last`);
  const all: DispositionCount[] = dispositionRows.rows.map((row) => ({ disposition: row.disposition, calls: num(row.calls) }));
  const named = all.filter((d) => d.disposition !== null);
  const dispositions = [...named.slice(0, TOP_DISPOSITIONS), ...all.filter((d) => d.disposition === null)];
  const otherDispositionCalls = named.slice(TOP_DISPOSITIONS).reduce((sum, d) => sum + d.calls, 0);
  return {
    period,
    viewerRole: user.role,
    person,
    row: personRow(data, person, true),
    teamAverage: teamRow(data, "team_average"),
    weeks: data.weeks,
    dispositions,
    otherDispositionCalls,
  };
}

/** `loadPersonAnalytics` for the signed-in person. */
export async function getPersonAnalytics(personId: string, period: AnalyticsPeriod): Promise<PersonAnalytics> {
  const user = await requireUser();
  return loadPersonAnalytics(await getDb(), user, personId, period);
}
