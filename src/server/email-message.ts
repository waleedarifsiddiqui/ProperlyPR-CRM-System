import { SHARED_SENDER_FROM } from "@/lib/shared-sender";

/**
 * The email the CRM hands to Gmail (unit 2.10): an RFC 5322 (2822) message,
 * plain text in UTF-8, base64url-encoded as Gmail's `users.messages.send`
 * wants it in `raw` (https://developers.google.com/gmail/api/guides/sending).
 *
 * Only what the compose panel has: From, To (the lead's working email, or
 * the dock's address), Subject, Date and the body. No attachments, no HTML,
 * no Reply-To, Cc, Bcc or other headers, except a reply's `In-Reply-To` and
 * `References` (unit 5.4). Gmail adds the Message-ID and files a copy in the
 * sending mailbox's Sent folder.
 *
 * From is not an input (unit 2.15, docs/done/shared-sender.md rule 1): it is
 * always `SHARED_SENDER_FROM`, since unit 3.23 (docs/done/sender-identity.md
 * rule 1) `Hunza Khan <hunza.k@properlypr.com>`, whoever writes the email,
 * so no rep's name or address can reach a message. The body arrives here
 * with Hunza's signature already appended (src/server/email.ts, dock.ts).
 *
 * Header injection: names and the subject are put on one line (every
 * control character, CR and LF included, becomes a space) and non-ASCII text
 * is written as RFC 2047 encoded words; addresses must be plain
 * `local@domain` addresses or the message isn't built at all.
 */

export interface OutgoingEmail {
  toName: string | null;
  toEmail: string;
  subject: string;
  /** Plain text; any line endings. */
  body: string;
  /** For tests; defaults to now. */
  date?: Date;
  /**
   * Unit 5.4: answering a received email. Its `Message-ID` becomes
   * `In-Reply-To`, and `References` its references plus that id (RFC 5322
   * 3.6.4), so Gmail and the lead's mail program keep the thread together.
   * Only `<…>` ids without spaces are written; anything else is dropped.
   */
  inReplyTo?: string | null;
  references?: string | null;
}

/** Thrown when the To address can't go into a message (it isn't a plain email address). */
export class InvalidAddressError extends Error {
  constructor(readonly which: "to" = "to") {
    super("The lead's working email doesn't look like an email address. Fix it on the record first.");
    this.name = "InvalidAddressError";
  }
}

const ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** Whether `value` is a plain `local@domain` address the CRM will write into a header. */
export function isPlainAddress(value: string): boolean {
  return value.length <= 254 && ADDRESS.test(value) && !value.includes("..");
}

/** One line: control characters (CR, LF, tab, ...) become spaces, runs of spaces one space. */
function oneLine(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * RFC 2047 encoded words (`=?UTF-8?B?...?=`), each at most 75 characters,
 * never splitting a character's bytes between two words; joined by folding
 * whitespace.
 */
export function encodedWords(text: string): string {
  const words: string[] = [];
  let chunk = "";
  // 45 bytes of UTF-8 make 60 base64 characters: "=?UTF-8?B?" + 60 + "?=" is 72.
  for (const char of text) {
    if (Buffer.byteLength(chunk + char, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** A header value that is free text (the subject). */
function headerText(text: string): string {
  const line = oneLine(text);
  return PRINTABLE_ASCII.test(line) ? line : encodedWords(line);
}

/** `Name <address>`, or just `<address>` with no name. */
function mailbox(name: string | null, address: string): string {
  const clean = address.trim();
  if (!isPlainAddress(clean)) throw new InvalidAddressError("to");
  const display = oneLine(name ?? "").slice(0, 100);
  if (!display) return `<${clean}>`;
  const shown = PRINTABLE_ASCII.test(display) ? `"${display.replace(/["\\]/g, "\\$&")}"` : encodedWords(display);
  return `${shown} <${clean}>`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");

/** RFC 5322 date in UTC: "Sun, 20 Dec 2026 21:44:47 +0000". */
export function rfc5322Date(date: Date): string {
  return `${DAYS[date.getUTCDay()]}, ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ${two(
    date.getUTCHours(),
  )}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`;
}

/** Base64 lines of at most 76 characters (RFC 2045). */
function base64Lines(text: string): string {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += 76) lines.push(encoded.slice(i, i + 76));
  return lines.join("\r\n");
}

/** `<id>` tokens only (no spaces, no control characters, no angle brackets inside), at most `max`, the last ones kept. */
function idTokens(value: string | null | undefined, max: number): string[] {
  if (!value) return [];
  return (value.match(/<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>/g) ?? []).slice(-max);
}

/** `In-Reply-To` and `References` for a reply (unit 5.4), folded at the spaces between ids. */
function threadHeaders(email: OutgoingEmail): string[] {
  const parent = idTokens(email.inReplyTo, 1)[0];
  if (!parent) return [];
  const refs = [...idTokens(email.references, 20).filter((id) => id !== parent), parent];
  return [`In-Reply-To: ${parent}`, `References: ${refs.join("\r\n ")}`];
}

/** The whole message, CRLF line endings. */
export function buildMessage(email: OutgoingEmail): string {
  const body = email.body.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
  const headers = [
    // Rule 1 of shared-sender.md and sender-identity.md: always the shared mailbox as Hunza Khan, a fixed line
    // (a phrase of plain atoms and a plain address).
    `From: ${SHARED_SENDER_FROM}`,
    `To: ${mailbox(email.toName, email.toEmail)}`,
    `Subject: ${headerText(email.subject)}`,
    `Date: ${rfc5322Date(email.date ?? new Date())}`,
    ...threadHeaders(email),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${base64Lines(body)}\r\n`;
}

/** Base64url without padding, as Gmail's `raw` field takes it. */
export function toBase64Url(message: string): string {
  return Buffer.from(message, "utf8").toString("base64url");
}
