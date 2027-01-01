import { and, asc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { leadTracks, leads, organizations, tasks, users } from "@/db/schema";
import { trackStep, type TrackKind, type TrackVariant } from "@/lib/follow-up";
import {
  isLeadState,
  LEAD_STATES,
  NO_NEXT_STEP_EXCLUDED_STATES,
  OBLIGATION_KINDS,
  salesDayBounds,
  WARM_STATES,
  type DueFilter,
  type LeadObligation,
  type LeadState,
  type ObligationKind,
  type ReviewReason,
} from "@/lib/obligation";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
// Unit 8.5: "now" defaults read the Phase 8 test clock (src/lib/clock.ts; the real time outside tests).
import { now as clockNow } from "@/lib/clock";

/**
 * Run 2, the shared rule: ONE place that says what a lead owes next and which
 * state it is in (done rules second-walkthrough-runs.md "Shared rule", R01,
 * R02, R03's first call; lead-states.md 2 and 3). It is SQL, so the lists can
 * filter, count and sort by it, and every lead summary carries it
 * (`obligationColumns` in src/server/lead-summary.ts's `leadSummaryColumns`;
 * `toObligation` turns a row into `LeadSummary.obligation`). Today, the
 * Organizations table and board, Interested, the slide-over and record (Work
 * panel and Tasks), the Sales inbox's Emails due and Download CSV all read it;
 * none of them reads the stored cold step (`leads.nextStep`, `leads.dueDate`,
 * the imported work tab) as active work any more.
 *
 * The obligation (the derivation order, also in docs/architecture.md,
 * "Lead obligation and state (Run 2)"):
 *  1. In Trash: nothing.
 *  2. A contact stop (do not call, or an open "phone is a do-not-call lead's"
 *     Review item): nothing may be done; no due time.
 *  2a. Status Won (unit 4.1b): nothing owed, no due time, whatever task is
 *     still open on the lead (moving to Won stops its track and cancels the
 *     step; a task a person added stays on the record, off the queues).
 *  3. Else the lead's open task that isn't a custom task: a follow-up
 *     engine's step (or, unit 3.27, the CRM's default next step after
 *     Interested or Not connected, `tasks.defaultStep`) before any task a
 *     person added (so a leftover reminder can't hide an open email request,
 *     R01), earliest first; unless a booked
 *     meeting (status Meeting booked with its time) comes before it: then the
 *     meeting. Its kind: a Meeting booked track's first step is the invite;
 *     any other Send info is an email; only a Callback requested track's
 *     first step is a callback (an agreed time; a Call back task a person
 *     added is a follow-up call); a Nurture track's step is a check-in; the
 *     rest are follow-up calls (a default next step included: its lead is
 *     in the Interested state after Interested, In follow-up after Not
 *     connected).
 *
 * Today also lists a booked meeting at its own time (an agreed time, counted
 * in the header) when the obligation is one of the meeting's preparation
 * steps (`obligationMeetingAt`, src/server/today-work.ts).
 *  4. Else nothing owed; a lead in the Never called state owes a first call
 *     with no due date.
 *
 * The state, the first that applies: In Trash; Do not call (a contact stop);
 * Won (status Won, unit 4.1b; a Won lead with a contact stop reads Do not call); Meeting (a booked meeting, or a Meeting booked track's step, is owed);
 * Callback; Email due; Interested (status Interested); Nurture (a nurture
 * check-in is owed, or status Nurture or Not interested); In follow-up (any
 * other open step); Review (an open Review item); Closed for now; Never
 * called (R03's first call: status New, an owner, a usable phone, no
 * recorded attempt, no old agreed time and no overdue stored step); else
 * Review (an inconsistent or legacy record, with the reason).
 *
 * A recorded attempt: a JustCall call on the lead, a call started from the
 * CRM, a logged outcome or any status change away from New on the timeline,
 * or any follow-up track ever started. Each only needs to exist once, so one
 * interaction seen twice (the timeline and a synced call) can't count twice,
 * and an empty sync result can't make a called lead fresh.
 *
 * No session here (like lead-summary.ts): callers apply visibility.
 */

const qb = new QueryBuilder();

/** Per lead, its open task that isn't a custom task (a follow-up or default step first, then the earliest), with its track. */
export const obligationTask = qb
  .selectDistinctOn([tasks.leadId], {
    leadId: sql<string>`${tasks.leadId}`.as("ob_lead_id"),
    id: sql<string>`${tasks.id}`.as("ob_task_id"),
    type: sql<string>`${tasks.type}`.as("ob_task_type"),
    title: sql<string>`${tasks.title}`.as("ob_task_title"),
    dueAt: sql<Date>`${tasks.dueAt}`.as("ob_task_due_at"),
    ownerId: sql<string | null>`${tasks.ownerId}`.as("ob_task_owner_id"),
    trackId: sql<string | null>`${tasks.trackId}`.as("ob_track_id"),
    trackStep: sql<number | null>`${tasks.trackStep}`.as("ob_track_step"),
    trackKind: sql<string | null>`${leadTracks.kind}`.as("ob_track_kind"),
    trackVariant: sql<string | null>`${leadTracks.variant}`.as("ob_track_variant"),
    // Unit 5.5a: the step is paused after the lead replied (not due until resumed).
    pausedAt: sql<Date | null>`${tasks.pausedAt}`.as("ob_task_paused_at"),
  })
  .from(tasks)
  .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
  .where(and(eq(tasks.status, "open"), ne(tasks.type, "custom")))
  // Unit 3.27: the CRM's default next step (Interested, Not connected) ranks with the engine's steps.
  .orderBy(asc(tasks.leadId), sql`(${tasks.trackId} is null and ${tasks.defaultStep} is null)`, asc(tasks.dueAt), asc(tasks.id))
  .as("ob_task");

/** The obligation task's owner (for their name). */
export const obligationOwners = alias(users, "ob_owner");

/** Join conditions: `.leftJoin(obligationTask, obligationTaskJoin).leftJoin(obligationOwners, obligationOwnerJoin)`. */
export const obligationTaskJoin = eq(obligationTask.leadId, leads.id);
export const obligationOwnerJoin = eq(obligationOwners.id, obligationTask.ownerId);

const T = obligationTask;

const trashed = sql`(${leads.deletedAt} is not null or ${organizations.deletedAt} is not null)`;
const dncPhoneOpen = sql`exists (select 1 from review_items ob_ri where ob_ri.lead_id = ${leads.id} and ob_ri.reason = 'dnc_phone' and ob_ri.resolved_at is null)`;
/** A contact stop: do not call, or outreach paused by a do-not-call phone match (unit 2.3c). */
const stopped = sql`(${leads.doNotCall} or ${dncPhoneOpen})`;
const meetingAt = sql`(case when ${leads.status} = 'meeting_booked' then ${leads.agreedTime} end)`;
/** The booked meeting's time (status Meeting booked), whatever the obligation; Today lists it as an agreed time (R02-C). */
export const obligationMeetingAt = sql<Date | null>`${meetingAt}`;
const hasTask = sql`(${T.id} is not null)`;
const useMeeting = sql`(${meetingAt} is not null and (${T.dueAt} is null or ${meetingAt} < ${T.dueAt}))`;
const inviteTask = sql`(${T.trackKind} = 'meeting' and ${T.trackStep} = 0)`;
/** An agreed callback: only a Callback requested track's first step (lead-states.md 2), never a reminder a person added. */
const callbackTask = sql`(${T.trackKind} = 'callback' and ${T.trackStep} = 0)`;
/** The first open Review item's reason other than the do-not-call phone match (that one is a stop). */
const reviewItem = sql`(select ob_rv.reason::text from review_items ob_rv where ob_rv.lead_id = ${leads.id} and ob_rv.reason <> 'dnc_phone' and ob_rv.resolved_at is null order by ob_rv.created_at, ob_rv.id limit 1)`;
const attempted = sql`(exists (select 1 from calls ob_c where ob_c.lead_id = ${leads.id})
  or exists (select 1 from lead_status_history ob_h where ob_h.lead_id = ${leads.id}
    and (ob_h.kind = 'justcall_call' or (ob_h.kind = 'status_change' and (ob_h.logs_outcome or ob_h.to_status <> 'new'))))
  or exists (select 1 from lead_tracks ob_lt where ob_lt.lead_id = ${leads.id}))`;

/** Unit 4.1b: a won deal owes nothing (no next step, no due time), like a lead in Trash. */
const won = sql`(${leads.status} = 'won')`;

/** What is owed (see the file comment); "first_call" is the Never called state's, added by `toObligation`. */
export const obligationKind = sql<ObligationKind>`(case
  when ${trashed} then 'none'
  when ${stopped} then 'contact_stop'
  when ${won} then 'none'
  when ${useMeeting} then 'meeting'
  when ${hasTask} then (case
    when ${inviteTask} then 'invite'
    when ${T.type} = 'send_info' then 'email'
    when ${callbackTask} then 'callback'
    when ${T.trackKind} = 'nurture' then 'nurture_check_in'
    else 'follow_up_call' end)
  else 'none' end)`;

/**
 * When it is due: the task's due time or the meeting's; null when nothing is owed or the contact is stopped.
 * Unit 5.5a (cadences.md 2): null too for a follow-up step paused after the lead replied, so no list, count or
 * Today section treats it as due or overdue until someone resumes it (its kind and state stay what they were).
 */
export const obligationDueAt = sql<Date | null>`(case
  when ${trashed} or ${stopped} or ${won} then null
  when ${useMeeting} then ${meetingAt}
  when ${hasTask} and ${T.pausedAt} is not null then null
  when ${hasTask} then ${T.dueAt}
  else null end)`;

/** Whose it is: the task's owner, else the lead's rep. */
export const obligationOwnerId = sql<string | null>`(case
  when ${hasTask} and not ${useMeeting} then ${T.ownerId}
  else ${leads.assignedRepId} end)`;

/** R03's first call, given everything before it in the state order has not applied. */
function firstCallFacts(today: string): SQL {
  return sql`(${leads.status} = 'new' and ${leads.assignedRepId} is not null and ${leads.phone} is not null
    and ${leads.agreedTime} is null and (${leads.dueDate} is null or ${leads.dueDate} >= ${today}::date)
    and not ${attempted})`;
}

/** The lead's state (lead-states.md 2), as of the Eastern day `today` (only "an overdue stored step" reads it). */
export function leadStateSql(today: string): SQL<LeadState> {
  return sql<LeadState>`(case
    when ${trashed} then 'in_trash'
    when ${stopped} then 'do_not_call'
    when ${won} then 'won'
    when ${useMeeting} or (${hasTask} and ${T.trackKind} = 'meeting') then 'meeting'
    when ${hasTask} and ${callbackTask} then 'callback'
    when ${hasTask} and ${T.type} = 'send_info' then 'email_due'
    when ${leads.status} = 'interested' then 'interested'
    when (${hasTask} and ${T.trackKind} = 'nurture') or ${leads.status} in ('nurture', 'not_interested') then 'nurture'
    when ${hasTask} then 'in_follow_up'
    when ${reviewItem} is not null then 'review'
    when ${leads.status} = 'closed_for_now' then 'closed_for_now'
    when ${firstCallFacts(today)} then 'never_called'
    else 'review' end)`;
}

/**
 * Why a Review lead is in Review, in the order the state checks it. Read
 * only for a lead whose state is Review (it says nothing for the others).
 */
function reviewReasonSql(today: string): SQL<ReviewReason> {
  return sql<ReviewReason>`(case
    when ${reviewItem} is not null then 'review_item'
    when ${leads.assignedRepId} is null then 'no_owner'
    when ${leads.phone} is null then 'no_phone'
    when ${leads.status} <> 'new' then 'no_open_step'
    when ${attempted} then 'attempted'
    when ${leads.agreedTime} is not null then 'stale_agreement'
    when ${leads.dueDate} < ${today}::date then 'stale_step'
    else 'unknown' end)`;
}

const asDate = (value: unknown): Date | null => (value == null ? null : new Date(value as string));

/**
 * The columns a lead summary needs for its obligation, as of `now` (the
 * Eastern day only decides whether a stored due date is overdue). The query
 * must join `organizations`, `users` (the rep), `obligationTask` and
 * `obligationOwners` (see `obligationTaskJoin`).
 */
export function obligationColumns(now: Date = clockNow()) {
  const today = easternDate(now);
  return {
    obKind: obligationKind,
    obState: leadStateSql(today),
    obDueAt: obligationDueAt.mapWith(asDate),
    obOwnerId: obligationOwnerId,
    obTaskId: T.id,
    obTaskType: T.type,
    obTaskTitle: T.title,
    obTaskOwnerId: T.ownerId,
    obTrackId: T.trackId,
    obTrackStep: T.trackStep,
    obTrackKind: T.trackKind,
    obTrackVariant: T.trackVariant,
    obOwnerName: obligationOwners.name,
    obOwnerEmail: obligationOwners.email,
    obMeetingAt: meetingAt.mapWith(asDate),
    obReviewReason: reviewReasonSql(today),
    obReviewItem: sql<string | null>`${reviewItem}`,
  };
}

/** A row with `obligationColumns`, plus the lead fields `toObligation` reads. */
export interface ObligationRow {
  obKind: string;
  obState: string;
  obDueAt: Date | null;
  obOwnerId: string | null;
  obTaskId: string | null;
  obTaskType: string | null;
  obTaskTitle: string | null;
  obTaskOwnerId: string | null;
  obTrackId: string | null;
  obTrackStep: number | null;
  obTrackKind: string | null;
  obTrackVariant: string | null;
  obOwnerName: string | null;
  obOwnerEmail: string | null;
  obMeetingAt: Date | null;
  obReviewReason: string | null;
  obReviewItem: string | null;
  assignedRepId: string | null;
  repName: string | null;
  repEmail: string | null;
  workingEmail: string | null;
  doNotEmail: boolean;
}

function nameOf(name: string | null, email: string | null): string | null {
  if (!email) return null;
  return name?.trim() || email.split("@")[0];
}

/** A row's obligation, as the screens get it (`LeadSummary.obligation`). */
export function toObligation(row: ObligationRow): LeadObligation {
  const state: LeadState = isLeadState(row.obState) ? row.obState : "review";
  let kind: ObligationKind = (OBLIGATION_KINDS as readonly string[]).includes(row.obKind) ? (row.obKind as ObligationKind) : "none";
  if (state === "never_called" && kind === "none") kind = "first_call";
  const taskKinds: ObligationKind[] = ["email", "invite", "callback", "follow_up_call", "nurture_check_in"];
  const fromTask = taskKinds.includes(kind) && row.obTaskId !== null;
  const ownerId = kind === "none" || kind === "contact_stop" ? null : row.obOwnerId;
  const ownerName =
    ownerId === null
      ? null
      : fromTask && ownerId === row.obTaskOwnerId
        ? nameOf(row.obOwnerName, row.obOwnerEmail)
        : ownerId === row.assignedRepId
          ? nameOf(row.repName, row.repEmail)
          : null;
  const title =
    kind === "meeting" ? "Meeting at the agreed time" : kind === "first_call" ? "First call" : fromTask ? row.obTaskTitle : null;
  const sends = kind === "email" || kind === "invite";
  return {
    kind,
    state,
    taskId: fromTask ? row.obTaskId : null,
    title,
    dueAt: row.obDueAt && kind !== "first_call" ? row.obDueAt.toISOString() : null,
    ownerId,
    ownerName,
    appointmentAt: row.obMeetingAt && (kind === "meeting" || kind === "invite" || row.obTrackKind === "meeting") ? row.obMeetingAt.toISOString() : null,
    followUp: fromTask && row.obTrackId !== null,
    trackKind: fromTask ? row.obTrackKind : null,
    trackStep: fromTask ? row.obTrackStep : null,
    blocker: sends ? (row.doNotEmail ? "do_not_email" : row.workingEmail?.trim() ? null : "no_email") : null,
    reviewReason: state === "review" ? ((row.obReviewReason as ReviewReason | null) ?? "unknown") : null,
    reviewItem: state === "review" ? row.obReviewItem : null,
  };
}

/** The obligation task's follow-up step (for its email template), or null. */
export function obligationStep(row: Pick<ObligationRow, "obTrackId" | "obTrackStep" | "obTrackKind" | "obTrackVariant">) {
  if (!row.obTrackId || row.obTrackStep === null || !row.obTrackKind) return null;
  return trackStep(row.obTrackKind as TrackKind, (row.obTrackVariant ?? null) as TrackVariant, row.obTrackStep);
}

// --- Filters (R02) ----------------------------------------------------------------

const ts = (instant: Date) => sql`${instant.toISOString()}::timestamptz`;

/**
 * A due filter on the obligation's due time (R02; mirrors `dueMatches` in
 * src/lib/obligation.ts): Due today is open work due during the Eastern
 * sales day, late or not; Overdue is a deadline strictly before `now`; "open"
 * is either (each lead once); "week" seven sales days from today; "none"
 * nothing due.
 */
export function dueWhere(due: DueFilter, now: Date): SQL {
  const { start, end, weekEnd } = salesDayBounds(easternDate(now));
  switch (due) {
    case "overdue":
      return sql`${obligationDueAt} < ${ts(now)}`;
    case "today":
      return sql`(${obligationDueAt} >= ${ts(start)} and ${obligationDueAt} < ${ts(end)})`;
    case "open":
      return sql`${obligationDueAt} < ${ts(end)}`;
    case "week":
      return sql`(${obligationDueAt} >= ${ts(start)} and ${obligationDueAt} < ${ts(weekEnd)})`;
    case "none":
      return sql`${obligationDueAt} is null`;
  }
}

/**
 * Unit 4.2: leads "without a next step" (the Overview's follow-up health and
 * the lists' `?next=none`): nothing owed, and not in Trash, Closed for now,
 * Won or Never called. Mirrors `hasNoNextStep` (src/lib/obligation.ts). The
 * query must join `obligationTask` (`obligationTaskJoin`).
 */
export function noNextStepWhere(now: Date): SQL {
  const excluded = sql.join(
    NO_NEXT_STEP_EXCLUDED_STATES.map((s) => sql`${s}`),
    sql`, `,
  );
  return sql`(${obligationKind} = 'none' and ${leadStateSql(easternDate(now))} not in (${excluded}))`;
}

/** Leads in one of these states. */
export function stateWhere(states: readonly LeadState[], now: Date): SQL | undefined {
  const valid = states.filter(isLeadState);
  if (!valid.length) return undefined;
  return inArray(leadStateSql(easternDate(now)), valid);
}

/** The Interested list (R01): a warm status, or a warm open obligation. Mirrors `isWarmLead`. */
export function warmWhere(warmStatuses: readonly LeadStatus[], now: Date): SQL {
  return or(inArray(leads.status, [...warmStatuses]), inArray(leadStateSql(easternDate(now)), [...WARM_STATES]))!;
}

/** Sorting by state, in the order of `LEAD_STATES`. */
export function stateRank(now: Date): SQL {
  const state = leadStateSql(easternDate(now));
  return sql`(case ${state} ${sql.raw(LEAD_STATES.map((s, i) => `when '${s}' then ${i}`).join(" "))} end)`;
}
