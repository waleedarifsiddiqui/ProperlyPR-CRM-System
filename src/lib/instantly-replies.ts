import { replyOwnText } from "./instantly-events";

/**
 * Replies from Instantly campaigns in the CRM (unit 2.9; docs/done/instantly.md,
 * docs/done/email.md rule 2): the shapes the server sends for a lead's
 * "Instantly conversation" and the reply composer, and the wording they use.
 * Pure and safe in the browser; the work is src/server/instantly-replies.ts.
 *
 * A reply to a campaign thread is answered through Instantly, from the
 * campaign's own mailbox (user decision 2026-12-20: "sure"); individual email
 * goes from the CRM's shared mailbox (units 2.10 and 2.15). Nothing here sends anything.
 */

/** Messages a conversation shows at most (the newest). */
export const CONVERSATION_LIMIT = 100;
/** Characters of one message's text sent to the browser at most. */
export const MESSAGE_TEXT_MAX = 20_000;

/**
 * What a message is, for the screen:
 * - `campaign`: an email the campaign sent (Instantly's `ue_type` 1);
 * - `reply`, `auto_reply`: from the lead (2), an automatic one marked so;
 * - `crm_reply`: a reply someone sent from the CRM;
 * - `sent`: another email sent from the campaign's mailbox (by hand in
 *   Instantly's Unibox, say).
 */
export type ConversationMessageKind = "campaign" | "reply" | "auto_reply" | "crm_reply" | "sent";

export interface ConversationMessage {
  id: string;
  kind: ConversationMessageKind;
  direction: "in" | "out";
  campaignId: string | null;
  campaignName: string | null;
  /** The campaign mailbox that sent or received it. */
  mailbox: string | null;
  fromEmail: string | null;
  toEmail: string | null;
  subject: string | null;
  /** The message's own words (a reply's quoted earlier email left out). */
  text: string;
  /** The quoted earlier email under a reply, if any (shown folded). */
  quoted: string | null;
  /** ISO instant. */
  at: string;
  /** The campaign step, for a campaign email. */
  step: string | null;
  /** Who sent it from the CRM (`crm_reply`). */
  sentByName: string | null;
  /**
   * Only the text Instantly's notification carried: Instantly's own copy
   * couldn't be read yet ("Check Instantly" reads it again).
   */
  partial: boolean;
  /** This viewer may answer it now from the CRM (the server checks again). */
  canReply: boolean;
}

export interface LeadConversation {
  leadId: string;
  /** Oldest first, newest last; at most CONVERSATION_LIMIT. */
  messages: ConversationMessage[];
  /** Older messages left out by the limit. */
  more: boolean;
  /** Why nobody may reply to this lead now (do not call, do not email, ...), or null. */
  blocked: string | null;
  /** Instantly is set up on this server, so "Check Instantly" can run. */
  configured: boolean;
}

/** What the reply composer shows when it opens (`getInstantlyReplyInfo`). */
export interface InstantlyReplyInfo {
  messageId: string;
  leadId: string;
  organizationName: string;
  campaignName: string | null;
  /** The campaign mailbox the reply goes out from: always the one in the conversation. */
  fromMailbox: string;
  /** The lead's address in the conversation: the only address the reply goes to. */
  toEmail: string;
  toName: string | null;
  /** "Re: …" of the email being answered. */
  subject: string;
  /** Why the server won't send it right now (do not call, do not email, ...), or null. */
  blocked: string | null;
}

export interface InstantlyReplySentView {
  /** ISO instant. */
  sentAt: string;
  subject: string;
  fromMailbox: string;
  toEmail: string;
  /** The same request had already been sent: nothing went out twice. */
  already: boolean;
}

/** "Re: <subject>", without stacking "Re:" on a subject that has one. */
export function replySubject(subject: string | null | undefined): string {
  const clean = (subject ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return "Re: your email";
  const re = /^(re|aw|sv)\s*:\s*/i.test(clean) ? clean : `Re: ${clean}`;
  return re.length > 200 ? re.slice(0, 200).trim() : re;
}

/**
 * The `instantly_reply_sent` timeline row's note: the subject, then the
 * addresses, then the campaign. The timeline shows
 * "Replied via Instantly (mailbox) by Sehar: “Subject”".
 */
export function instantlyReplyNote(subject: string, mailbox: string, toEmail: string, campaignName: string | null): string {
  return [subject, `From ${mailbox} to ${toEmail}`, campaignName ? `Campaign “${campaignName}”` : null].filter(Boolean).join("\n");
}

/** Splits an `instantly_reply_sent` note back into the subject, the mailbox and the rest. */
export function parseInstantlyReplyNote(note: string | null): { subject: string; mailbox: string | null; rest: string | null } {
  const [first, ...rest] = (note ?? "").split("\n");
  const mailbox = /^From (\S+) to /.exec(rest[0]?.trim() ?? "")?.[1] ?? null;
  return { subject: first?.trim() || "(no subject)", mailbox, rest: rest.join("\n").trim() || null };
}

/** HTML for a plain-text reply: escaped, with `<br/>` line breaks (Instantly's advice for delivered line breaks). */
export function replyHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, "<br/>");
}

/** Plain text from an email's HTML, for a message Instantly gave no text for. Never rendered as HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A received message's own words and the quoted part under them. */
export function splitReply(text: string): { own: string; quoted: string | null } {
  const own = replyOwnText(text);
  if (!own) return { own: text.trim(), quoted: null };
  const normal = text.replace(/\r\n?/g, "\n");
  const index = normal.indexOf(own);
  const rest = index >= 0 ? normal.slice(index + own.length).trim() : "";
  return { own, quoted: rest || null };
}

/** The heading of one message on the record. */
export function messageHeading(message: Pick<ConversationMessage, "kind" | "fromEmail" | "sentByName" | "step">): string {
  switch (message.kind) {
    case "campaign":
      return message.step ? `Campaign email, step ${message.step}` : "Campaign email";
    case "reply":
      return `Reply from ${message.fromEmail ?? "the lead"}`;
    case "auto_reply":
      return `Automatic reply from ${message.fromEmail ?? "the lead"}`;
    case "crm_reply":
      return `Replied via Instantly by ${message.sentByName ?? "someone in the CRM"}`;
    case "sent":
      return "Sent from Instantly";
  }
}

/** Why the record shows no Reply for a lead, from the server's refusal. */
export const REPLY_BLOCKED_PREFIX = "Replies are off for this lead:";
