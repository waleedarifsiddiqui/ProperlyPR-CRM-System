import { LEAD_STATUSES, type LeadStatus } from "./status-values";

/**
 * How each call-outcome status is shown (docs/decisions.md, "Statuses").
 * Pure data, safe to import from client components.
 *
 * `group` drives colour and the pipeline's grouping:
 * - attempt:  still trying to reach someone (warm ochre family)
 * - engaged:  a conversation is going somewhere (green/teal family)
 * - closed:   no further calls (grey; Do not call is hatched)
 * - won:      the deal is won (unit 4.1b; its own clear green). No further
 *             sales calls either, like the closed group, but not grey: it is
 *             the one good ending, and forecasts count it (src/lib/deal.ts).
 */
export type StatusGroup = "attempt" | "engaged" | "closed" | "won";

export interface StatusMeta {
  id: LeadStatus;
  label: string;
  group: StatusGroup;
  /** CSS custom property holding the status colour (src/app/globals.css). */
  colorVar: `--status-${string}`;
}

export const STATUS_META: Record<LeadStatus, StatusMeta> = {
  new: { id: "new", label: "New", group: "attempt", colorVar: "--status-new" },
  no_answer: { id: "no_answer", label: "No answer", group: "attempt", colorVar: "--status-no-answer" },
  not_connected: {
    id: "not_connected",
    label: "Not connected",
    group: "attempt",
    colorVar: "--status-not-connected",
  },
  voicemail: { id: "voicemail", label: "Voicemail", group: "attempt", colorVar: "--status-voicemail" },
  interested: {
    id: "interested",
    label: "Interested",
    group: "engaged",
    colorVar: "--status-interested",
  },
  requested_more_info: {
    id: "requested_more_info",
    label: "Requested more info",
    group: "engaged",
    colorVar: "--status-more-info",
  },
  email_requested: {
    id: "email_requested",
    label: "Email requested",
    group: "engaged",
    colorVar: "--status-email",
  },
  meeting_booked: {
    id: "meeting_booked",
    label: "Meeting booked",
    group: "engaged",
    colorVar: "--status-meeting",
  },
  not_interested: {
    id: "not_interested",
    label: "Not interested",
    group: "closed",
    colorVar: "--status-not-interested",
  },
  do_not_call: { id: "do_not_call", label: "Do not call", group: "closed", colorVar: "--status-dnc" },
  // Unit 3.7a-1 (done rule follow-up.md 8): the follow-up system's four statuses.
  callback_requested: {
    id: "callback_requested",
    label: "Callback requested",
    group: "engaged",
    colorVar: "--status-callback",
  },
  missed_meeting: { id: "missed_meeting", label: "Missed meeting", group: "engaged", colorVar: "--status-missed-meeting" },
  nurture: { id: "nurture", label: "Nurture", group: "engaged", colorVar: "--status-nurture" },
  closed_for_now: { id: "closed_for_now", label: "Closed for now", group: "closed", colorVar: "--status-closed-for-now" },
  // Unit 4.1b (done rules reporting.md 2 and 3): the deal is won; the deal value is the amount won.
  won: { id: "won", label: "Won", group: "won", colorVar: "--status-won" },
};

/**
 * Statuses nobody can choose any more (unit 3.18 with Run 4's R08, done rule
 * requested-more-info.md): Requested more info. Migration 0040 moved every
 * lead on it to Email requested; the enum value stays in the database for
 * the timeline rows that name it (rule 3), so `STATUS_META` keeps its label.
 * It is on no list, filter, board column or choice, and the server refuses it.
 */
export const RETIRED_STATUSES: ReadonlySet<LeadStatus> = new Set(["requested_more_info"]);

/** Whether a person may choose this status (anything but a retired one). */
export function isChoosableStatus(value: unknown): value is LeadStatus {
  return isLeadStatus(value) && !RETIRED_STATUSES.has(value);
}

/**
 * Run 4, R08 (done rule second-walkthrough-runs.md): the one row of outcome
 * buttons on a lead, in this order. One click logs the outcome through the
 * same server path as every status change (follow-up.md 1a).
 */
export const OUTCOME_BUTTONS: readonly LeadStatus[] = [
  "no_answer",
  "voicemail",
  "email_requested",
  "callback_requested",
  "meeting_booked",
  "not_interested",
  "do_not_call",
];

/**
 * R05-E and sales-small-fixes.md 2: Email requested logged on a lead with no
 * working email and no address given. The outcome buttons ask before saving;
 * the server refuses it with the same words, so no promise starts blocked.
 */
export const EMAIL_REQUESTED_NEEDS_ADDRESS = "Enter the email address they want it sent to: the lead has no working email.";

/** Pipeline order: the order a lead usually travels, left to right. No retired status. */
export const PIPELINE_ORDER: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "not_connected",
  "interested",
  "email_requested",
  "callback_requested",
  "meeting_booked",
  "missed_meeting",
  // Unit 4.1b: the good ending, after the meeting and before the statuses that park a lead.
  "won",
  "nurture",
  "not_interested",
  "closed_for_now",
  "do_not_call",
];

/** Every status that may be chosen (the retired one left out). */
export const ALL_STATUSES: readonly LeadStatus[] = LEAD_STATUSES.filter((s) => !RETIRED_STATUSES.has(s));

/** R08: the statuses under "More", beside the outcome buttons, in pipeline order. */
export const MORE_STATUSES: readonly LeadStatus[] = PIPELINE_ORDER.filter((s) => !OUTCOME_BUTTONS.includes(s));

/**
 * Statuses that need no more follow-up calls. Closed for now (unit 3.7a-1,
 * done rule follow-up.md 3) is one: the lead is hidden from Today and its
 * tasks from Today and the bell until a new call or outcome reopens it.
 * Unit 4.1b: Won is one too (the deal is done). This set is not "counts 0 in
 * forecasts": Won counts at 100% there (`NOT_COUNTED_STATUSES` in
 * src/lib/deal.ts leaves it out).
 */
export const CLOSED_STATUSES: ReadonlySet<LeadStatus> = new Set(["not_interested", "do_not_call", "closed_for_now", "won"]);

/**
 * Statuses whose leads are out of the work queues: Today (every section), the
 * bell, the due filters on the lists, Emails due and the step notices, even
 * when a task is still open on the lead. Closed for now (unit 3.7a-1, done
 * rule follow-up.md 3) until a new call or outcome reopens it; Won (unit
 * 4.1b) because a won deal needs no next step. The state filters and search
 * still find them.
 */
export const RESTING_STATUSES: readonly LeadStatus[] = ["closed_for_now", "won"];

/**
 * The Interested leads section shows these: every warm outcome, the whole
 * "engaged" group (user decision 2026-12-19, unit 1.7; it showed only
 * Interested and Meeting booked before). In pipeline order. Unit 3.7a-1:
 * Nurture is coloured with the engaged family (they talked to us) but is
 * not on this list: it is "not ready yet", worked by its own 30/60/90-day
 * steps. Unit 4.1b: Won is not on it either: a won deal isn't "interested"
 * any more.
 */
export const INTERESTED_STATUSES: readonly LeadStatus[] = [
  "interested",
  // Unit 3.18 / R08: Requested more info is retired (its leads are Email requested since migration 0040).
  "email_requested",
  // Unit 3.7a-1: JustCall's "Callback Requested" used to land on Requested more info; it
  // keeps its place on the list under its own status. A missed meeting was Meeting booked a moment ago.
  "callback_requested",
  "meeting_booked",
  "missed_meeting",
];

export function statusLabel(status: LeadStatus): string {
  return STATUS_META[status].label;
}

export function isLeadStatus(value: unknown): value is LeadStatus {
  return typeof value === "string" && (LEAD_STATUSES as readonly string[]).includes(value);
}

/**
 * Reads a status from its label or id, case-insensitively ("Meeting booked",
 * "meeting_booked"). "No call-back" means Do not call. Unit 3.18: "Requested
 * more info" (retired) reads as Email requested. Returns null otherwise.
 */
export function parseStatus(value: string | null | undefined): LeadStatus | null {
  if (!value) return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "no_call_back" || key === "no_callback") return "do_not_call";
  if (key === "requested_more_info") return "email_requested";
  if (isLeadStatus(key)) return key;
  for (const meta of Object.values(STATUS_META)) {
    if (meta.label.toLowerCase() === value.trim().toLowerCase()) return meta.id;
  }
  return null;
}

export type { LeadStatus };
