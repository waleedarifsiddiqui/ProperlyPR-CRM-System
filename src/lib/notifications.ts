import type { ReviewReason } from "./import-types";
import { replyNotificationTitle } from "./mailbox";
import { formatPhone } from "./phone";
import { formatPkt } from "./tasks";

/**
 * Notifications in the bell (unit 3.2a; done rules `docs/done/notifications.md`).
 * Pure and safe in the browser: the server (src/server/notifications.ts)
 * builds the rows, the bell (src/components/shell/notification-bell.tsx)
 * words them with these, and the unit tests check the wording.
 *
 * Two kinds so far (rule 1 (a) and (b)); unit 3.2b adds `lead_overdue`:
 * - `lead_assigned`: a lead was given to the person by someone else;
 * - `review_item`: a Review item was added on a lead of theirs, or (rule 8,
 *   user decision 2026-12-24) a JustCall call they made or took matched no
 *   lead or several. That one has no lead (`leadId` null, `call` set) and
 *   opens the Review page for the call instead.
 */

/** Unit 5.4 adds `email_reply`: an email from one of their leads arrived ("<name> replied"). */
export type LeadNotificationKind = "lead_assigned" | "review_item" | "email_reply";

/**
 * Why a notification doesn't open its lead (rule 2: it still shows, and says
 * so): the lead (or its organization) is in Trash, or it is now another rep's.
 */
export type NotificationBlock = "trash" | "another_rep";

/** One notification, as the bell shows it. */
export interface LeadNotification {
  kind: LeadNotificationKind;
  /** The notification's id. */
  id: string;
  /** When it happened (ISO). */
  at: string;
  /** The person opened it, or marked it read. */
  read: boolean;
  /** The lead it is about; null for a call that matched no single lead (see `call`). */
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

/** What happened, in a few words: "Lead assigned to you", "Review item: Email bounced", "Jane Doe replied". */
export function notificationTitle(n: Pick<LeadNotification, "kind" | "reviewReason"> & { actorName?: string | null }): string {
  if (n.kind === "lead_assigned") return "Lead assigned to you";
  // Unit 5.4 (email-replies.md rule 4): the sender's name (or address).
  if (n.kind === "email_reply") return replyNotificationTitle(n.actorName ?? null);
  return n.reviewReason ? `Review item: ${REVIEW_REASON_NOTICE[n.reviewReason]}` : "New Review item";
}

/** Who did it and when, in Pakistan time (rule 2): "By Waleed · Dec 24, 2026, 3:05 PM PKT". */
export function notificationByline(n: Pick<LeadNotification, "actorName" | "at"> & { kind?: LeadNotificationKind }): string {
  const when = formatPkt(n.at);
  // A reply names its sender in the title already: "Jane Doe replied", then when.
  if (n.kind === "email_reply") return `Email · ${when}`;
  return n.actorName ? `By ${n.actorName} · ${when}` : when;
}

/** The row's second line: the organization, or the call ("Your call to (415) 555-0100"). */
export function notificationSubject(n: Pick<LeadNotification, "leadName" | "call">): string {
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
  return blocked === "trash" ? "This lead is in Trash, so it can't be opened." : "This lead is now another rep's, so it can't be opened.";
}
