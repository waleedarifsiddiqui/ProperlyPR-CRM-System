import { and, count, eq, isNull, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations } from "@/db/schema";
import { EMPTY_COUNTS, weekStart, type AnalyticsCounts, type AnalyticsPerson } from "@/lib/analytics";
import { BOARD_STATUSES } from "@/lib/board-layout";
import { callQueryToParams } from "@/lib/calls";
import { forecastValue, WON_STATUSES, type StatusProbabilities } from "@/lib/deal";
import { GOAL_METRIC_INFO, GOAL_METRICS, periodRange, type GoalMetric } from "@/lib/goals";
import { leadQueryToParams, type LeadQuery } from "@/lib/lead-query";
import {
  ACTIVITY_LIST_LIMIT,
  ACTIVITY_METRICS,
  ACTIVITY_WINDOWS,
  activityListHref,
  activityWindows,
  FOLLOW_UP_METRICS,
  type ActivityCell,
  type ActivityList,
  type ActivityListKind,
  type ActivityListParams,
  type ActivityListRow,
  type ActivityMetric,
  type ActivityRow,
  listWindows,
  type ActivityWindow,
  type DateWindow,
  type ListWindow,
  type FollowUpMetric,
  type FollowUpRow,
  type OverviewActivity,
  type OverviewFollowUp,
  type OverviewGoal,
  type OverviewLeaderboard,
  type OverviewPipeline,
  type OverviewView,
  type PipelineNumbers,
  type PipelineRow,
  type RepTeamGoalLine,
  type WindowNumbers,
} from "@/lib/overview";
import { inboxHref } from "@/lib/sales-inbox";
import type { LeadStatus } from "@/lib/status-values";
import { addDays, easternDate, easternInstant, formatLongDate } from "@/lib/time";
import { ANALYTICS_TEAM_KEY, loadPeople, loadRangeCounts } from "./analytics";
import { requireUser, type CurrentUser } from "./auth";
import { loadStatusProbabilities } from "./deal";
import { activeReps, getLeaderboard, goalFor, loadTodayPace, metricCounts } from "./goals";
import { displayName } from "./lead-summary";
import { noNextStepWhere, obligationTask, obligationTaskJoin } from "./obligation";
import { countUnansweredByRep } from "./sales-inbox";
import { loadTodayWork, overdueByOwner } from "./today-work";
import { now as clockNow } from "@/lib/clock";

/**
 * The Overview (unit 4.2; done rules docs/done/reporting.md 4, 5, 6 and 17;
 * docs/architecture.md "Overview (unit 4.2)"). Four blocks, each read from
 * the functions the page it links to reads, so a number and its list agree:
 *
 * - Today's activity: `loadRangeCounts` (Sales Analytics' queries, 4.3a) over
 *   today, yesterday and the seven days before today. Calls and connects link
 *   to the Calls list (`direction=outgoing`, `connected=1`); emails sent and
 *   meetings booked, which no page lists by when and by whom, are listed on
 *   this page itself (`?list=`, `loadActivityList`, as the Forecast lists its
 *   Won leads). Texts: "—" (SMS is on hold).
 * - Pipeline by status: every lead outside Trash by status, with
 *   `forecastValue` (src/lib/deal.ts) for the weighted value, and the same
 *   at the end of last Sunday (US Eastern) rebuilt from `lead_status_history`
 *   (`pipelineThen`). Links: the Organizations list by status.
 * - Follow-up health: Today's overdue count (`overdueByOwner`,
 *   `loadTodayWork`), leads without a next step (`noNextStepWhere`, the lists'
 *   `?next=none`) and the Sales inbox's unanswered replies
 *   (`countUnansweredByRep`).
 * - Goal and leaderboard: 4.5a's team goal block (`loadTodayPace`) and this
 *   week's leaderboard (`getLeaderboard`), its top three.
 *
 * Who sees whom (rule 4, as Sales Analytics and the Forecast do it): admins
 * get every listed person's numbers and the team's; a rep gets only their own
 * numbers and links, and the team average as bare numbers. Nothing sent to a
 * rep carries another person's name, id or leads: team numbers are summed
 * on the server and only the averages leave it.
 *
 * Reads only (rule 17): nothing here inserts, updates or deletes a row.
 */

/** The people the Overview lists: every approved rep, and approved admins with anything to show. */
function listedPeople(people: readonly AnalyticsPerson[], hasNumbers: (id: string) => boolean): AnalyticsPerson[] {
  return people.filter((p) => p.role === "rep" || hasNumbers(p.id));
}

const EMPTY: AnalyticsCounts = EMPTY_COUNTS;

const METRIC_COUNT: Record<Exclude<ActivityMetric, "texts">, (c: AnalyticsCounts) => number> = {
  calls: (c) => c.callsMade,
  connects: (c) => c.connected,
  emails: (c) => c.emailsSent,
  meetings: (c) => c.meetingsBooked,
};

function windowRange(w: DateWindow): { start: Date; end: Date } {
  return { start: easternInstant(w.from), end: easternInstant(addDays(w.to, 1)) };
}

/** The Calls list for these agents (empty: every call the viewer sees) in the window, outgoing (and connected). */
function callsHref(reps: readonly string[], w: DateWindow, connected: boolean): string {
  const params = callQueryToParams({ reps: [...reps], from: w.from, to: w.to, outgoing: true, connected });
  return `/calls?${params.toString()}`;
}

function organizationsHref(query: Partial<LeadQuery>): string {
  const search = leadQueryToParams(query).toString();
  return search ? `/organizations?${search}` : "/organizations";
}

// --- Today's activity --------------------------------------------------------------------------

type CountsByWindow = Record<ActivityWindow, Map<string, AnalyticsCounts>>;

function activityRow(
  person: AnalyticsPerson | null,
  key: string,
  counts: CountsByWindow,
  windows: Record<ActivityWindow, DateWindow>,
  callReps: readonly string[],
  listPerson: string,
): ActivityRow {
  const cells = {} as Record<ActivityMetric, ActivityCell>;
  for (const metric of ACTIVITY_METRICS) {
    if (metric === "texts") {
      cells.texts = { numbers: null, hrefs: { today: null, yesterday: null, week: null } };
      continue;
    }
    const read = METRIC_COUNT[metric];
    const numbers: WindowNumbers = {
      today: read(counts.today.get(key) ?? EMPTY),
      yesterday: read(counts.yesterday.get(key) ?? EMPTY),
      week: read(counts.week.get(key) ?? EMPTY),
    };
    const hrefs = {} as Record<ActivityWindow, string | null>;
    for (const w of ACTIVITY_WINDOWS) {
      hrefs[w] =
        metric === "calls" || metric === "connects"
          ? callsHref(callReps, windows[w], metric === "connects")
          : activityListHref({ list: metric, window: w, person: listPerson });
    }
    cells[metric] = { numbers, hrefs };
  }
  return { person, cells };
}

function hasActivity(counts: CountsByWindow, id: string): boolean {
  return ACTIVITY_WINDOWS.some((w) => {
    const c = counts[w].get(id);
    return Boolean(c && c.callsMade + c.emailsSent + c.meetingsBooked > 0);
  });
}

// --- Pipeline by status ------------------------------------------------------------------------

/** Board order (board-layout.md), parked statuses included, then Do not call (never on the board). */
const PIPELINE_STATUSES: readonly LeadStatus[] = [...BOARD_STATUSES, "do_not_call"];

interface PipelineLead {
  status: LeadStatus;
  repId: string | null;
  dealValueCents: number | null;
  doNotCall: boolean;
}

/** Every lead outside Trash now. */
async function pipelineNow(db: Database): Promise<PipelineLead[]> {
  return db
    .select({ status: leads.status, repId: leads.assignedRepId, dealValueCents: leads.dealValueCents, doNotCall: leads.doNotCall })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(isNull(leads.deletedAt), isNull(organizations.deletedAt)));
}

/**
 * The leads as they stood at `at` (the end of last Sunday, US Eastern), from
 * the timeline rather than a snapshot table. A lead counts when it existed
 * then (created, or with a timeline row, by `at`) and neither it nor its organization had gone to Trash
 * by then (`deleted_at` unset or later). Its status then is the `to_status`
 * of its last timeline row at or before `at` (every row records the status
 * the lead had after it); with none, the `from_status` of its first row after
 * `at` (or that row's `to_status` when it was the first status given); with no
 * rows at all, its status now. Approximations (docs/known-limits.md): the
 * deal value, the do-not-call flag, the rep and the probabilities are today's,
 * and a lead restored from Trash counts as if it had never left.
 */
async function pipelineThen(db: Database, at: Date): Promise<PipelineLead[]> {
  const t = sql`${at.toISOString()}::timestamptz`;
  const result = await db.execute<{ status: LeadStatus; rep_id: string | null; deal_value_cents: number | null; do_not_call: boolean }>(sql`
    select
      coalesce(
        (select h.to_status from lead_status_history h
          where h.lead_id = l.id and h.created_at <= ${t}
          order by h.created_at desc, h.id desc limit 1),
        (select coalesce(h.from_status, h.to_status) from lead_status_history h
          where h.lead_id = l.id and h.created_at > ${t}
          order by h.created_at asc, h.id asc limit 1),
        l.status
      ) as status,
      l.assigned_rep_id as rep_id,
      l.deal_value_cents,
      l.do_not_call
    from leads l
    join organizations o on o.id = l.organization_id
    where (l.created_at <= ${t} or exists (select 1 from lead_status_history e where e.lead_id = l.id and e.created_at <= ${t}))
      and (l.deleted_at is null or l.deleted_at > ${t})
      and (o.deleted_at is null or o.deleted_at > ${t})`);
  return result.rows.map((r) => ({
    status: r.status,
    repId: r.rep_id,
    dealValueCents: r.deal_value_cents === null ? null : Number(r.deal_value_cents),
    doNotCall: Boolean(r.do_not_call),
  }));
}

function tally(rows: readonly PipelineLead[], probabilities: StatusProbabilities, keep: (l: PipelineLead) => boolean): Map<LeadStatus, PipelineNumbers> {
  const out = new Map<LeadStatus, PipelineNumbers>();
  for (const lead of rows) {
    if (!keep(lead)) continue;
    const n = out.get(lead.status) ?? { count: 0, weighted: 0, weightedLeads: 0 };
    n.count += 1;
    const fv = forecastValue({ status: lead.status, dealValueCents: lead.dealValueCents, doNotCall: lead.doNotCall, deletedAt: null }, probabilities);
    if (fv.value !== null && fv.countsInForecast) {
      n.weighted += fv.weighted ?? 0;
      n.weightedLeads += 1;
    }
    out.set(lead.status, n);
  }
  return out;
}

async function loadPipeline(db: Database, user: CurrentUser, listedIds: ReadonlySet<string>, now: Date): Promise<OverviewPipeline> {
  const since = weekStart(easternDate(now));
  const [probabilities, nowRows, thenRows] = await Promise.all([loadStatusProbabilities(db), pipelineNow(db), pipelineThen(db, easternInstant(since))]);
  const admin = user.role === "admin";
  const mine = (l: PipelineLead) => admin || l.repId === user.id;
  const team = (l: PipelineLead) => l.repId !== null && listedIds.has(l.repId);
  const nowMine = tally(nowRows, probabilities, mine);
  const thenMine = tally(thenRows, probabilities, mine);
  const teamNow = admin ? null : tally(nowRows, probabilities, team);
  const size = Math.max(1, listedIds.size);
  const rep = admin ? [] : [user.id];
  const zero: PipelineNumbers = { count: 0, weighted: 0, weightedLeads: 0 };
  const total: PipelineNumbers = { ...zero };
  const rows: PipelineRow[] = PIPELINE_STATUSES.map((status) => {
    const current = nowMine.get(status) ?? zero;
    const before = thenMine.get(status) ?? zero;
    total.count += current.count;
    total.weighted += current.weighted;
    total.weightedLeads += current.weightedLeads;
    const t = teamNow?.get(status) ?? zero;
    return {
      status,
      now: current,
      then: { count: before.count, weighted: before.weighted },
      countHref: organizationsHref({ statuses: [status], reps: rep }),
      // The leads behind the weighted value: a value, counted in forecasts (Won counts at 100%).
      weightedHref: organizationsHref({
        statuses: [status],
        reps: rep,
        hasDeal: true,
        openInForecast: !WON_STATUSES.has(status),
        sort: "deal",
        dir: "desc",
      }),
      teamAverage: admin ? null : { count: t.count / size, weighted: Math.round(t.weighted / size) },
    };
  });
  return { rows, since, total, totalHref: organizationsHref({ reps: rep }) };
}

// --- Follow-up health --------------------------------------------------------------------------

/** Leads without a next step per lead rep (null: unassigned), outside Trash. */
async function noNextStepByRep(db: Database, now: Date): Promise<{ byRep: Map<string | null, number>; total: number }> {
  const rows = await db
    .select({ repId: leads.assignedRepId, n: count() })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(obligationTask, obligationTaskJoin)
    .where(and(isNull(leads.deletedAt), isNull(organizations.deletedAt), noNextStepWhere(now)))
    .groupBy(leads.assignedRepId);
  const byRep = new Map<string | null, number>();
  let total = 0;
  for (const row of rows) {
    byRep.set(row.repId, Number(row.n));
    total += Number(row.n);
  }
  return { byRep, total };
}

interface FollowUpData {
  overdue: { byOwner: Map<string, number>; total: number };
  noNext: { byRep: Map<string | null, number>; total: number };
  unanswered: { byRep: Map<string | null, number>; total: number };
}

/**
 * Phase 8 (rep-workflow-fixes.md 1): an overdue-steps number opens Today showing only its rows, the overdue
 * follow-ups (`overdue=follow-ups`), which is the count it equals (Today's follow-up count, `overdueByOwner`).
 */
function followUpHrefs(personId: string | null, own: boolean): Record<FollowUpMetric, string> {
  if (own) {
    return {
      overdue: "/today?overdue=follow-ups",
      noNextStep: organizationsHref({ reps: [personId!], noNextStep: true }),
      unanswered: inboxHref({ unanswered: true, rep: personId }),
    };
  }
  return {
    overdue: `/today?${new URLSearchParams({ tasks: "everyone", ...(personId ? { owner: personId } : {}), overdue: "follow-ups" }).toString()}`,
    noNextStep: organizationsHref({ reps: personId ? [personId] : [], noNextStep: true }),
    unanswered: inboxHref({ unanswered: true, rep: personId }),
  };
}

function followUpNumbers(data: FollowUpData, id: string): Record<FollowUpMetric, number> {
  return {
    overdue: data.overdue.byOwner.get(id) ?? 0,
    noNextStep: data.noNext.byRep.get(id) ?? 0,
    unanswered: data.unanswered.byRep.get(id) ?? 0,
  };
}

function toRow(person: AnalyticsPerson | null, numbers: Record<FollowUpMetric, number>, hrefs: Record<FollowUpMetric, string>): FollowUpRow {
  const cells = {} as FollowUpRow["cells"];
  for (const m of FOLLOW_UP_METRICS) cells[m] = { n: numbers[m], href: hrefs[m] };
  return { person, cells };
}

// --- Goal and leaderboard ----------------------------------------------------------------------

const RANGE_WORD: Record<"day" | "week" | "month", string> = { day: "today", week: "this week", month: "this month" };

/** A rep's team goal block: each metric's team goal and the team's total (no names), their own count and the average. */
async function repTeamGoal(
  db: Database,
  user: CurrentUser,
  today: string,
  ids: readonly string[],
  windows: Record<ListWindow, DateWindow>,
): Promise<RepTeamGoalLine[]> {
  return Promise.all(
    GOAL_METRICS.map(async (metric) => {
      const info = GOAL_METRIC_INFO[metric];
      const range = periodRange(info.period, today);
      const [target, counts] = await Promise.all([goalFor(db, metric, "team", null, today), metricCounts(db, metric, range, [...ids])]);
      const total = ids.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0);
      const mine = (await metricCounts(db, metric, range, [user.id])).get(user.id) ?? 0;
      return {
        metric,
        label: info.label,
        when: RANGE_WORD[info.period],
        target,
        total,
        mine,
        mineHref: goalHref(metric, GOAL_WINDOW[info.period], user.id, ids, windows),
        average: ids.length ? total / ids.length : 0,
      };
    }),
  );
}

// --- The lists behind emails sent and meetings booked ------------------------------------------

interface ListRowDb {
  [column: string]: unknown;
  key: string;
  at: string | Date;
  uid: string | null;
  lead_id: string;
  organization_id: string;
  organization_name: string;
  assigned_rep_id: string | null;
  in_trash: boolean;
  subject: string | null;
  value: number | string | null;
  total: number;
  value_total: number | string | null;
}

const WINDOW_PHRASE: Record<ListWindow, string> = {
  today: "today",
  yesterday: "yesterday",
  week: "in the 7 days before today",
  this_week: "this week",
  this_month: "this month",
};

const LIST_TITLE: Record<ActivityListKind, string> = {
  emails: "Emails sent",
  meetings: "Meetings booked",
  goal_meetings: "Moves to Meeting booked (the goal's count)",
  won: "Deals won (the goal's count)",
};

/** The SQL for one list's rows (newest first, at most ACTIVITY_LIST_LIMIT, with the full count and value in every row). */
function listQuery(kind: ActivityListKind, ids: SQL, s: SQL, e: SQL): SQL {
  const org = sql`l.id as lead_id, o.id as organization_id, o.name as organization_name, l.assigned_rep_id,
    (l.deleted_at is not null or o.deleted_at is not null) as in_trash`;
  switch (kind) {
    // Sales Analytics' emails sent: lead_emails and CRM-sent lead_email_messages, by the sender.
    case "emails":
      return sql`
        select x.key, x.at, x.uid, ${org}, x.subject, null::bigint as value, count(*) over ()::int as total, null::bigint as value_total
        from (
          select 'e:' || le.id::text as key, le.lead_id, le.sent_by_id as uid, le.sent_at as at, le.subject from lead_emails le
          where le.sent_at >= ${s} and le.sent_at < ${e}
          union all
          select 'm:' || m.id::text, m.lead_id, m.sent_by_id, m.message_at, m.subject from lead_email_messages m
          where m.source = 'crm' and m.direction = 'out' and m.message_at >= ${s} and m.message_at < ${e}
        ) x
        join leads l on l.id = x.lead_id
        join organizations o on o.id = l.organization_id
        where x.uid in (${ids})
        order by x.at desc, x.key
        limit ${ACTIVITY_LIST_LIMIT}`;
    // Sales Analytics' meetings booked: leads moved to Meeting booked, each once, by the person who moved it else the lead's rep.
    case "meetings":
      return sql`
        select 'l:' || a.lead_id::text as key, min(a.created_at) as at, (array_agg(a.uid order by a.created_at, a.id))[1] as uid,
          ${org}, null::text as subject, null::bigint as value, count(*) over ()::int as total, null::bigint as value_total
        from (
          select h.id, h.lead_id, h.created_at, coalesce(h.changed_by_id, hl.assigned_rep_id) as uid
          from lead_status_history h
          join leads hl on hl.id = h.lead_id
          where h.kind = 'status_change' and h.to_status = 'meeting_booked'
            and h.from_status is distinct from h.to_status
            and h.created_at >= ${s} and h.created_at < ${e}
        ) a
        join leads l on l.id = a.lead_id
        join organizations o on o.id = l.organization_id
        where a.uid in (${ids})
        group by a.lead_id, l.id, o.id
        order by min(a.created_at) desc, a.lead_id
        limit ${ACTIVITY_LIST_LIMIT}`;
    // Goals' meetings booked (metricCounts): every status change to Meeting booked made by the person.
    case "goal_meetings":
      return sql`
        select 'h:' || h.id::text as key, h.created_at as at, h.changed_by_id as uid, ${org}, null::text as subject,
          null::bigint as value, count(*) over ()::int as total, null::bigint as value_total
        from lead_status_history h
        join leads l on l.id = h.lead_id
        join organizations o on o.id = l.organization_id
        where h.kind = 'status_change' and h.to_status = 'meeting_booked'
          and h.from_status is distinct from 'meeting_booked'
          and h.changed_by_id in (${ids})
          and h.created_at >= ${s} and h.created_at < ${e}
        order by h.created_at desc, h.id
        limit ${ACTIVITY_LIST_LIMIT}`;
    // Goals' deals won and revenue (metricCounts): leads moved to Won by the person, still Won and outside Trash,
    // each lead once per person.
    case "won": {
      const won = sql.join(
        [...WON_STATUSES].map((status) => sql`${status}`),
        sql`, `,
      );
      return sql`
        select 'w:' || h.changed_by_id::text || ':' || l.id::text as key, min(h.created_at) as at, h.changed_by_id as uid, ${org},
          null::text as subject, l.deal_value_cents as value, count(*) over ()::int as total,
          sum(coalesce(l.deal_value_cents, 0)) over ()::bigint as value_total
        from lead_status_history h
        join leads l on l.id = h.lead_id
        join organizations o on o.id = l.organization_id
        where h.kind = 'status_change' and h.to_status::text in (${won})
          and h.from_status is distinct from h.to_status
          and h.changed_by_id in (${ids})
          and h.created_at >= ${s} and h.created_at < ${e}
          and l.status::text in (${won}) and l.deleted_at is null and o.deleted_at is null
        group by h.changed_by_id, l.id, o.id
        order by min(h.created_at) desc, l.id
        limit ${ACTIVITY_LIST_LIMIT}`;
    }
  }
}

/**
 * The rows behind a number no other page lists, with the same definitions
 * as the count it opens from (see `listQuery`). The team is every approved
 * person for the activity lists and the active reps for the goal lists, as
 * the counts are. A rep gets only their own rows, and a row on a lead that
 * is now another rep's shows no organization or subject.
 */
async function loadActivityList(
  db: Database,
  user: CurrentUser,
  params: ActivityListParams,
  people: readonly AnalyticsPerson[],
  goalTeam: readonly string[],
  windows: Record<ListWindow, DateWindow>,
): Promise<ActivityList> {
  const admin = user.role === "admin";
  const person = admin
    ? (people.find((p) => p.id === params.person) ?? null)
    : (people.find((p) => p.id === user.id) ?? { id: user.id, name: displayName(user) ?? user.email, role: user.role });
  const goalList = params.list === "goal_meetings" || params.list === "won";
  const ids = person ? [person.id] : goalList ? [...goalTeam] : people.map((p) => p.id);
  const effective: ActivityListParams = { ...params, person: person ? person.id : "team" };
  const { start, end } = windowRange(windows[params.window]);
  let rows: ListRowDb[] = [];
  if (ids.length) {
    const idList = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const query = listQuery(params.list, idList, sql`${start.toISOString()}::timestamptz`, sql`${end.toISOString()}::timestamptz`);
    rows = (await db.execute<ListRowDb>(query)).rows;
  }
  const names = new Map(people.map((p) => [p.id, p.name]));
  const listRows: ActivityListRow[] = rows.map((r) => {
    // A rep never sees another rep's organization (as the Calls list shows it): no name, no subject.
    const hidden = !admin && r.assigned_rep_id !== null && r.assigned_rep_id !== user.id;
    return {
      key: r.key,
      at: new Date(r.at).toISOString(),
      organization: hidden ? null : { id: r.organization_id, name: r.organization_name, inTrash: Boolean(r.in_trash) },
      byName: admin ? (r.uid ? (names.get(r.uid) ?? "Someone no longer approved") : null) : null,
      subject: hidden ? null : r.subject,
      value: r.value === null || r.value === undefined ? null : Number(r.value),
    };
  });
  const who = admin ? (person ? `by ${person.name}` : goalList ? "by the active reps" : "by the whole team") : "by you";
  const w = windows[params.window];
  const dates = w.from === w.to ? formatLongDate(w.from) : `${formatLongDate(w.from)} – ${formatLongDate(w.to)}`;
  return {
    params: effective,
    title: `${LIST_TITLE[params.list]} ${WINDOW_PHRASE[params.window]} (${dates}) ${who}`,
    total: rows[0] ? Number(rows[0].total) : 0,
    valueTotal: params.list === "won" ? (rows[0] ? Number(rows[0].value_total ?? 0) : 0) : null,
    rows: listRows,
  };
}

// --- Where the goal and leaderboard numbers lead (rule 6) --------------------------------------

/** The goal period's list window: the day's, the week's (Monday to Sunday) or the month's. */
const GOAL_WINDOW: Record<"day" | "week" | "month", ListWindow> = { day: "today", week: "this_week", month: "this_month" };

/**
 * The list behind a goal or leaderboard count (Goals' `metricCounts`): calls
 * open the Calls list (outgoing, the person or the active reps, the period's
 * days; outgoing calls are never marked missed); meetings booked, deals won
 * and revenue open the Overview's own lists with the same definitions.
 */
function goalHref(metric: GoalMetric, window: ListWindow, person: string | "team", goalTeam: readonly string[], windows: Record<ListWindow, DateWindow>): string {
  if (metric === "calls_per_day") {
    const reps = person === "team" ? (goalTeam.length <= 20 ? goalTeam : []) : [person];
    return callsHref(reps, windows[window], false);
  }
  return activityListHref({ list: metric === "meetings_per_week" ? "goal_meetings" : "won", window, person });
}

// --- The page ----------------------------------------------------------------------------------

/** The Overview for the signed-in person (see the file comment). */
export async function getOverview(list: ActivityListParams | null): Promise<OverviewView> {
  const user = await requireUser();
  // The clock is read after the session (cookies) has made the render dynamic. Phase 8: `now()` (src/lib/clock.ts),
  // so the e2e test clock freezes the Overview's overdue steps with Today's.
  const now = clockNow();
  return loadOverview(await getDb(), user, list, now);
}

export async function loadOverview(db: Database, user: CurrentUser, listParams: ActivityListParams | null, now: Date): Promise<OverviewView> {
  const admin = user.role === "admin";
  const today = easternDate(now);
  const windows = activityWindows(today);
  const allWindows = listWindows(today);
  const [people, reps] = await Promise.all([loadPeople(db), activeReps(db)]);
  const ids = people.map((p) => p.id);
  // The goal and leaderboard counts are over the active reps (Goals, 4.5a).
  const goalTeam = reps.map((r) => r.id);

  const [rangeCounts, overdue, noNext, unanswered, myOverdue, goal, board] = await Promise.all([
    loadRangeCounts(
      db,
      ids,
      ACTIVITY_WINDOWS.map((w) => windowRange(windows[w])),
      now,
    ),
    overdueByOwner(db, now),
    noNextStepByRep(db, now),
    countUnansweredByRep(db),
    admin ? Promise.resolve(null) : loadTodayWork(db, user, { firstCalls: false, now }).then((w) => w.overdue),
    admin ? loadTodayPace(db, user, now) : repTeamGoal(db, user, today, goalTeam, allWindows),
    getLeaderboard({ period: "week" }, { now }),
  ]);
  const counts: CountsByWindow = { today: rangeCounts[0], yesterday: rangeCounts[1], week: rangeCounts[2] };
  const follow: FollowUpData = { overdue, noNext, unanswered };

  const listed = listedPeople(people, (id) => {
    const f = followUpNumbers(follow, id);
    return hasActivity(counts, id) || f.overdue + f.noNextStep + f.unanswered > 0;
  });
  const listedIds = new Set(listed.map((p) => p.id));
  const teamSize = Math.max(1, listed.length);

  // Today's activity.
  let activity: OverviewActivity;
  if (admin) {
    // The Calls list takes at most 20 reps; a bigger team's link lists every call instead.
    const teamReps = listed.length <= 20 ? listed.map((p) => p.id) : [];
    activity = {
      main: activityRow(null, ANALYTICS_TEAM_KEY, counts, windows, teamReps, "team"),
      people: listed.map((p) => activityRow(p, p.id, counts, windows, [p.id], p.id)),
      teamAverage: null,
      windows,
    };
  } else {
    const self: AnalyticsPerson = people.find((p) => p.id === user.id) ?? { id: user.id, name: displayName(user) ?? user.email, role: user.role };
    const average = {} as Record<ActivityMetric, WindowNumbers | null>;
    for (const metric of ACTIVITY_METRICS) {
      if (metric === "texts") {
        average.texts = null;
        continue;
      }
      const read = METRIC_COUNT[metric];
      // The team's total over the listed people (the ids passed are every approved person; those
      // not listed have nothing in these windows), divided per person.
      average[metric] = {
        today: read(counts.today.get(ANALYTICS_TEAM_KEY) ?? EMPTY) / teamSize,
        yesterday: read(counts.yesterday.get(ANALYTICS_TEAM_KEY) ?? EMPTY) / teamSize,
        week: read(counts.week.get(ANALYTICS_TEAM_KEY) ?? EMPTY) / teamSize,
      };
    }
    activity = { main: activityRow(self, user.id, counts, windows, [user.id], user.id), people: null, teamAverage: average, windows };
  }

  // Follow-up health.
  let followUp: OverviewFollowUp;
  if (admin) {
    followUp = {
      people: listed.map((p) => toRow(p, followUpNumbers(follow, p.id), followUpHrefs(p.id, false))),
      main: toRow(null, { overdue: overdue.total, noNextStep: noNext.total, unanswered: unanswered.total }, followUpHrefs(null, false)),
      teamAverage: null,
    };
  } else {
    const own = followUpNumbers(follow, user.id);
    const average = {} as Record<FollowUpMetric, number>;
    for (const m of FOLLOW_UP_METRICS) average[m] = listed.reduce((sum, p) => sum + followUpNumbers(follow, p.id)[m], 0) / teamSize;
    followUp = {
      people: null,
      // The rep's own overdue count is their Today's, where it links.
      main: toRow(null, { ...own, overdue: myOverdue ?? 0 }, followUpHrefs(user.id, true)),
      teamAverage: average,
    };
  }

  const pipeline = await loadPipeline(db, user, listedIds, now);

  // Goal and leaderboard: each count opens the rows it counts (goalHref), in place of Goals' own links.
  let overviewGoal: OverviewGoal;
  if (Array.isArray(goal)) overviewGoal = { kind: "rep", lines: goal };
  else if (goal.kind === "admin") {
    const lines = goal.lines.map((line) => {
      const window = GOAL_WINDOW[GOAL_METRIC_INFO[line.metric].period];
      return {
        ...line,
        href: goalHref(line.metric, window, "team", goalTeam, allWindows),
        reps: line.reps.map((r) => ({ ...r, href: goalHref(line.metric, window, r.id, goalTeam, allWindows) })),
      };
    });
    overviewGoal = { kind: "admin", pace: { ...goal, lines } };
  } else overviewGoal = { kind: "rep", lines: [] };

  // This week's board: every metric's count is over the board's week (Monday to Sunday).
  let leaderboard: OverviewLeaderboard;
  if (board.kind === "admin") {
    const top = board.entries.slice(0, 3).map((e) => ({ ...e, href: goalHref(board.metric, "this_week", e.id, goalTeam, allWindows) }));
    leaderboard = { kind: "admin", board, top };
  } else {
    const me = board.me ? { ...board.me, href: goalHref(board.metric, "this_week", user.id, goalTeam, allWindows) } : null;
    leaderboard = { kind: "rep", board: { ...board, me } };
  }

  const list = listParams ? await loadActivityList(db, user, listParams, people, goalTeam, allWindows) : null;

  return {
    viewerRole: admin ? "admin" : "rep",
    viewerId: user.id,
    today,
    readAt: now.toISOString(),
    teamSize,
    activity,
    list,
    pipeline,
    followUp,
    goal: overviewGoal,
    leaderboard,
  };
}
