import type { LeadStatus } from "./status-values";
import { addDays, easternDate, easternInstant, formatEasternTime, formatShortDate } from "./time";

/**
 * Run 2, the shared rule (done rules second-walkthrough-runs.md "Shared
 * rule", R01, R02; lead-states.md 2 and 3): what a lead owes next, and the
 * one state it is in. The server derives both in ONE place,
 * src/server/obligation.ts (SQL, so lists can filter, count and sort by
 * them), and sends them on every lead summary (`LeadSummary.obligation`).
 * Every screen (Today, Organizations table and board, Interested, the Work
 * panel on the slide-over and record, Tasks, Sales inbox) reads next step,
 * due time, owner and membership from it, never from the stored cold step
 * (`leads.nextStep`, `leads.dueDate`, the imported work tab), which is
 * history once an obligation is open.
 *
 * This file is the browser-safe half: the shapes, the words, and the few
 * membership checks the lists repeat in the browser for live updates
 * (mirroring the server's SQL, as `matchesQuery` already does for filters).
 */

/**
 * A lead's state (lead-states.md rule 2), exactly one per lead. In filter
 * order. Unit 4.1b adds Won (status Won: the deal is won, nothing is owed),
 * next to Closed for now (open question 480).
 */
export const LEAD_STATES = [
  "never_called",
  "in_follow_up",
  "callback",
  "email_due",
  "meeting",
  "interested",
  "won",
  "nurture",
  "closed_for_now",
  "review",
  "do_not_call",
  "in_trash",
] as const;
export type LeadState = (typeof LEAD_STATES)[number];

export const LEAD_STATE_LABELS: Record<LeadState, string> = {
  never_called: "Never called",
  in_follow_up: "In follow-up",
  callback: "Callback",
  email_due: "Email due",
  meeting: "Meeting",
  interested: "Interested",
  won: "Won",
  nurture: "Nurture",
  closed_for_now: "Closed for now",
  review: "Review",
  do_not_call: "Do not call",
  in_trash: "In Trash",
};

export function isLeadState(value: unknown): value is LeadState {
  return typeof value === "string" && (LEAD_STATES as readonly string[]).includes(value);
}

/**
 * What is owed: an email to send, a meeting invitation, a callback at an
 * agreed time, the meeting itself, a follow-up call, a nurture check-in, a
 * first call; or a contact stop (nothing may be done), or nothing.
 */
export const OBLIGATION_KINDS = [
  "email",
  "invite",
  "callback",
  "meeting",
  "follow_up_call",
  "nurture_check_in",
  "first_call",
  "contact_stop",
  "none",
] as const;
export type ObligationKind = (typeof OBLIGATION_KINDS)[number];

/**
 * Why a lead is in Review when it is (lead-states.md "Governed by the second
 * walkthrough": inconsistent and legacy records go to review, never into
 * first calls; R01: ambiguous legacy cases go to review).
 */
export type ReviewReason =
  | "review_item"
  | "no_owner"
  | "no_phone"
  | "no_open_step"
  | "attempted"
  | "stale_agreement"
  | "stale_step"
  | "unknown";

export const REVIEW_REASON_LABELS: Record<ReviewReason, string> = {
  review_item: "A Review item is open on this lead",
  no_owner: "No rep owns it, so it isn't anyone's first call",
  no_phone: "No usable phone number",
  no_open_step: "Its status expects follow-up, but no step is open",
  attempted: "Called before, but nothing is scheduled",
  stale_agreement: "An old agreed time with no open task",
  stale_step: "An overdue step with no open task",
  unknown: "Nothing is scheduled",
};

/** Why an email or invitation can't be sent yet (R01: the row shows the repair). */
export type ObligationBlocker = "no_email" | "do_not_email";

export interface LeadObligation {
  kind: ObligationKind;
  state: LeadState;
  /** The open task behind it (a follow-up step or a task someone added); null for a meeting, a first call, a stop or nothing. */
  taskId: string | null;
  /** What is owed, in words: the task's title, "Meeting at the agreed time", "First call", ... Null for nothing. */
  title: string | null;
  /** When it is due (ISO instant); null when nothing is due (a first call has no due date, lead-states.md 3). */
  dueAt: string | null;
  /** Whose it is: the task's owner, or the lead's rep. */
  ownerId: string | null;
  ownerName: string | null;
  /** The meeting time (an appointment), shown apart from the deadline above (R02). */
  appointmentAt: string | null;
  /** A step of a follow-up track. */
  followUp: boolean;
  /** The step's track, e.g. "email", for the words around it. */
  trackKind: string | null;
  /** The step's index in its track (0 is the first), shown as "step 1" (lead-states.md 2: In follow-up names the track and step). */
  trackStep?: number | null;
  /** The email or invitation can't be sent yet, and why (the row offers Add email). */
  blocker: ObligationBlocker | null;
  /** Only in Review: why. */
  reviewReason: ReviewReason | null;
  /** Only in Review for an open Review item: its reason as stored ("missing_phone"). */
  reviewItem: string | null;
}

/** A lead with nothing owed (for summaries built without the shared rule, e.g. in tests). */
export const NO_OBLIGATION: LeadObligation = {
  kind: "none",
  state: "review",
  taskId: null,
  title: null,
  dueAt: null,
  ownerId: null,
  ownerName: null,
  appointmentAt: null,
  followUp: false,
  trackKind: null,
  trackStep: null,
  blocker: null,
  reviewReason: "unknown",
  reviewItem: null,
};

/** The lead's obligation, or nothing owed when the summary has none. */
export function obligationOf(lead: { obligation?: LeadObligation | null }): LeadObligation {
  return lead.obligation ?? NO_OBLIGATION;
}

/**
 * Unit 4.2 (the Overview's follow-up health, reporting.md 5 and 6): the
 * states a lead with nothing owed may be in without counting as "without a
 * next step". 3.27's rule is that every open lead has a dated next step; these
 * leads aren't open work: in Trash, Closed for now (resting), Won (the deal is
 * done) and Never called (the first call is its next step, with no date).
 * A contact stop has its own obligation kind, so it is never "none".
 */
export const NO_NEXT_STEP_EXCLUDED_STATES: readonly LeadState[] = ["in_trash", "closed_for_now", "never_called", "won"];

/**
 * Whether a lead is "without a next step": its obligation owes nothing and it
 * isn't in one of `NO_NEXT_STEP_EXCLUDED_STATES`. The server's SQL is
 * `noNextStepWhere` in src/server/obligation.ts.
 */
export function hasNoNextStep(obligation: Pick<LeadObligation, "kind" | "state">): boolean {
  return obligation.kind === "none" && !NO_NEXT_STEP_EXCLUDED_STATES.includes(obligation.state);
}

/** Kinds whose open work has a deadline (they are what Due today and Overdue list). */
export function isOpenObligation(obligation: Pick<LeadObligation, "dueAt">): boolean {
  return obligation.dueAt !== null;
}

/** Kinds that are an agreed time with the lead (a callback, a meeting): Today's agreed-time sections. */
export function isAgreedTime(kind: ObligationKind): boolean {
  return kind === "callback" || kind === "meeting";
}

/**
 * Warm leads, the Interested list's members: a warm status, or a warm open
 * obligation (R01: an email request survives a reset to New and stays on the
 * list). The server's SQL is `warmWhere` in src/server/obligation.ts.
 */
export const WARM_STATES: readonly LeadState[] = ["interested", "email_due", "callback", "meeting"];

export function isWarmLead(lead: { status: LeadStatus; obligation?: LeadObligation | null }, warmStatuses: readonly LeadStatus[]): boolean {
  return warmStatuses.includes(lead.status) || WARM_STATES.includes(obligationOf(lead).state);
}

/** The list filter's due choices (R02). "open" is the combined queue: due today or overdue, each lead once. */
export const DUE_FILTERS = ["overdue", "today", "open", "week", "none"] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

export const DUE_FILTER_LABELS: Record<DueFilter, string> = {
  overdue: "Overdue",
  today: "Due today",
  open: "Due today or overdue",
  week: "Due this week",
  none: "No due date",
};

/**
 * The Eastern sales day's bounds for `today` (YYYY-MM-DD, Eastern): its
 * start, its end (the next Eastern midnight) and the end of the week (seven
 * sales days). The device's calendar date never enters (R02-D).
 */
export function salesDayBounds(today: string): { start: Date; end: Date; weekEnd: Date } {
  return { start: easternInstant(today), end: easternInstant(addDays(today, 1)), weekEnd: easternInstant(addDays(today, 7)) };
}

/**
 * Whether an obligation due at `dueAt` matches a due filter (R02): Due today
 * is open work due during the Eastern sales day, late or not; Overdue is a
 * deadline strictly before now; the combined queue is either. Mirrors
 * `dueWhere` in src/server/obligation.ts.
 */
export function dueMatches(due: DueFilter, dueAt: string | null, today: string, now: Date): boolean {
  if (due === "none") return dueAt === null;
  if (dueAt === null) return false;
  const at = new Date(dueAt).getTime();
  const { start, end, weekEnd } = salesDayBounds(today);
  switch (due) {
    case "overdue":
      return at < now.getTime();
    case "today":
      return at >= start.getTime() && at < end.getTime();
    case "open":
      return at < end.getTime();
    case "week":
      return at >= start.getTime() && at < weekEnd.getTime();
  }
}

/**
 * A due time in Eastern, and how late it is: "2:31 PM ET" today, "Dec 30,
 * 2:31 PM ET" on another day; late: "58 minutes late", "2 hours late", "3
 * days late" (null when not late; a deadline at exactly now is not late,
 * R02-D).
 */
export function describeDueAt(dueAt: string, now: Date): { at: string; late: string | null } {
  const due = new Date(dueAt);
  const sameDay = easternDate(due) === easternDate(now);
  const at = `${sameDay ? "" : `${formatShortDate(easternDate(due))}, `}${formatEasternTime(due)} ET`;
  if (due.getTime() >= now.getTime()) return { at, late: null };
  const minutes = Math.floor((now.getTime() - due.getTime()) / 60_000);
  // Minutes up to two hours, so "96 minutes late" reads as the walkthrough expects (R01-A).
  if (minutes < 120) return { at, late: `${Math.max(1, minutes)} ${minutes <= 1 ? "minute" : "minutes"} late` };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { at, late: `${hours} ${hours === 1 ? "hour" : "hours"} late` };
  const days = Math.floor(hours / 24);
  return { at, late: `${days} ${days === 1 ? "day" : "days"} late` };
}

/** The words for the next step when nothing has a title (a first call, a stop, nothing owed). */
export function obligationTitle(obligation: Pick<LeadObligation, "kind" | "title" | "state">): string {
  if (obligation.title) return obligation.title;
  switch (obligation.kind) {
    case "first_call":
      return "First call";
    case "contact_stop":
      return "Contact stopped: nothing to do";
    default:
      return obligation.state === "review" ? "Needs review" : "Nothing scheduled";
  }
}

/** "Invite due" / "Email due" / "Agreed for" / "Due": the label before a due time, so an appointment never reads as a deadline (R02). */
export function dueLabel(kind: ObligationKind): string {
  switch (kind) {
    case "callback":
    case "meeting":
      return "Agreed for";
    case "invite":
      return "Invite due";
    case "email":
      return "Email due";
    default:
      return "Due";
  }
}
