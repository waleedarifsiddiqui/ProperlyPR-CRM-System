import { parseDateParam } from "./calls";
import { isUuid } from "./lead-query";
import { isLeadStatus, statusLabel } from "./statuses";
import { formatEasternCsv, formatEasternMoment } from "./time";

/**
 * The audit log (unit 6.3; done rule docs/done/platform.md 7): the actions it
 * records, the plain-English label of each, the page's filters as they live
 * in the URL, and the shapes the server sends to the browser. Pure and safe
 * in the browser; writing is `audit()` in src/server/audit.ts and reading is
 * `listAudit` there.
 *
 * The log is the global view. It never copies the lead timeline's sentences
 * ("Sehar moved it from New to Interested"); its labels are its own
 * ("Changed status: New → Interested").
 */

export const AUDIT_PAGE_SIZE = 50;

/** Where a row came from. */
export const AUDIT_SOURCES = ["app", "api", "job", "webhook", "sign_in"] as const;
export type AuditSource = (typeof AUDIT_SOURCES)[number];

/** The kinds of record a row can be about. */
export const AUDIT_TARGET_TYPES = {
  lead: "Lead",
  organization: "Organization",
  task: "Task",
  comment: "Comment",
  file: "File",
  meeting: "Meeting",
  call: "Call",
  review_item: "Review item",
  user: "User",
  settings: "Settings",
  n8n_key: "N8N key",
  import: "CSV import",
  export: "Download",
  bulk: "Bulk action",
  dialer_campaign: "Sales Dialer campaign",
  instantly_campaign: "Instantly campaign",
  session: "Sign-in",
  received_email: "Received email",
  outreach: "Dock (no lead)",
  tag: "Tag",
  contest: "Contest",
  // Batch 6 merge: units 6.2 (API keys, webhooks) and 6.1 (workflow rules).
  api_key: "API key",
  webhook: "Webhook",
  workflow_rule: "Workflow rule",
  // Batch 7 merge: unit 3.11 (call scripts).
  call_script: "Call script",
} as const;
export type AuditTargetType = keyof typeof AUDIT_TARGET_TYPES;

export function isAuditTargetType(value: unknown): value is AuditTargetType {
  return typeof value === "string" && Object.hasOwn(AUDIT_TARGET_TYPES, value);
}

/** The action groups of the Action filter, in the order shown. */
export const AUDIT_GROUPS = {
  leads: "Leads",
  organizations: "Organizations",
  tasks: "Tasks, comments and files",
  meetings: "Meetings and calls",
  review: "Review",
  users: "Users and sign-ins",
  settings: "Settings and keys",
  data: "Imports, downloads and bulk actions",
  system: "Integrations and automatic changes",
} as const;
export type AuditGroup = keyof typeof AUDIT_GROUPS;

interface ActionMeta {
  group: AuditGroup;
  /** The label when the row has nothing more specific to say. */
  label: string;
}

/**
 * Every action the CRM writes. A row with an action missing here (written by
 * a later unit before this list caught up) shows its raw name.
 */
export const AUDIT_ACTIONS = {
  // Leads (applyLeadChangeInTx and the few writers beside it).
  "lead.created": { group: "leads", label: "Added a lead" },
  "lead.status_changed": { group: "leads", label: "Changed status" },
  "lead.outcome_logged": { group: "leads", label: "Logged an outcome again" },
  "lead.rep_changed": { group: "leads", label: "Changed the rep" },
  "lead.note_added": { group: "leads", label: "Added a note" },
  "lead.edited": { group: "leads", label: "Edited the lead" },
  "lead.do_not_call_marked": { group: "leads", label: "Marked do not call" },
  "lead.do_not_call_cleared": { group: "leads", label: "Cleared do not call" },
  "lead.do_not_email_marked": { group: "leads", label: "Marked do not email" },
  "lead.do_not_email_cleared": { group: "leads", label: "Cleared do not email" },
  "lead.trashed": { group: "leads", label: "Moved to Trash" },
  "lead.restored": { group: "leads", label: "Restored from Trash" },
  "lead.paused": { group: "leads", label: "Paused outreach (phone of a do-not-call lead)" },
  "lead.exported_to_justcall": { group: "leads", label: "Sent to JustCall" },
  "lead.call_started": { group: "leads", label: "Started a call" },
  "lead.added_to_instantly_campaign": { group: "leads", label: "Added to an Instantly campaign" },
  "lead.added_to_dialer_campaign": { group: "leads", label: "Added to a Sales Dialer campaign" },
  "lead.removed_from_dialer_campaign": { group: "leads", label: "Removed from a Sales Dialer campaign" },
  "lead.removed_from_outreach": { group: "leads", label: "Removed from outreach" },
  "lead.email_sent": { group: "leads", label: "Sent an email" },
  "lead.reply_sent": { group: "leads", label: "Sent an Instantly reply" },
  "lead.email_received": { group: "leads", label: "Received an email" },
  "lead.email_event": { group: "leads", label: "Recorded an email event" },
  "lead.meeting_changed": { group: "leads", label: "Changed a meeting" },
  "lead.follow_up": { group: "leads", label: "Follow-up track changed" },
  "lead.follow_up_paused": { group: "leads", label: "Follow-up paused (the lead replied)" },
  "lead.follow_up_resumed": { group: "leads", label: "Follow-up resumed" },
  "lead.changed": { group: "leads", label: "Changed the lead" },
  "lead.deal_changed": { group: "leads", label: "Changed the deal" },
  "lead.tag_added": { group: "leads", label: "Added a tag" },
  "lead.tag_removed": { group: "leads", label: "Removed a tag" },
  // Batch 8 merge: unit 3.10's contacts (the Contacts list and the "Who decides?" step).
  "lead.contact_added": { group: "leads", label: "Added a contact" },
  "lead.contact_edited": { group: "leads", label: "Edited a contact" },
  "lead.contact_removed": { group: "leads", label: "Removed a contact" },
  "lead.contact_made_primary": { group: "leads", label: "Made a contact the primary" },
  // Unit 6.1: a workflow rule's bell notification (its tasks and tags use the task and tag actions).
  "lead.workflow_notification": { group: "system", label: "Workflow rule sent a notification" },
  "dock.call_started": { group: "leads", label: "Called a number no lead has (dock)" },
  "dock.email_sent": { group: "leads", label: "Emailed an address no lead has (dock)" },
  // Organizations.
  "organization.created": { group: "organizations", label: "Added an organization" },
  "organization.edited": { group: "organizations", label: "Edited the organization" },
  "organization.trashed": { group: "organizations", label: "Moved the organization to Trash" },
  "organization.restored": { group: "organizations", label: "Restored the organization from Trash" },
  "organization.merged": { group: "organizations", label: "Merged organizations" },
  // Tasks, comments, files.
  "task.created": { group: "tasks", label: "Added a task" },
  "task.edited": { group: "tasks", label: "Edited a task" },
  "task.rescheduled": { group: "tasks", label: "Rescheduled a task" },
  "task.completed": { group: "tasks", label: "Completed a task" },
  "task.reopened": { group: "tasks", label: "Reopened a task" },
  "task.deleted": { group: "tasks", label: "Deleted a task" },
  "task.cancelled": { group: "tasks", label: "Cancelled open tasks" },
  "comment.added": { group: "tasks", label: "Added a comment" },
  "comment.edited": { group: "tasks", label: "Edited a comment" },
  "comment.removed": { group: "tasks", label: "Removed a comment" },
  "file.uploaded": { group: "tasks", label: "Uploaded a file" },
  "file.removed": { group: "tasks", label: "Removed a file" },
  "file.purged": { group: "tasks", label: "Deleted a removed file for good" },
  // Meetings and calls.
  "meeting.booked": { group: "meetings", label: "Booked a meeting" },
  "meeting.rescheduled": { group: "meetings", label: "Rescheduled a meeting" },
  "meeting.cancelled": { group: "meetings", label: "Cancelled a meeting" },
  "meeting.cancellation_answered": { group: "meetings", label: "Answered a cancelled meeting" },
  "meeting.outcome_logged": { group: "meetings", label: "Logged how a meeting went" },
  "meeting.moved_in_calendar": { group: "meetings", label: "Meeting moved in Google Calendar" },
  "meeting.cancelled_in_calendar": { group: "meetings", label: "Meeting cancelled in Google Calendar" },
  // Unit 8.4: a calendar invite whose result Google didn't confirm, and the check that settled it (src/server/meeting-state.ts).
  "meeting.calendar_uncertain": { group: "meetings", label: "Calendar invite: result unknown" },
  "meeting.calendar_reconciled": { group: "meetings", label: "Calendar invite: checked with Google Calendar" },
  "call.logged": { group: "meetings", label: "Logged a call" },
  "call.attached": { group: "meetings", label: "Attached a call to an organization" },
  "call.inbound_lead_picked": { group: "meetings", label: "Picked the lead for an incoming call" },
  "call.wrong_number": { group: "meetings", label: "Marked a call wrong number" },
  // Unit 3.11 (logged since the batch 7 merge): the questions ticked on a call's script sheet, one row per save.
  "call.script_ticks_saved": { group: "meetings", label: "Ticked the call script's questions" },
  // Review.
  "review_item.resolved": { group: "review", label: "Resolved a Review item" },
  "review_item.duplicate_dismissed": { group: "review", label: "Dismissed a possible duplicate" },
  "received_email.attached": { group: "review", label: "Attached an email to a lead" },
  "received_email.stored": { group: "system", label: "Email on Review (matched no single lead)" },
  // Users and sign-ins.
  sign_in: { group: "users", label: "Signed in" },
  sign_in_refused: { group: "users", label: "Sign-in refused" },
  "user.signed_up": { group: "users", label: "Signed up (waiting for approval)" },
  "user.added": { group: "users", label: "Added a user" },
  "user.approved": { group: "users", label: "Approved a user" },
  "user.rejected": { group: "users", label: "Rejected a sign-up" },
  "user.role_changed": { group: "users", label: "Changed a role" },
  "user.permission_changed": { group: "users", label: "Changed a permission" },
  "user.disabled": { group: "users", label: "Disabled a user" },
  "user.enabled": { group: "users", label: "Re-enabled a user" },
  "user.removed": { group: "users", label: "Removed a user" },
  "user.email_added": { group: "users", label: "Added a sign-in email" },
  "user.email_removed": { group: "users", label: "Removed a sign-in email" },
  "user.merged": { group: "users", label: "Merged accounts" },
  "user.details_changed": { group: "users", label: "Changed their details" },
  // Settings and keys.
  "settings.signature_changed": { group: "settings", label: "Changed the email signature" },
  "settings.company_phone_changed": { group: "settings", label: "Changed the company phone" },
  "settings.follow_up_times_changed": { group: "settings", label: "Changed the follow-up times" },
  "settings.template_changed": { group: "settings", label: "Changed an email template" },
  "settings.digest_time_changed": { group: "settings", label: "Changed the overdue digest time" },
  "settings.rotation_changed": { group: "settings", label: "Changed the lead assignment rotation" },
  "settings.campaign_reps_changed": { group: "settings", label: "Changed an Instantly campaign's reps" },
  "settings.instantly_connected": { group: "settings", label: "Connected Instantly's webhooks" },
  "settings.instantly_webhook_removed": { group: "settings", label: "Removed an Instantly webhook" },
  "settings.mailbox_connected": { group: "settings", label: "Connected the shared mailbox" },
  "settings.mailbox_disconnected": { group: "settings", label: "Disconnected the shared mailbox" },
  "settings.calendar_connected": { group: "settings", label: "Connected the company calendar" },
  "settings.calendar_disconnected": { group: "settings", label: "Disconnected the company calendar" },
  "settings.board_pins_changed": { group: "settings", label: "Changed their board columns" },
  // Batch 8 merge: unit 6.5's connections (a person's own Google Sheets; the live reporting Sheet on social@).
  "settings.sheets_connected": { group: "settings", label: "Connected Google Sheets" },
  "settings.sheets_disconnected": { group: "settings", label: "Disconnected Google Sheets" },
  "settings.live_sheet_connected": { group: "settings", label: "Connected the live reporting Sheet" },
  "settings.live_sheet_disconnected": { group: "settings", label: "Disconnected the live reporting Sheet" },
  // Unit 3.35: the person's own first-run tours (the Tours switch, "Turn off tours", "Restart tours").
  "settings.tours_changed": { group: "settings", label: "Turned their tours on or off" },
  "settings.tours_restarted": { group: "settings", label: "Restarted their tours" },
  "settings.removal_retried": { group: "settings", label: "Retried a removal from outreach" },
  "settings.job_run": { group: "settings", label: "Ran a scheduled job" },
  "settings.goal_changed": { group: "settings", label: "Changed a goal" },
  "settings.leaderboard_metric_changed": { group: "settings", label: "Changed the leaderboard's default metric" },
  "settings.celebrations_changed": { group: "settings", label: "Turned celebrations on or off" },
  "settings.ramp_set": { group: "settings", label: "Set a ramp goal" },
  "settings.ramp_ended": { group: "settings", label: "Ended a ramp goal" },
  "contest.created": { group: "settings", label: "Created a contest" },
  "contest.edited": { group: "settings", label: "Edited a contest" },
  "contest.cancelled": { group: "settings", label: "Cancelled a contest" },
  "contest.ended": { group: "system", label: "Contest ended (final standings kept)" },
  "settings.probabilities_changed": { group: "settings", label: "Changed the probability by status" },
  "settings.tag_created": { group: "settings", label: "Created a tag" },
  "settings.tag_changed": { group: "settings", label: "Changed a tag" },
  "settings.tag_deleted": { group: "settings", label: "Deleted a tag" },
  "n8n_key.created": { group: "settings", label: "Created an N8N key" },
  "n8n_key.revoked": { group: "settings", label: "Revoked an N8N key" },
  // Unit 6.2 (logged since the batch 6 merge): API keys and webhooks.
  "api_key.created": { group: "settings", label: "Created an API key" },
  "api_key.revoked": { group: "settings", label: "Revoked an API key" },
  "webhook.created": { group: "settings", label: "Added a webhook" },
  "webhook.edited": { group: "settings", label: "Edited a webhook" },
  "webhook.paused": { group: "settings", label: "Paused a webhook" },
  "webhook.resumed": { group: "settings", label: "Resumed a webhook" },
  "webhook.deleted": { group: "settings", label: "Deleted a webhook" },
  "webhook.test_sent": { group: "settings", label: "Sent a webhook test" },
  "webhook.delivery_retried": { group: "settings", label: "Retried a webhook delivery" },
  // Unit 6.1 (logged since the batch 6 merge): workflow rules.
  "workflow_rule.created": { group: "settings", label: "Created a workflow rule" },
  "workflow_rule.edited": { group: "settings", label: "Edited a workflow rule" },
  "workflow_rule.paused": { group: "settings", label: "Paused a workflow rule" },
  "workflow_rule.resumed": { group: "settings", label: "Turned a workflow rule back on" },
  "workflow_rule.deleted": { group: "settings", label: "Deleted a workflow rule" },
  "workflow_rule.moved": { group: "settings", label: "Moved a workflow rule in the order" },
  // Unit 3.11 (logged since the batch 7 merge): call scripts on Settings.
  "call_script.created": { group: "settings", label: "Created a call script" },
  "call_script.edited": { group: "settings", label: "Edited a call script" },
  "call_script.deleted": { group: "settings", label: "Deleted a call script" },
  "call_script.moved": { group: "settings", label: "Moved a call script in the order" },
  // Imports, downloads and bulk actions.
  "import.csv": { group: "data", label: "Imported a CSV file" },
  "import.n8n": { group: "data", label: "N8N push added or filled organizations" },
  "import.dialer_campaign": { group: "data", label: "Imported Sales Dialer campaign contacts" },
  "export.leads_csv": { group: "data", label: "Downloaded organizations (CSV)" },
  "export.calls_csv": { group: "data", label: "Downloaded calls (CSV)" },
  "export.full_requested": { group: "data", label: "Asked for a full export (zip)" },
  "export.full_made": { group: "data", label: "Full export made (zip)" },
  "export.full_downloaded": { group: "data", label: "Downloaded the full export (zip)" },
  "export.full_purged": { group: "system", label: "Full export's zip deleted after 7 days" },
  "export.analytics_csv": { group: "data", label: "Downloaded Sales Analytics (CSV)" },
  "export.forecast_csv": { group: "data", label: "Downloaded the forecast (CSV)" },
  "export.audit_csv": { group: "data", label: "Downloaded the audit log (CSV)" },
  // Batch 8 merge: unit 6.5's Google Sheets (Send to Google Sheet, and the full export to a Sheet).
  "export.sheet_sent": { group: "data", label: "Sent a list to a Google Sheet" },
  "export.full_sheet_requested": { group: "data", label: "Asked for a full export (Google Sheet)" },
  "export.full_sheet_made": { group: "data", label: "Full export made (Google Sheet)" },
  "dialer_campaign.created": { group: "data", label: "Created a Sales Dialer campaign" },
  bulk: { group: "data", label: "Bulk action" },
} as const satisfies Record<string, ActionMeta>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === "string" && Object.hasOwn(AUDIT_ACTIONS, value);
}

export function actionLabel(action: string): string {
  return isAuditAction(action) ? AUDIT_ACTIONS[action].label : action;
}

export function actionGroup(action: string): AuditGroup | null {
  return isAuditAction(action) ? AUDIT_ACTIONS[action].group : null;
}

/** The actions of a group, for the Action filter. */
export function actionsInGroup(group: AuditGroup): AuditAction[] {
  return (Object.keys(AUDIT_ACTIONS) as AuditAction[]).filter((a) => AUDIT_ACTIONS[a].group === group);
}

/** The system sources offered in the Person filter (actor labels start with `system:<source>`). */
export const AUDIT_SYSTEM_SOURCES = {
  justcall: "JustCall",
  instantly: "Instantly",
  n8n: "N8N",
  mailbox: "Shared mailbox",
  calendar: "Google Calendar",
  rules: "Lead assignment rules",
  crm: "CRM (automatic)",
  follow_up: "Follow-up tracks",
  workflow_rule: "Workflow rules",
  import: "CSV import",
  jobs: "Scheduled jobs",
  sign_in: "Sign-in page",
} as const;
export type AuditSystemSource = keyof typeof AUDIT_SYSTEM_SOURCES;

// --- Labels ---------------------------------------------------------------------

/** The bulk bar's actions (`POST /api/leads/bulk`), as the `bulk` row names them. */
const BULK_OPERATION_LABELS: Record<string, string> = {
  status: "change status",
  assign: "assign rep",
  trash: "move to Trash",
  restore: "restore from Trash",
  justcall: "send to JustCall",
  instantly: "add to an Instantly campaign",
  dialer: "add to a Sales Dialer campaign",
  dialer_create: "new Sales Dialer campaign",
};

/** A stored instant (`cleanAuditValue` writes dates as ISO UTC strings). Plain dates (YYYY-MM-DD) are not instants. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/;

export function isAuditInstant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT.test(value) && !Number.isNaN(new Date(value).getTime());
}

/**
 * For the CSV (done rule eastern-times.md 1): the same values with every
 * stored instant written in US Eastern ("2027-01-05 10:00 ET"), at any depth.
 */
export function easternAuditValues(value: unknown): unknown {
  if (isAuditInstant(value)) return `${formatEasternCsv(new Date(value))} ET`;
  if (Array.isArray(value)) return value.map(easternAuditValues);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, easternAuditValues(v)]));
  }
  return value;
}

function valueText(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "none";
  if (field === "dealValueCents" && typeof value === "number") return formatAuditValue(field, value);
  if (isAuditInstant(value)) return formatEasternMoment(value);
  if ((field === "status" || field === "toStatus" || field === "fromStatus") && isLeadStatus(value)) return statusLabel(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string") return value.length > 60 ? `${value.slice(0, 59)}…` : value;
  if (typeof value === "number") return String(value);
  return JSON.stringify(value).slice(0, 60);
}

/**
 * The plain-English line for a row: the action's label, plus the change
 * when the row says it in one step ("Changed status: New → Interested",
 * "Changed a role: Rep → Admin").
 */
export function describeAuditRow(row: Pick<AuditRowView, "action" | "before" | "after" | "details">): string {
  const label = actionLabel(row.action);
  const before = row.before ?? {};
  const after = row.after ?? {};
  const pair = (field: string, name = field) =>
    field in after ? `${label}: ${valueText(name, before[field])} → ${valueText(name, after[field])}` : null;
  switch (row.action) {
    case "lead.status_changed":
      return pair("status") ?? label;
    case "lead.rep_changed":
      return after.assignedRep !== undefined
        ? `${label}: ${valueText("rep", before.assignedRep ?? "nobody")} → ${valueText("rep", after.assignedRep ?? "nobody")}`
        : label;
    case "user.role_changed":
      return pair("role") ?? label;
    case "bulk": {
      const op = typeof row.details?.operation === "string" ? row.details.operation : "";
      const count = typeof row.details?.count === "number" ? row.details.count : null;
      const what = BULK_OPERATION_LABELS[op] ?? op;
      const records = count === null ? "" : ` on ${count} ${count === 1 ? "record" : "records"}`;
      return what ? `${label}: ${what}${records}` : label;
    }
    default: {
      const fields = Object.keys(after).length ? Object.keys(after) : Object.keys(before);
      if (row.action.endsWith("edited") || row.action.endsWith("_changed")) {
        if (fields.length) return `${label}: ${fields.slice(0, 4).map(fieldLabel).join(", ")}${fields.length > 4 ? ` and ${fields.length - 4} more` : ""}`;
      }
      return label;
    }
  }
}

/** "workingEmail" → "working email". */
export function fieldLabel(field: string): string {
  // Unit 4.1: the deal value is stored in cents but shown in dollars; a probability row's fields are statuses.
  if (field === "dealValueCents") return "deal value";
  if (isLeadStatus(field)) return statusLabel(field);
  return field
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
}

/** A value as the expanded before/after shows it. */
export function formatAuditValue(field: string, value: unknown): string {
  if (value === null || value === undefined) return "(empty)";
  // Unit 4.1's deal value is stored in cents.
  if (field === "dealValueCents" && typeof value === "number") {
    return "$" + (value / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  // Done rule eastern-times.md 1: a stored instant is shown in US Eastern ("Jan 5, 2027, 10:00 AM ET").
  if (isAuditInstant(value)) return formatEasternMoment(value);
  if (typeof value === "string" && (field === "status" || field === "fromStatus" || field === "toStatus") && isLeadStatus(value)) {
    return statusLabel(value);
  }
  if (typeof value === "string") return value === "" ? "(empty)" : value;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return value.toLocaleString("en-US");
  return JSON.stringify(easternAuditValues(value));
}

// --- The page's filters -----------------------------------------------------------

export interface AuditQuery {
  /** Free text over the record's label and the action name. */
  q: string;
  /** A user id, or `system:<source>`. */
  actor: string | null;
  targetType: AuditTargetType | null;
  /** One record (from "History of this record"). */
  targetId: string | null;
  /** An exact action, or `group:<group>`. */
  action: string | null;
  /** US Eastern days, YYYY-MM-DD. */
  from: string | null;
  to: string | null;
  /** Keyset cursor: the last row of the previous page. */
  cursor: string | null;
}

export const EMPTY_AUDIT_QUERY: AuditQuery = {
  q: "",
  actor: null,
  targetType: null,
  targetId: null,
  action: null,
  from: null,
  to: null,
  cursor: null,
};

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

export function isAuditActorFilter(value: string): boolean {
  if (isUuid(value)) return true;
  const match = /^system:([a-z_]+)$/.exec(value);
  return Boolean(match && Object.hasOwn(AUDIT_SYSTEM_SOURCES, match[1]));
}

export function isAuditActionFilter(value: string): boolean {
  if (isAuditAction(value)) return true;
  const match = /^group:([a-z]+)$/.exec(value);
  return Boolean(match && Object.hasOwn(AUDIT_GROUPS, match[1]));
}

/** The keyset cursor: the ISO time and id of the last row shown, as `<iso>_<uuid>`. */
export function encodeAuditCursor(at: string, id: string): string {
  return `${at}_${id}`;
}

/**
 * The cursor's time stays text to the microsecond (`at` is stored to the
 * microsecond; a JS `Date` keeps only milliseconds, which would skip the
 * rows written later in the same millisecond as a page's last row). The
 * server compares it as `timestamptz`.
 */
export function decodeAuditCursor(value: string | null | undefined): { at: string; id: string } | null {
  if (!value) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)_([0-9a-f-]{36})$/i.exec(value);
  if (!match || !isUuid(match[2])) return null;
  return Number.isNaN(new Date(match[1]).getTime()) ? null : { at: match[1], id: match[2].toLowerCase() };
}

export function parseAuditQuery(source: ParamSource): AuditQuery {
  const q = (first(source, "q") ?? "").trim().slice(0, 100);
  const actorRaw = (first(source, "actor") ?? "").trim().toLowerCase();
  const actor = actorRaw && isAuditActorFilter(actorRaw) ? actorRaw : null;
  const typeRaw = (first(source, "type") ?? "").trim();
  const targetType = isAuditTargetType(typeRaw) ? typeRaw : null;
  const idRaw = (first(source, "record") ?? "").trim().slice(0, 100);
  const targetId = targetType && idRaw && /^[A-Za-z0-9_.:-]+$/.test(idRaw) ? idRaw : null;
  const actionRaw = (first(source, "action") ?? "").trim();
  const action = actionRaw && isAuditActionFilter(actionRaw) ? actionRaw : null;
  let from = parseDateParam(first(source, "from"));
  let to = parseDateParam(first(source, "to"));
  if (from && to && from > to) [from, to] = [to, from];
  const cursorRaw = (first(source, "cursor") ?? "").trim();
  const cursor = decodeAuditCursor(cursorRaw) ? cursorRaw : null;
  return { q, actor, targetType, targetId, action, from, to, cursor };
}

/** The URL form of a query; empty filters are left out. */
export function auditQueryToParams(query: Partial<AuditQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.actor) params.set("actor", query.actor);
  if (query.targetType) params.set("type", query.targetType);
  if (query.targetType && query.targetId) params.set("record", query.targetId);
  if (query.action) params.set("action", query.action);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.cursor) params.set("cursor", query.cursor);
  return params;
}

export function hasAuditFilters(query: AuditQuery): boolean {
  return Boolean(query.q || query.actor || query.targetType || query.targetId || query.action || query.from || query.to);
}

// --- What the server sends --------------------------------------------------------

export interface AuditRowView {
  id: string;
  /** ISO instant. */
  at: string;
  actorId: string | null;
  actorLabel: string;
  action: string;
  targetType: string;
  targetId: string | null;
  targetLabel: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  details: Record<string, unknown> | null;
  source: string;
  requestId: string | null;
  /** Where the record opens, while it still exists; null otherwise. */
  href: string | null;
}

export interface AuditPersonOption {
  value: string;
  label: string;
}

export interface AuditPage {
  rows: AuditRowView[];
  /** The cursor of the next (older) page, or null on the last page. */
  nextCursor: string | null;
  /** Whether this is a later page (so "Newest" can go back to the start). */
  paged: boolean;
  people: AuditPersonOption[];
}

/** The CSV columns of "Download CSV". */
export const AUDIT_CSV_COLUMNS = [
  "When (ET)",
  "Who",
  "Action",
  "Description",
  "Record type",
  "Record id",
  "Record",
  "Before",
  "After",
  "Details",
  "Source",
  "Request id",
] as const;
