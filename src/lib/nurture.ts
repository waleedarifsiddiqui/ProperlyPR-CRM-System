import { isUuid } from "./lead-query";
import type { LeadState } from "./obligation";
import type { OutreachBlock } from "./outreach";
import { daysBetween, EASTERN, easternDate, easternParts, formatDayIn } from "./time";

/**
 * The Nurture page (unit 3.7d; done rules docs/done/nurture.md 1–4): the
 * page's query as it lives in the URL, the shapes the server returns and the
 * small pure rules the screen and the server share. Browser-safe.
 *
 * URL: /nurture?owner=<user id | unassigned>&limit=
 * - `owner`: admins only; the lead's rep, or "unassigned". Ignored for reps,
 *   who see their own and unassigned leads (`visibleTo`).
 * - `limit`: how many leads are listed, soonest check-in first (100 more each time).
 *
 * The page only reads: the leads in Nurture, their open nurture check-in (a
 * step task of the lead's running nurture track, unit 3.7a-1), the done
 * check-ins and the last contact. Nothing on it changes a lead or a task.
 */

export const NURTURE_UNASSIGNED = "unassigned";
export const NURTURE_PAGE_SIZE = 100;
export const NURTURE_MAX = 1000;

export interface NurtureQuery {
  owner: string | null;
  limit: number;
}

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

export function parseNurtureQuery(source: ParamSource): NurtureQuery {
  const ownerRaw = (first(source, "owner") ?? "").trim().toLowerCase();
  const owner = ownerRaw === NURTURE_UNASSIGNED || isUuid(ownerRaw) ? ownerRaw : null;
  const limitRaw = Number.parseInt(first(source, "limit") ?? "", 10);
  const limit =
    Number.isFinite(limitRaw) && limitRaw > NURTURE_PAGE_SIZE
      ? Math.min(NURTURE_MAX, Math.ceil(limitRaw / NURTURE_PAGE_SIZE) * NURTURE_PAGE_SIZE)
      : NURTURE_PAGE_SIZE;
  return { owner, limit };
}

/** The page's URL for a query; defaults are left out. */
export function nurtureHref(query: Partial<NurtureQuery>): string {
  const params = new URLSearchParams();
  if (query.owner) params.set("owner", query.owner);
  if (query.limit && query.limit > NURTURE_PAGE_SIZE) params.set("limit", String(query.limit));
  const text = params.toString();
  return text ? `/nurture?${text}` : "/nurture";
}

/**
 * What counts as contact with the lead, newest first wins:
 * - `call`: a call on the lead (`calls`, JustCall or Sales Dialer, any
 *   outcome, answered or not), at its start;
 * - `email_sent`: an email sent to the lead from the CRM (`lead_emails`);
 * - `email_received`: an email from the lead read into the CRM from the
 *   shared mailbox (`received_emails`);
 * - `instantly_email`: an email of the lead's Instantly conversation, either
 *   way (`lead_email_messages`);
 * - `outcome`: an outcome logged on the lead, i.e. a person's status change
 *   (note or not, since unit 3.7e: follow-up.md 1a; not the toast's Undo) or
 *   JustCall's disposition (`lead_status_history`, `status_change` rows with
 *   `logs_outcome`, set where the change passed the follow-up an outcome).
 */
export type ContactKind = "call" | "email_sent" | "email_received" | "instantly_email" | "outcome";

export const CONTACT_LABELS: Record<ContactKind, string> = {
  call: "Call",
  email_sent: "Email sent",
  email_received: "Email received",
  instantly_email: "Instantly email",
  outcome: "Outcome logged",
};

export type ContactTimes = Record<ContactKind, Date | string | null>;

/** The newest of the lead's contacts, or null when there is none. A tie goes to the first kind listed above. */
export function newestContact(times: ContactTimes): { kind: ContactKind; at: string } | null {
  let best: { kind: ContactKind; at: string; ms: number } | null = null;
  for (const kind of Object.keys(CONTACT_LABELS) as ContactKind[]) {
    const value = times[kind];
    if (value === null || value === undefined) continue;
    const at = new Date(value);
    const ms = at.getTime();
    if (Number.isNaN(ms)) continue;
    if (!best || ms > best.ms) best = { kind, at: at.toISOString(), ms };
  }
  return best ? { kind: best.kind, at: best.at } : null;
}

/** "Dec 3, 2026": the US Eastern day of an instant. */
export function formatEasternDayWithYear(instant: Date | string): string {
  const at = new Date(instant);
  return `${formatDayIn(at, EASTERN)}, ${easternParts(at).year}`;
}

/**
 * @deprecated Unit 3.15: the day is Eastern now; use `formatEasternDayWithYear`. Kept
 * only so the tests now out of date still compile.
 */
export const formatPktDay = formatEasternDayWithYear;

/** "today", "yesterday", "28 days ago": US Eastern days between the instant and now. */
export function daysAgoText(instant: Date | string, now: Date | string): string {
  const days = daysBetween(easternDate(new Date(instant)), easternDate(new Date(now)));
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

/** "No check-ins yet", "1 check-in", "4 check-ins". */
export function checkInsText(count: number): string {
  if (count <= 0) return "No check-ins yet";
  return `${count} ${count === 1 ? "check-in" : "check-ins"}`;
}

/** What a row needs of its lead. */
export interface NurtureLead {
  id: string;
  organizationId: string;
  organizationName: string;
  personName: string | null;
  /** For the lead's own time under the check-in's Eastern time (`useLeadZone`). */
  phone: string | null;
  mailingAddress: string | null;
  doNotCall: boolean;
  /**
   * Unit 3.26 (done rule sales-small-fixes.md 5): why the CRM won't call this
   * lead (do not call, or paused by a Review item), or null; the row's Call
   * icon is hidden when set, or when there is no phone.
   */
  outreachBlock?: OutreachBlock | null;
  assignedRepId: string | null;
  /** The lead's rep's name; null when unassigned. */
  ownerName: string | null;
  /** Run 2: the lead's state (src/server/obligation.ts); absent in summaries built without it. */
  state?: LeadState;
}

export interface NurtureCheckIn {
  taskId: string;
  /** The step's title, "Nurture: Call and email after 60 days". */
  title: string;
  dueAt: string;
  /** Who the step is for (the lead's rep; on an unassigned lead, who logged the outcome). */
  stepOwnerName: string | null;
  /** Unit 5.5a: the check-in is paused because the lead replied (who replied); it isn't due until resumed. */
  pausedBy?: string | null;
}

export interface NurtureRow {
  lead: NurtureLead;
  lastContact: { kind: ContactKind; at: string } | null;
  /** The open check-in of the lead's running nurture track; null when none is running. */
  nextCheckIn: NurtureCheckIn | null;
  /** Check-ins done on the lead: done steps of every nurture track it has had. */
  checkInsDone: number;
}

export interface NurtureList {
  scope: "everyone" | "mine";
  /** The owner filter in force (admins): a user or "Unassigned". */
  owner: { id: string; name: string } | null;
  /** The server's time when the list was read, for "overdue" until the browser's clock takes over. */
  now: string;
  rows: NurtureRow[];
  /** Every matching lead, not only those listed. */
  total: number;
  limit: number;
}
