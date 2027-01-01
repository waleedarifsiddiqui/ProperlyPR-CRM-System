import { WON_STATUSES } from "./deal";
import type { ReviewReason } from "./import-types";
import { replyNotificationTitle } from "./mailbox";
import { replyPausedTitle } from "./track-pause";
import { formatPhone } from "./phone";
import { formatEastern } from "./tasks";
import { formatShortDate } from "./time";

/**
 * Notifications in the bell (unit 3.2a; done rules `docs/done/notifications.md`).
 * Pure and safe in the browser: the server (src/server/notifications.ts)
 * builds the rows, the bell (src/components/shell/notification-bell.tsx)
 * words them with these, and the unit tests check the wording.
 *
 * The kinds:
 * - `lead_assigned`: a lead was given to the person by someone else (rule 1(a));
 * - `review_item`: a Review item was added on a lead of theirs, or (rule 8,
 *   user decision 2026-12-24) a JustCall call they made or took matched no
 *   lead or several. That one has no lead (`leadId` null, `call` set) and
 *   opens the Review page for the call instead (rule 1(b));
 * - `email_reply` (unit 5.4): an email from one of their leads arrived;
 * - unit 3.2b, written by the scheduled jobs (src/server/notification-jobs.ts):
 *   `lead_overdue`, a lead of theirs went past its due date at the Eastern
 *   rollover, once per lead (rule 1(c)); `step_due`, a follow-up step of
 *   theirs reached its due time (rule 9(a)); `overdue_digest`, for admins,
 *   once a day per rep with overdue follow-up steps (rule 9(b)). The digest
 *   has no lead (`digest` set) and opens Today filtered to that rep.
 * - `mention` (unit 3.5, docs/done/comments.md rule 3): someone mentioned the
 *   person in a comment on a lead. It opens the organization record scrolled
 *   to the comment (`href`), while the person may see the lead (normally, or
 *   through that mention: rule 4).
 * - `celebration` (unit 4.5b, done rule reporting.md 16): a teammate moved a
 *   lead to Meeting booked or Won; every other active user gets one ("Sara
 *   booked a meeting with Bayside PT", "Sara won Bayside PT"), opening the
 *   lead when they may see it.
 * - `workflow_rule` (unit 6.1, docs/done/platform.md 1): an admin's workflow
 *   rule ran on a lead ("Rule Hot leads: Call within the hour"), opening the lead.
 */

export type LeadNotificationKind =
  | "lead_assigned"
  | "review_item"
  | "email_reply"
  | "lead_overdue"
  | "step_due"
  | "overdue_digest"
  | "mention"
  | "celebration"
  | "workflow_rule";

/**
 * Unit 4.5b (reporting.md 16): the statuses whose move, by a person, tells
 * the whole team: Meeting booked, and the Won statuses (`WON_STATUSES`,
 * src/lib/deal.ts; the status `won` since unit 4.1b), each worded in
 * `celebrationTitle`.
 */
export const CELEBRATED_STATUSES: readonly string[] = ["meeting_booked", ...WON_STATUSES];

/** Whether a person's move from `from` to `to` is celebrated (a new status, one of `CELEBRATED_STATUSES`). */
export function isCelebratedMove(from: string | null, to: string | null): boolean {
  return Boolean(to) && from !== to && CELEBRATED_STATUSES.includes(to as string);
}

/** "Sara booked a meeting with Bayside Physical Therapy", or "Sara won Bayside Physical Therapy". */
export function celebrationTitle(repName: string | null, organization: string | null, celebrated: string | null | undefined): string {
  const who = repName?.trim() || "A teammate";
  const what = organization?.trim() || "a lead";
  if (celebrated === "meeting_booked" || !celebrated) return `${who} booked a meeting with ${what}`;
  if (isWonStatus(celebrated)) return `${who} won ${what}`;
  return `${who} moved ${what} forward`;
}

/** Whether a stored status string is one of the Won statuses. */
function isWonStatus(status: string): boolean {
  return (WON_STATUSES as ReadonlySet<string>).has(status);
}

/** Unit 3.2b: an admin's digest line about one rep (rule 9(b)). */
export interface DigestNotice {
  /** The rep's name, or "you" when the admin owns the steps themselves (`you`). */
  repName: string;
  /** Their overdue follow-up steps when the digest was made. */
  count: number;
  /** The admin is the rep (their own overdue steps). */
  you: boolean;
  /** Today, filtered to the rep (`todayForRepHref`). */
  href: string;
}

/**
 * Why a notification doesn't open its lead (rule 2: it still shows, and says
 * so): the lead (or its organization) is in Trash, or it is now another rep's.
 */
export type NotificationBlock = "trash" | "another_rep" | "comment_removed" | "teammate";

/** One notification, as the bell shows it. */
export interface LeadNotification {
  kind: LeadNotificationKind;
  /** The notification's id. */
  id: string;
  /** When it happened (ISO). */
  at: string;
  /** The person opened it, or marked it read. */
  read: boolean;
  /** The lead it is about; null for a call that matched no single lead (see `call`) and for an admin's digest line (see `digest`). */
  leadId: string | null;
  /** The organization's name; null when there is no lead. */
  leadName: string | null;
  /** A call that matched no lead or several (no `leadId`): what to show, and the Review page it opens. */
  call: { label: string; reviewHref: string } | null;
  /** The person may open it now (the lead, or the Review page for the call). */
  canOpen: boolean;
  /** Why not, when `canOpen` is false. */
  blocked: NotificationBlock | null;
  /** Who did it: a person's name, or an integration's ("JustCall"); null when unknown. */
  actorName: string | null;
  /** The Review item's reason (`review_item` only; null if the item is gone). */
  reviewReason: ReviewReason | null;
  /** Unit 3.2b, `lead_overdue`: the due date that passed (YYYY-MM-DD). */
  dueDate?: string | null;
  /** Unit 3.2b, `step_due`: the follow-up step ("Day 3 call, new time of day"). */
  stepName?: string | null;
  /** Unit 3.2b, `overdue_digest`: the rep it is about; it opens Today filtered to them instead of a lead. */
  digest?: DigestNotice | null;
  /** Unit 5.5a, `email_reply`: the reply paused the lead's follow-up. */
  followUpPaused?: boolean;
  /** Unit 3.5, `mention`: the record scrolled to the comment (`commentHref`); null when it can't be opened. */
  href?: string | null;
  /** Unit 4.5b, `celebration`: the status the lead was moved to ("meeting_booked" or "won"). */
  celebrated?: string | null;
  /** Unit 6.1, `workflow_rule`: the rule's name when it ran, and its message. */
  ruleName?: string | null;
  ruleMessage?: string | null;
}

/** The person's notifications for the bell. */
export interface LeadNotifications {
  /** How many are unread (exact, whatever the row limit). */
  unread: number;
  /** Newest first, at most `NOTIFICATION_ROW_LIMIT`. */
  items: LeadNotification[];
}

/** At most this many notifications travel with the bell's summary; `unread` is always exact. */
export const NOTIFICATION_ROW_LIMIT = 100;

/** A Review item's reason, as one item ("Email bounced"), for the notification's title. */
export const REVIEW_REASON_NOTICE: Record<ReviewReason, string> = {
  dnc_phone: "Phone matches a do-not-call lead",
  dnc_call: "Call with a do-not-call lead",
  removal_failed: "Couldn't remove from JustCall or Instantly",
  possible_duplicate: "Possible duplicate organization",
  rep_not_matched: "Rep not matched",
  duplicate_phone: "Phone shared with another organization",
  missing_phone: "No usable phone number",
  csv_row_invalid: "CSV row that wasn't imported",
  wrong_number: "Wrong number reported from a call",
  unmatched_call: "Call that matched no lead",
  multi_match_call: "Call that matched several leads",
  email_bounced: "Email bounced",
  instantly_unmatched: "Instantly email that matched no lead",
  email_unmatched: "Email that matched no lead",
  email_set_aside: "Email the CRM couldn't store",
};

/** "1 overdue follow-up", "7 overdue follow-ups". */
export function overdueFollowUpsText(count: number): string {
  return `${count} overdue follow-up${count === 1 ? "" : "s"}`;
}

/**
 * Unit 3.2b: where an admin's digest line opens. Today, the admin's view of
 * everyone's tasks filtered to the rep (`?tasks=everyone&owner=<id>`); their
 * own tasks ("Mine") when the steps are the admin's own.
 */
export function todayForRepHref(repId: string, you: boolean): string {
  return you ? "/today" : `/today?tasks=everyone&owner=${encodeURIComponent(repId)}`;
}

type TitleFields = Pick<LeadNotification, "kind" | "reviewReason"> &
  Partial<
    Pick<LeadNotification, "actorName" | "stepName" | "digest" | "leadName" | "followUpPaused" | "celebrated" | "ruleName" | "ruleMessage">
  >;

/**
 * What happened, in a few words: "Lead assigned to you", "Review item: Email
 * bounced", "Jane Doe replied"; unit 3.2b: "Past its due date", "Follow-up
 * due: Day 3 call, new time of day", "Ali has 7 overdue follow-ups".
 */
export function notificationTitle(n: TitleFields): string {
  if (n.kind === "lead_assigned") return "Lead assigned to you";
  // Unit 6.1 (platform.md 1): "Rule Hot leads: Call within the hour"; the second line names the lead.
  if (n.kind === "workflow_rule") return `Rule ${n.ruleName?.trim() || "(removed)"}: ${n.ruleMessage?.trim() || "a workflow rule ran"}`;
  // Unit 3.5 (comments.md rule 3): "<author> mentioned you on <organization>".
  if (n.kind === "mention") return `${n.actorName ?? "Someone"} mentioned you on ${n.leadName ?? "a lead"}`;
  // Unit 4.5b (reporting.md 16): names the rep and the organization.
  if (n.kind === "celebration") return celebrationTitle(n.actorName ?? null, n.leadName ?? null, n.celebrated);
  // Unit 5.4 (email-replies.md rule 4): the sender's name (or address).
  // Unit 5.5a (cadences.md 2): "Jane Doe replied, follow-up paused" when the reply paused the follow-up.
  if (n.kind === "email_reply") return n.followUpPaused ? replyPausedTitle(n.actorName ?? null) : replyNotificationTitle(n.actorName ?? null);
  // Unit 3.2b (rule 1(c)): the lead is in the Overdue filter now; the row's second line names it.
  if (n.kind === "lead_overdue") return "Past its due date";
  // Unit 3.2b (rule 9(a)): the step by name; the second line names the lead.
  if (n.kind === "step_due") return `Follow-up due: ${n.stepName?.trim() || "a follow-up step"}`;
  // Unit 3.2b (rule 9(b)).
  if (n.kind === "overdue_digest") {
    const d = n.digest;
    if (!d) return "Overdue follow-ups";
    return d.you ? `You have ${overdueFollowUpsText(d.count)}` : `${d.repName} has ${overdueFollowUpsText(d.count)}`;
  }
  return n.reviewReason ? `Review item: ${REVIEW_REASON_NOTICE[n.reviewReason]}` : "New Review item";
}

/**
 * Who did it and when, in US Eastern time (rule 2; unit 3.15): "By Waleed ·
 * Dec 24, 2026, 3:05 PM ET". The CRM's own (unit 3.2b) say what they are instead of who:
 * "Was due Dec 30 · …", "Daily digest · …"; a step-due row, just when.
 */
export function notificationByline(
  n: Pick<LeadNotification, "actorName" | "at"> & { kind?: LeadNotificationKind; dueDate?: string | null },
): string {
  const when = formatEastern(n.at);
  // A reply names its sender in the title already: "Jane Doe replied", then when.
  if (n.kind === "email_reply") return `Email · ${when}`;
  if (n.kind === "lead_overdue") return n.dueDate ? `Was due ${formatShortDate(n.dueDate)} · ${when}` : when;
  if (n.kind === "overdue_digest") return `Daily digest · ${when}`;
  if (n.kind === "step_due") return when;
  // Unit 6.1: made by a workflow rule, not by a person.
  if (n.kind === "workflow_rule") return `Workflow rule · ${when}`;
  // Unit 3.5: the title names the author already.
  if (n.kind === "mention") return `Comment · ${when}`;
  // Unit 4.5b: the rep is named in the title already.
  if (n.kind === "celebration") return `Team celebration · ${when}`;
  return n.actorName ? `By ${n.actorName} · ${when}` : when;
}

/**
 * The row's second line: the organization, the call ("Your call to (415)
 * 555-0100"), or (unit 3.2b) where a digest line opens ("Ali's tasks on Today").
 */
export function notificationSubject(
  n: Pick<LeadNotification, "leadName" | "call"> & { digest?: DigestNotice | null; kind?: LeadNotificationKind; celebrated?: string | null },
): string {
  // Unit 3.5: the title names the organization already; this says where it opens.
  if (n.kind === "mention") return "The comment on the lead's timeline";
  // Unit 4.5b: the organization is in the title already; the second line says what happened.
  if (n.kind === "celebration") {
    if (!n.celebrated || n.celebrated === "meeting_booked") return "Meeting booked";
    return isWonStatus(n.celebrated) ? "Deal won" : "Team win";
  }
  if (n.digest) return n.digest.you ? "Your tasks on Today" : `${n.digest.repName}'s tasks on Today`;
  return n.leadName ?? n.call?.label ?? "";
}

/** A call with no lead, as its notification names it: "Your call to (415) 555-0100". */
export function callNotificationLabel(direction: unknown, phone: unknown): string {
  const number = typeof phone === "string" && phone ? formatPhone(phone) : "an unknown number";
  const way = direction === "incoming" ? "from" : direction === "outgoing" ? "to" : "with";
  return `Your call ${way} ${number}`;
}

/**
 * Where a call's notification opens (rule 8): Review, filtered to the call's
 * reason, scrolled to its item (`id="review-item-…"` on the row).
 */
export function reviewItemHref(reason: ReviewReason, itemId: string): string {
  return `/review?reason=${reason}#review-item-${itemId}`;
}

/** Rule 2: what a notification that can't open its lead says instead. */
export function notificationBlockedText(blocked: NotificationBlock): string {
  if (blocked === "comment_removed") return "The comment was removed, so this lead can't be opened.";
  if (blocked === "teammate") return "This is a teammate's lead, so you can't open it.";
  return blocked === "trash" ? "This lead is in Trash, so it can't be opened." : "This lead is now another rep's, so it can't be opened.";
}
