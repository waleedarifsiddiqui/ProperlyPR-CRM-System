import { parseDateParam } from "./calls";
import { isUuid } from "./lead-query";
import type { EmailAllowed } from "./lead-types";
import type { LeadStatus } from "./status-values";
import type { OutreachBlock } from "./outreach";
import { taskOutreachBlock } from "./tasks";
import {
  emailActionOf,
  emailBlockerCodes,
  emailBlockerWords,
  promiseOfTrack,
  type EmailAction,
  type EmailBlockerCode,
  type EmailPromise,
} from "./email-blockers";
import type { SlotCalendar } from "./meeting-state";
import { addDays, EASTERN, easternInstant, formatDayIn, formatTimeIn } from "./time";

/**
 * The Sales inbox (unit 5.1; done rules docs/done/inbox-templates.md 1–4):
 * the page's query as it lives in the URL, the shapes the server returns and
 * the small pure rules the screen and the server share. Browser-safe.
 *
 * URL: /sales-inbox?tab=due&q=&unanswered=1&rep=<user id | unassigned>&from=&to=&email=<id>&limit=
 * - `tab`: "inbox" (the default; the received emails) or "due" (Emails due).
 * - `q`: search by sender (name or address) and subject.
 * - `unanswered`: only emails with no reply sent in their thread after they arrived.
 * - `rep`: the lead's rep, or "unassigned" (inbox); the step's owner (Emails due, admins).
 * - `from` / `to`: received on these days, US Eastern time (ET), inclusive.
 * - `email`: the email open beside the list (on a phone, instead of it).
 * - `limit`: how many of the newest matching emails are listed (100 more each time).
 */

export type InboxTab = "inbox" | "due";

export const UNASSIGNED = "unassigned";
export const INBOX_PAGE_SIZE = 100;
export const INBOX_MAX = 1000;
/** Emails due lists at most this many steps (overdue first). */
export const EMAILS_DUE_LIMIT = 300;
/** The first line shown under the subject is cut to this many characters. */
export const FIRST_LINE_MAX = 140;

export interface InboxQuery {
  tab: InboxTab;
  q: string;
  unanswered: boolean;
  rep: string | null;
  from: string | null;
  to: string | null;
  email: string | null;
  limit: number;
}

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

export function parseInboxQuery(source: ParamSource): InboxQuery {
  const tab: InboxTab = first(source, "tab") === "due" ? "due" : "inbox";
  const q = (first(source, "q") ?? "").trim().slice(0, 100);
  const unanswered = ["1", "true", "yes"].includes((first(source, "unanswered") ?? "").trim().toLowerCase());
  const repRaw = (first(source, "rep") ?? "").trim().toLowerCase();
  const rep = repRaw === UNASSIGNED || isUuid(repRaw) ? repRaw : null;
  let from = parseDateParam(first(source, "from"));
  let to = parseDateParam(first(source, "to"));
  if (from && to && from > to) [from, to] = [to, from];
  const emailRaw = (first(source, "email") ?? "").trim().toLowerCase();
  const limitRaw = Number.parseInt(first(source, "limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > INBOX_PAGE_SIZE ? Math.min(INBOX_MAX, Math.ceil(limitRaw / INBOX_PAGE_SIZE) * INBOX_PAGE_SIZE) : INBOX_PAGE_SIZE;
  return { tab, q, unanswered, rep, from, to, email: isUuid(emailRaw) ? emailRaw : null, limit };
}

/** The URL form of a query; defaults are left out. */
export function inboxQueryToParams(query: Partial<InboxQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.tab === "due") params.set("tab", "due");
  if (query.q) params.set("q", query.q);
  if (query.unanswered) params.set("unanswered", "1");
  if (query.rep) params.set("rep", query.rep);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.limit && query.limit > INBOX_PAGE_SIZE) params.set("limit", String(query.limit));
  if (query.email) params.set("email", query.email);
  return params;
}

export function inboxHref(query: Partial<InboxQuery>): string {
  const search = inboxQueryToParams(query).toString();
  return search ? `/sales-inbox?${search}` : "/sales-inbox";
}

export function hasInboxFilters(query: Pick<InboxQuery, "q" | "unanswered" | "rep" | "from" | "to">): boolean {
  return Boolean(query.q || query.unanswered || query.rep || query.from || query.to);
}

/**
 * Received on these days in US Eastern time: from the start of `from` (ET)
 * to the start of the day after `to` (ET). Either end may be open.
 */
export function easternDayRange(from: string | null, to: string | null): { start: Date | null; end: Date | null } {
  return {
    start: from ? easternInstant(from) : null,
    end: to ? easternInstant(addDays(to, 1)) : null,
  };
}

/**
 * @deprecated Unit 3.15: the date filter is Eastern days now; use
 * `easternDayRange`. Kept only so the tests now out of date still compile.
 */
export const pktDayRange = easternDayRange;

/** "Dec 30, 3:05 PM ET": when an email arrived, in US Eastern time, for the list (the open email has the year too). */
export function formatEasternShort(instant: Date | string): string {
  const at = new Date(instant);
  return `${formatDayIn(at, EASTERN)}, ${formatTimeIn(at, EASTERN)} ET`;
}

/** The first line of the sender's words with text, its spaces collapsed, cut to `max` characters. */
export function firstLine(text: string | null | undefined, max = FIRST_LINE_MAX): string {
  const line = (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!line) return "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

// --- The inbox -----------------------------------------------------------------------

/** What the inbox needs of an email's lead: its name and rep, and whether Reply is allowed (5.4's rules). */
export interface InboxLead {
  id: string;
  organizationName: string;
  personName: string | null;
  assignedRepId: string | null;
  assignedRepName: string | null;
  emailAllowed: EmailAllowed;
  doNotEmail: boolean;
  outreachBlock: OutreachBlock | null;
  /** May this person change the lead (and so reply from it)? Admins: any lead; reps: their own and unassigned ones. */
  canEdit: boolean;
}

export interface InboxEmail {
  id: string;
  lead: InboxLead;
  fromName: string | null;
  fromEmail: string;
  subject: string;
  firstLine: string;
  /** ISO instant. */
  receivedAt: string;
  /** Read by this person (opened in the inbox, not since marked unread). */
  read: boolean;
  /** A reply was sent from the CRM in this email's Gmail thread after it arrived. */
  answered: boolean;
  attachmentCount: number;
}

export interface InboxList {
  emails: InboxEmail[];
  /** Emails matching the filters (all of them, not just the ones listed). */
  total: number;
  /** Unread emails in this person's whole inbox, whatever the filters. */
  unread: number;
  limit: number;
}

/** One message of the thread on the lead, oldest first: an email the lead sent, or one sent from the CRM. */
export interface ThreadMessage {
  kind: "received" | "sent";
  id: string;
  /** ISO instant. */
  at: string;
  /** "Maria López <maria@example.org>", or for a sent email the shared mailbox. */
  from: string;
  to: string | null;
  subject: string;
  /** The text; null for an email sent before its text was kept (migration 0032). */
  text: string | null;
  /** Who sent it from the CRM (sent emails). */
  sentByName: string | null;
  attachmentNames: string[];
  /** The email open in the inbox. */
  current: boolean;
}

export interface InboxEmailDetail extends InboxEmail {
  text: string;
  attachmentNames: string[];
  replyToEmail: string | null;
  toEmails: string;
  /** When the first reply in its thread was sent after it arrived (ISO), or null. */
  answeredAt: string | null;
  thread: ThreadMessage[];
}

// --- Emails due ----------------------------------------------------------------------

/**
 * Rule 3 lists "Send email" and "Send text" steps. Only email steps exist so
 * far: the "Send text" step comes with unit 5.5, after SMS (unit 3.8), and
 * will add "text" here with its own row action.
 */
export type DueChannel = "email";

export interface DueLead {
  id: string;
  organizationName: string;
  personName: string | null;
  phone: string | null;
  workingEmail: string | null;
  /** Run 3 (R05): a published address nobody has confirmed (offered, pre-filled, by "Confirm this address"). */
  publishedEmailCandidate: string | null;
  /** Run 3 (R04, R05): for Verify outcome and Reschedule (the outcome buttons). */
  status: LeadStatus;
  version: number;
  mailingAddress: string | null;
  emailAllowed: EmailAllowed;
  doNotEmail: boolean;
  doNotCall: boolean;
  outreachBlock: OutreachBlock | null;
  assignedRepId: string | null;
  canEdit: boolean;
}

/**
 * Run 3 (R05): what the row promises. An email request (the Email requested
 * track's emails) and a meeting invitation (the Meeting booked track's first
 * step) are the two the walkthrough names; the other email steps say which
 * follow-up they belong to. Unit 8.3: the same type as the shared module's.
 */
export type DuePromise = EmailPromise;

export const DUE_PROMISE_LABELS: Record<DuePromise, string> = {
  request: "Email request",
  invitation: "Meeting invitation",
  meeting_email: "Meeting reminder",
  missed_meeting_email: "Missed meeting email",
  nurture: "Nurture check-in",
};

/**
 * Run 3 (R05): why the row's email or invite can't go now. Unit 8.3: derived
 * once in src/lib/email-blockers.ts (`deriveEmailBlock`), which also lists
 * the sender and the calendar; see there for the order.
 */
export type DueBlocker = EmailBlockerCode;

/** Run 3 (R05): the row's one valid next action (src/lib/email-blockers.ts `EmailAction`). */
export type DueAction = EmailAction;

export interface DueItem {
  channel: DueChannel;
  taskId: string;
  /** "Email requested: Send the email within 15 min". */
  title: string;
  /** ISO instant: the original deadline (it keeps running while the row is blocked). */
  dueAt: string;
  ownerId: string | null;
  ownerName: string | null;
  lead: DueLead;
  /** Why this step's email can't be sent from here now, or null. */
  blocked: string | null;
  /** Run 3 (R05): the promise, the blocker and the one next action. */
  promise: DuePromise;
  blocker: DueBlocker | null;
  action: DueAction;
  /** Run 3 (R04): an invitation's meeting time (ISO), shown apart from the deadline. */
  appointmentAt: string | null;
  /** Unit 3.26 (done rule sales-small-fixes.md 6): the step's AI draft is ready (the "AI draft ready" chip). */
  aiDraftReady?: boolean;
  /** Unit 8.4 (rep-workflow-fixes.md 4): an invitation's slot as the company calendar has it (the meeting's state). */
  meetingSlot?: SlotCalendar | null;
}

export interface EmailsDue {
  /** "everyone" for admins (all reps' steps), "mine" for reps. */
  scope: "mine" | "everyone";
  /** An admin's rep filter. */
  owner: { id: string; name: string } | null;
  /** ISO instant the list was made (overdue is worked out against it until the browser's clock takes over). */
  now: string;
  items: DueItem[];
  truncated: boolean;
}

/** Run 3 (R05): a row's promise, from its follow-up step. */
export function duePromise(trackKind: string | null, trackStep: number | null): DuePromise {
  return promiseOfTrack(trackKind, trackStep);
}

/**
 * Run 3 (R05): the strongest blocker, in the order the server refuses (so the
 * row never offers what the server would refuse), then the meeting's start
 * (R04). Unit 8.3: read from the shared derivation (without the sender and
 * calendar, which only the page's `EmailSystem` knows).
 */
export function dueBlocker(
  lead: Pick<DueLead, "outreachBlock" | "doNotCall" | "doNotEmail" | "emailAllowed" | "workingEmail" | "publishedEmailCandidate" | "canEdit">,
  promise: DuePromise,
  appointmentAt: string | null,
  now: Date,
): DueBlocker | null {
  return emailBlockerCodes({ lead, promise, appointmentAt, now })[0] ?? null;
}

/** Run 3 (R05): the one valid next action for a row's promise and blocker. */
export function dueAction(promise: DuePromise, blocker: DueBlocker | null): DueAction {
  return emailActionOf(promise, blocker);
}

/** Run 3 (R05): the blocker in words, with who can resolve it (unit 8.3: the shared module's words). */
export function dueBlockerText(
  blocker: DueBlocker,
  lead: Pick<DueLead, "outreachBlock" | "publishedEmailCandidate"> & Partial<Pick<DueLead, "doNotCall" | "doNotEmail" | "emailAllowed" | "workingEmail" | "canEdit">>,
  promise: DuePromise,
): string {
  const words = emailBlockerWords(
    blocker,
    {
      canEdit: lead.canEdit,
      doNotCall: lead.doNotCall ?? false,
      outreachBlock: lead.outreachBlock,
      doNotEmail: lead.doNotEmail ?? false,
      emailAllowed: lead.emailAllowed ?? "yes",
      workingEmail: lead.workingEmail ?? null,
      publishedEmailCandidate: lead.publishedEmailCandidate,
    },
    promise,
  );
  return `${words.text} ${words.resolver}`;
}

/**
 * Why a step's email can't be sent from the Emails due list, or null. The
 * same refusals the server makes on Send (src/server/email.ts), so the list
 * never offers what Send would refuse; the server checks again anyway.
 */
export function emailStepBlock(lead: Pick<DueLead, "outreachBlock" | "doNotCall" | "doNotEmail" | "emailAllowed" | "workingEmail" | "canEdit">): string | null {
  if (!lead.canEdit) return "Now another rep's lead: no email from this step.";
  const outreach = taskOutreachBlock({ outreachBlock: lead.outreachBlock, doNotCall: lead.doNotCall });
  if (outreach) return outreach;
  if (lead.doNotEmail) return "Do not email: no email from this step.";
  if (lead.emailAllowed === "no") return "Email allowed is No: no email from this step.";
  if (!lead.workingEmail?.trim()) return "No working email: add one on the record to send this step's email.";
  return null;
}
