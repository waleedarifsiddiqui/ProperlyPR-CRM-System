import { htmlToText } from "@/lib/instantly-replies";
import type { GmailPart } from "./google-api";

/**
 * Reading one received Gmail message (`users.messages.get`, `full`) for the
 * timeline (unit 5.4; docs/done/email-replies.md rule 4): its plain text and
 * the names of its attachments. Attachments themselves are never fetched
 * (rule 8): a part with a file name, or one Gmail keeps behind an
 * `attachmentId`, is listed by name only. HTML is turned into text and
 * never rendered.
 */

function charsetOf(part: GmailPart): string {
  const type = part.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
  return /charset="?([^";\s]+)"?/i.exec(type)?.[1]?.toLowerCase() ?? "utf-8";
}

function decode(part: GmailPart): string {
  if (!part.body.data) return "";
  const bytes = Buffer.from(part.body.data, "base64url");
  const charset = charsetOf(part);
  try {
    return new TextDecoder(/^(us-ascii|ascii)$/.test(charset) ? "utf-8" : charset).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

function isAttachment(part: GmailPart): boolean {
  if (part.filename) return true;
  const disposition = part.headers.find((h) => h.name.toLowerCase() === "content-disposition")?.value ?? "";
  return /^\s*attachment/i.test(disposition);
}

function walk(part: GmailPart, visit: (p: GmailPart) => void) {
  visit(part);
  for (const child of part.parts) walk(child, visit);
}

/** The message's text: its first `text/plain` part, else its first `text/html` part as text. */
export function messageText(payload: GmailPart): string {
  let plain: string | null = null;
  let html: string | null = null;
  walk(payload, (p) => {
    if (isAttachment(p)) return;
    if (p.mimeType === "text/plain" && plain === null && p.body.data) plain = decode(p);
    else if (p.mimeType === "text/html" && html === null && p.body.data) html = decode(p);
  });
  if (plain !== null) return plain;
  if (html !== null) return htmlToText(html);
  return "";
}

/** The attachments' file names (at most 50, each at most 200 characters). Their content is never read. */
export function attachmentNames(payload: GmailPart): string[] {
  const names: string[] = [];
  walk(payload, (p) => {
    if (!isAttachment(p) && !p.body.attachmentId) return;
    if (p.mimeType.startsWith("multipart/")) return;
    const name = p.filename.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (name) names.push(name.slice(0, 200));
    else if (p.body.attachmentId && !p.mimeType.startsWith("text/")) names.push("(unnamed attachment)");
  });
  return names.slice(0, 50);
}
