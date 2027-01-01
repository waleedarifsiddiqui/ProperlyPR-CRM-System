import { SHARED_SENDER_EMAIL } from "./shared-sender";
import { splitReply } from "./instantly-replies";

/** The team's own domain: mail from inside ProperlyPR isn't a lead writing to us. */
const OWN_DOMAIN = "properlypr.com";

/**
 * Replies into the CRM (unit 5.4; docs/done/email-replies.md): pure helpers
 * shared by the inbox poll (src/server/mailbox-poll.ts), the timeline and
 * Review. Safe in the browser.
 */

/** One address from a header: the display name (if any) and the address, lowercase. */
export interface MailAddress {
  name: string | null;
  email: string;
}

const ADDRESS_IN = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/;
const BARE_ADDRESS = /([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/;

/** Decodes RFC 2047 encoded words Gmail leaves in a header (base64 and Q, UTF-8 and Latin-1). */
export function decodeHeaderWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset: string, kind: string, text: string) => {
      try {
        const bytes =
          kind.toUpperCase() === "B"
            ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
            : Uint8Array.from(
                text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
                (c) => c.charCodeAt(0),
              );
        const label = /^(iso-8859-1|latin1|windows-1252|us-ascii)$/i.test(charset) ? "latin1" : "utf-8";
        return new TextDecoder(label).decode(bytes);
      } catch {
        return whole;
      }
    });
}

/** Splits a header's address list on commas outside quotes and angle brackets. */
function splitAddresses(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let angle = 0;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<") angle += 1;
    else if (!quoted && char === ">") angle = Math.max(0, angle - 1);
    if (char === "," && !quoted && angle === 0) {
      out.push(current);
      current = "";
    } else current += char;
  }
  if (current.trim()) out.push(current);
  return out;
}

/** One `Name <address>` (or a bare address). Null when there is no address in it. */
export function parseMailbox(value: string | null | undefined): MailAddress | null {
  if (!value) return null;
  const text = decodeHeaderWords(value).replace(/[\r\n\t]+/g, " ").trim();
  const inAngle = ADDRESS_IN.exec(text);
  const address = (inAngle?.[1] ?? BARE_ADDRESS.exec(text)?.[1] ?? "").trim().toLowerCase();
  if (!address || address.length > 254 || !address.includes("@")) return null;
  let name = inAngle ? text.slice(0, inAngle.index).trim() : "";
  name = name.replace(/^"(.*)"$/, "$1").replace(/\\(["\\])/g, "$1").trim();
  if (!name || name.toLowerCase() === address) return { name: null, email: address };
  return { name: name.slice(0, 200), email: address };
}

/** Every address in an address-list header (To, Cc). */
export function parseAddressList(value: string | null | undefined): MailAddress[] {
  if (!value) return [];
  return splitAddresses(decodeHeaderWords(value))
    .map((part) => parseMailbox(part))
    .filter((a): a is MailAddress => a !== null)
    .slice(0, 50);
}

/** A sender as one line: "Jane Doe <jane@example.org>", or just the address. */
export function senderLine(name: string | null, email: string): string {
  return name ? `${name} <${email}>` : email;
}

/** Who a notification or Today names: the name, else the address. */
export function senderLabel(name: string | null, email: string): string {
  return name?.trim() || email;
}

/**
 * The `email_received` timeline row's note: the subject on the first line,
 * then "From <name> <address>" (and, for an email attached from Review, who
 * attached it). The text is in `received_emails`, not the note.
 */
export function receivedEmailNote(subject: string, name: string | null, email: string, attachedBy?: string | null): string {
  const lines = [oneLine(subject) || "(no subject)", `From ${senderLine(name, email)}`];
  if (attachedBy) lines.push(`Attached from Review by ${attachedBy}`);
  return lines.join("\n");
}

/** Rule 4's headline: "Reply from Jane Doe <jane@example.org>: 'Subject'". */
export function receivedEmailHeadline(name: string | null, email: string, subject: string): string {
  return `Reply from ${senderLine(name, email)}: '${oneLine(subject) || "(no subject)"}'`;
}

/** Splits an `email_received` note back into the subject and the rest. */
export function parseReceivedEmailNote(note: string | null): { subject: string; rest: string | null } {
  const [first, ...rest] = (note ?? "").split("\n");
  return { subject: first?.trim() || "(no subject)", rest: rest.join("\n").trim() || null };
}

/** Rule 4: the bell's title, "<name> replied". */
export function replyNotificationTitle(sender: string | null): string {
  return `${sender?.trim() || "Someone"} replied`;
}

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
}

/** The longest text kept of one email (characters). */
export const RECEIVED_TEXT_MAX = 100_000;

/**
 * Rule 4: the plain text of a reply's own words, quoted earlier messages
 * ("On … wrote:", "-----Original Message-----", "> …") left out, at most
 * `RECEIVED_TEXT_MAX` characters.
 */
export function ownWords(text: string): string {
  const normal = text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  const own = splitReply(normal).own.trim();
  return own.length > RECEIVED_TEXT_MAX ? `${own.slice(0, RECEIVED_TEXT_MAX - 1)}…` : own;
}

/** A short preview of the text for Review (first `max` characters on one line). */
export function snippetOf(text: string, max = 300): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The headers the poll reads to decide (metadata only; rule 7). */
export const DECISION_HEADERS = [
  "From",
  "Reply-To",
  "To",
  "Cc",
  "Subject",
  "Date",
  "Message-ID",
  "In-Reply-To",
  "References",
  "List-Id",
  "List-Unsubscribe",
  "Precedence",
  "Auto-Submitted",
] as const;

/** Gmail labels of mail the poll never takes: the CRM's (and hunza.k's) own sent mail, drafts, spam, trash, chats. */
export const SKIPPED_LABELS: ReadonlySet<string> = new Set(["SENT", "DRAFT", "SPAM", "TRASH", "CHAT"]);

/** Gmail's automatic categories for bulk mail. */
const BULK_CATEGORIES: ReadonlySet<string> = new Set(["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_UPDATES", "CATEGORY_FORUMS"]);

const MACHINE_SENDER = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?|bounces?|newsletter|news|marketing|info-?noreply)([+._-].*)?@/i;

/**
 * Rule 7: mail that matched no lead is kept (as a Review item) only when it
 * looks like a person writing to us. A newsletter, a mailing list, an
 * automatic message, a machine sender or mail from inside ProperlyPR
 * matches nothing and nothing of it is kept. Returns why it is left out, or
 * null for a person's email.
 */
export function automatedReason(headers: Record<string, string>, labelIds: readonly string[], from: MailAddress): string | null {
  if (headers["list-id"] || headers["list-unsubscribe"]) return "mailing list";
  const precedence = (headers["precedence"] ?? "").trim().toLowerCase();
  if (precedence === "bulk" || precedence === "list" || precedence === "junk") return "bulk";
  const auto = (headers["auto-submitted"] ?? "").trim().toLowerCase();
  if (auto && auto !== "no") return "automatic";
  if (labelIds.some((l) => BULK_CATEGORIES.has(l))) return "gmail category";
  if (MACHINE_SENDER.test(from.email)) return "machine sender";
  if (from.email === SHARED_SENDER_EMAIL || from.email.endsWith(`@${OWN_DOMAIN}`)) return "internal";
  return null;
}

/**
 * Unit 5.5a (done rule cadences.md 2, "a reply that is an automated message
 * (out of office, bounce) does not pause anything"): subjects that mark an
 * automatic reply or a delivery failure, in English as the mail servers and
 * clients write them. Matched at the start of the subject (after any "Re:" or
 * "Fwd:"), except the bounce markers, matched anywhere.
 */
const AUTO_SUBJECT_START =
  /^\s*(?:(?:re|fwd?|aw|sv|wg)\s*:\s*)*(?:automatic reply|auto(?:matic)?[- ]?(?:reply|response)|autoreply|out of (?:the )?office|ooo\b|away from (?:the )?office|i am out of the office|i'm out of the office|on vacation|vacation reply)/i;
const BOUNCE_SUBJECT =
  /(undeliverable|undelivered mail|delivery status notification|delivery (?:has )?failed|delivery failure|mail delivery (?:failed|subsystem)|returned mail|failure notice|could not be delivered|message not delivered)/i;

/** Unit 5.5a: why a subject marks an automated message ("out of office", "bounce"), or null. */
export function automatedSubjectReason(subject: string | null | undefined): string | null {
  const text = decodeHeaderWords(subject ?? "");
  if (!text.trim()) return null;
  if (BOUNCE_SUBJECT.test(text)) return "bounce";
  if (AUTO_SUBJECT_START.test(text)) return "out of office";
  return null;
}

/**
 * Unit 5.5a (done rule cadences.md 2): why a message on a lead is an automated
 * one that must not pause the lead's follow-up, or null for a person's reply.
 * The header classification of rule 7 (`automatedReason`): a mailing list or
 * bulk mail, an `Auto-Submitted` message, a machine sender (no-reply,
 * mailer-daemon, postmaster, ...); and the out-of-office and bounce subjects
 * (`automatedSubjectReason`). Gmail's own categories and mail from inside
 * ProperlyPR aren't counted here: a real reply can land in "Updates", and
 * neither says the message was written by a machine.
 */
export function pauseExemptReason(headers: Record<string, string>, from: MailAddress): string | null {
  const byHeaders = automatedReason(headers, [], from);
  if (byHeaders && byHeaders !== "internal") return byHeaders;
  return automatedSubjectReason(headers["subject"]);
}

/**
 * Unit 5.5a: the same question for a stored message with no headers left
 * (one an admin attaches from Review): the reason kept when it arrived, else
 * its sender and subject.
 */
export function storedPauseExemptReason(row: { automatedReason: string | null; fromEmail: string; subject: string }): string | null {
  if (row.automatedReason) return row.automatedReason;
  if (MACHINE_SENDER.test(row.fromEmail)) return "machine sender";
  return automatedSubjectReason(row.subject);
}

/**
 * C0 control characters other than tab, LF and CR. U+0000 among them: Postgres
 * refuses it in `text` and in `jsonb`, so one email carrying it would fail to
 * store every time; the rest have no business in an email the CRM shows.
 */
const UNSTORABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

/** `text` without the control characters the CRM never stores (see `UNSTORABLE`). Everything read from Gmail goes through it. */
export function storable(text: string): string {
  return text.replace(UNSTORABLE, "");
}

/** The headers of a Gmail message, by lowercase name (the first of each), without unstorable control characters. */
export function headerMap(headers: readonly { name: string; value: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    const key = h.name.toLowerCase();
    if (!(key in out)) out[key] = storable(h.value);
  }
  return out;
}

/** A `Message-ID`-style header value, kept only when it is one or more `<…>` ids on one line. */
export function messageIds(value: string | null | undefined, max = 20): string[] {
  if (!value) return [];
  const ids = value.match(/<[^<>\s]{1,250}>/g) ?? [];
  return ids.slice(-max);
}
