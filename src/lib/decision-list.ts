import type { LeadZone } from "./lead-zone";
import type { LeadStatus } from "./status-values";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2): "Leads needing a
 * decision", the Overview's "Leads without a next step" turned into a list a
 * rep can work. The browser-safe half: the reasons, their words, the URL's
 * filters and the shapes the list and its actions pass around. The server
 * half (SQL, authorization, the decisions themselves) is
 * src/server/decision-list.ts.
 *
 * A lead needs a decision exactly when it is "without a next step"
 * (`hasNoNextStep`, src/lib/obligation.ts): it owes nothing and isn't in
 * Trash, Closed for now, Won or Never called. Its reason is read from the
 * shared obligation rule (src/server/obligation.ts): the Review reason for a
 * lead in Review, or Nurture / Interested for a lead in those states with
 * nothing scheduled. The reason is derived, never stored: it is not a lead
 * status, and nothing here changes one on its own.
 */

/** The reasons, in the order the list groups them (the sample's six first). */
export const DECISION_REASONS = [
  "attempted",
  "stale_step",
  "no_owner",
  "review_item",
  "stale_agreement",
  "nurture",
  "no_open_step",
  "no_phone",
  "interested",
  "unknown",
] as const;
export type DecisionReason = (typeof DECISION_REASONS)[number];

export function isDecisionReason(value: unknown): value is DecisionReason {
  return typeof value === "string" && (DECISION_REASONS as readonly string[]).includes(value);
}

/** The reason's short name (filters, counted groups). */
export const DECISION_REASON_LABELS: Record<DecisionReason, string> = {
  attempted: "Previously called · Nothing scheduled",
  stale_step: "Overdue step with no open task",
  no_owner: "No rep owns the lead",
  review_item: "An open Review item",
  stale_agreement: "Old agreed time with no open task",
  nurture: "Not interested or Nurture · Nothing scheduled",
  no_open_step: "Status expects follow-up · No open step",
  no_phone: "No usable phone number",
  interested: "Interested · Nothing scheduled",
  unknown: "Nothing scheduled",
};

/** The reason in full, as the row shows it. */
export const DECISION_REASON_DETAILS: Record<DecisionReason, string> = {
  attempted: "Called before, but nothing is scheduled, and the status is New. Check the last attempt and its outcome, then choose the next action.",
  stale_step: "A step was due and has passed, and no task is open for it. Recover the original step or resolve the discrepancy.",
  no_owner: "No rep owns this lead, so it is nobody's work. An admin (or a rep allowed to assign) gives it an owner.",
  review_item: "A Review item is open on this lead. Sort out that item, then come back to the lead.",
  stale_agreement: "An agreed time has passed and no task is open. Check what happened before rescheduling; a meeting isn't assumed to have happened.",
  nurture: "The lead said Not interested or Nurture, and no check-in is scheduled. The nurture decision and policy are shown below.",
  no_open_step: "Its status expects a follow-up, but no step is open.",
  no_phone: "The lead has no usable phone number, so it can't be called.",
  interested: "The lead is Interested, but nothing is scheduled.",
  unknown: "Nothing is scheduled, and the record doesn't say why.",
};

/**
 * What the nurture rules do (src/lib/follow-up.ts): shown with a Nurture row
 * so the rep sees the policy before choosing (section 2, point 5: preserve
 * existing nurture and stop rules).
 */
export const NURTURE_POLICY =
  "Policy: Not interested starts a check-in after 90 days, then every 90 days; Nurture (bad timing) checks in after 30 and 60 days, then every 90 days. A stopped or finished nurture stays stopped until someone decides otherwise.";

/** Who the list is for: the signed-in person's leads, everyone's, nobody's, or one rep's (admins). */
export type DecisionOwner = "me" | "all" | "unassigned" | string;

export const DECISION_SORTS = ["last_contact", "organization", "assigned"] as const;
export type DecisionSort = (typeof DECISION_SORTS)[number];

export const DECISION_PAGE_SIZE = 50;

/** The list's filters, as they live in the URL (`/organizations/decisions?owner=&reason=&q=&sort=&dir=&page=`). */
export interface DecisionQuery {
  owner: DecisionOwner | null;
  reason: DecisionReason | null;
  q: string;
  sort: DecisionSort;
  dir: "asc" | "desc";
  page: number;
}

export const EMPTY_DECISION_QUERY: DecisionQuery = { owner: null, reason: null, q: "", sort: "last_contact", dir: "asc", page: 1 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

export function parseDecisionQuery(source: ParamSource): DecisionQuery {
  const ownerRaw = first(source, "owner");
  const owner = ownerRaw === "me" || ownerRaw === "all" || ownerRaw === "unassigned" || (ownerRaw && UUID.test(ownerRaw)) ? ownerRaw.toLowerCase() : null;
  const reasonRaw = first(source, "reason");
  const sortRaw = first(source, "sort");
  const pageNumber = Number.parseInt(first(source, "page") ?? "1", 10);
  return {
    owner,
    reason: isDecisionReason(reasonRaw) ? reasonRaw : null,
    q: (first(source, "q") ?? "").trim().slice(0, 100),
    sort: (DECISION_SORTS as readonly string[]).includes(sortRaw ?? "") ? (sortRaw as DecisionSort) : EMPTY_DECISION_QUERY.sort,
    dir: first(source, "dir") === "desc" ? "desc" : "asc",
    page: Number.isFinite(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, 10_000) : 1,
  };
}

export function decisionQueryToParams(query: Partial<DecisionQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.owner) params.set("owner", query.owner);
  if (query.reason) params.set("reason", query.reason);
  if (query.q) params.set("q", query.q);
  if (query.sort && query.sort !== EMPTY_DECISION_QUERY.sort) params.set("sort", query.sort);
  if (query.dir && query.dir !== EMPTY_DECISION_QUERY.dir) params.set("dir", query.dir);
  if (query.page && query.page > 1) params.set("page", String(query.page));
  return params;
}

export const DECISIONS_PATH = "/organizations/decisions";

export function decisionsHref(query: Partial<DecisionQuery> = {}): string {
  const search = decisionQueryToParams(query).toString();
  return search ? `${DECISIONS_PATH}?${search}` : DECISIONS_PATH;
}

/** Whether a `from` value is a link back into the list (Review's "Back to leads needing a decision"). */
export function isDecisionReturnPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 600 && (value === DECISIONS_PATH || value.startsWith(`${DECISIONS_PATH}?`));
}

// --- Rows -------------------------------------------------------------------------

/** Where the last attempt is recorded. */
export type AttemptSource = "justcall_call" | "sales_dialer_call" | "crm_call" | "logged_outcome" | "justcall_outcome" | "status_change" | "follow_up_track";

export const ATTEMPT_SOURCE_LABELS: Record<AttemptSource, string> = {
  justcall_call: "JustCall call",
  sales_dialer_call: "Sales Dialer call",
  crm_call: "Call started from the CRM",
  logged_outcome: "Outcome logged in the CRM",
  justcall_outcome: "Disposition from JustCall",
  status_change: "Status change on the timeline",
  follow_up_track: "Follow-up track",
};

export const OUTCOME_UNKNOWN = "Outcome unknown";

/** One thing the lead was promised, or may not have done to it, shown beside the reason. */
export interface DecisionNotice {
  kind: "promise" | "restriction";
  text: string;
}

export interface DecisionRow {
  leadId: string;
  organizationName: string;
  personName: string | null;
  phone: string | null;
  status: LeadStatus;
  reason: DecisionReason;
  ownerId: string | null;
  ownerName: string | null;
  /** The last recorded attempt (ISO), or null when none is recorded. */
  lastContactAt: string | null;
  /** Its outcome in words, or `OUTCOME_UNKNOWN` when the evidence is missing. */
  lastOutcome: string;
  /** Where the last attempt is recorded (null: no attempt recorded). */
  lastSource: AttemptSource | null;
  /** More records of the same attempt (a JustCall call and its timeline row), counted once. */
  sameAttemptRecords: number;
  /** Attempts on record, each interaction counted once. */
  attempts: number;
  /** When the current owner was given the lead (ISO), from the timeline; null when not recorded. */
  assignedAt: string | null;
  notices: DecisionNotice[];
  /** The lead's own zone (from its address or area code), when known: the form shows the lead's time. */
  zone: LeadZone | null;
  /** The open Review item, for "Open review item". */
  reviewItem: { id: string; reason: string; label: string } | null;
  /** A stored step that can be restored as it was (only for "Overdue step with no open task"). */
  recoverable: { title: string; dueDate: string } | null;
  /** Whether scheduling by email is allowed (a working email, not do not email, Email allowed not No). */
  emailAllowed: boolean;
  /** Whether it can be called (a usable phone). */
  callable: boolean;
}

export interface DecisionCounts {
  total: number;
  byReason: Record<DecisionReason, number>;
}

export interface DecisionOwnerTotals {
  ownerId: string | null;
  ownerName: string;
  total: number;
  byReason: Record<DecisionReason, number>;
}

export interface DecisionListPage {
  rows: DecisionRow[];
  total: number;
  page: number;
  pageSize: number;
  /** The first lead of the next page (so "Save and next" on a page's last row moves on in the same order). */
  nextPageFirstId: string | null;
  /** Counts by reason for the same owner scope and search, whatever the reason filter. */
  counts: DecisionCounts;
  /** Admins: totals by owner and reason (the read-only preview); null for a rep. */
  owners: DecisionOwnerTotals[] | null;
  /** The owner scope actually applied ("me" for a rep, whatever was asked). */
  owner: DecisionOwner;
  ownerLabel: string;
  canChooseOwner: boolean;
  canAssign: boolean;
  /** The server's now (ISO), for "in the past" checks and the preview. */
  now: string;
  team: { id: string; name: string }[];
}

export function emptyReasonCounts(): Record<DecisionReason, number> {
  return Object.fromEntries(DECISION_REASONS.map((r) => [r, 0])) as Record<DecisionReason, number>;
}

// --- Decisions --------------------------------------------------------------------

export const SCHEDULE_CHANNELS = ["call", "email"] as const;
export type ScheduleChannel = (typeof SCHEDULE_CHANNELS)[number];

export const SCHEDULE_CHANNEL_LABELS: Record<ScheduleChannel, string> = {
  call: "Call",
  email: "Email",
};

/** The closing choices ("Close with reason"): the existing outcome rules decide what follows. */
export const CLOSE_STATUSES = ["not_interested", "closed_for_now"] as const satisfies readonly LeadStatus[];
export type CloseStatus = (typeof CLOSE_STATUSES)[number];

export const CLOSE_STATUS_HINTS: Record<CloseStatus, string> = {
  not_interested: "Not interested: the outcome rules start a nurture check-in after 90 days.",
  closed_for_now: "Closed for now: nothing more is scheduled; the lead rests and leaves the work lists.",
};

export const CLOSE_REASON_MIN = 3;
export const CLOSE_REASON_MAX = 500;
export const DECISION_NOTE_MAX = 500;

export interface ScheduleDecisionInput {
  channel: ScheduleChannel;
  /** US Eastern wall-clock "YYYY-MM-DDTHH:mm". */
  due: string;
  note?: string;
  /** The reason the rep saw, so a lead whose reason changed meanwhile is explained, not overwritten. */
  expectedReason?: DecisionReason | null;
  /** One id per draft: a retry or a double click with the same id is saved once. */
  requestKey: string;
}

export interface CloseDecisionInput {
  status: CloseStatus;
  reason: string;
  expectedReason?: DecisionReason | null;
  requestKey: string;
}

export interface RecoverStepInput {
  requestKey: string;
}

export interface DecisionResult {
  leadId: string;
  /** What was decided, in words (the toast and the timeline). */
  summary: string;
  taskId: string | null;
  /** True when the same request had already been saved (nothing was written again). */
  replayed: boolean;
}

/**
 * The lead to move to after a row is resolved (Save and next): the next row
 * in the list's original order that is still there, else the next page's
 * first, else the nearest earlier one still there; null when none is left.
 */
export function nextAfter(order: readonly string[], resolved: string, gone: ReadonlySet<string>, nextPageFirstId: string | null = null): string | null {
  const at = order.indexOf(resolved);
  if (at < 0) return null;
  const after = order.slice(at + 1).find((id) => !gone.has(id) && id !== resolved);
  if (after) return after;
  if (nextPageFirstId && !gone.has(nextPageFirstId)) return nextPageFirstId;
  const before = order
    .slice(0, at)
    .reverse()
    .find((id) => !gone.has(id));
  return before ?? null;
}
