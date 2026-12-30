import { randomBytes } from "node:crypto";

/**
 * A pretend Gmail mailbox, for tests only (unit 5.4): the unit tests' fake
 * Google (tests/helpers/fake-google.ts) and the end-to-end tests' fake
 * (src/app/api/test/google/[...path]/route.ts, which a production build
 * answers with "not found") both keep hunza.k's inbox in one of these. Pure:
 * no I/O, plain JSON in the shapes Gmail's API answers with, as far as the
 * CRM reads them (users.getProfile, users.history.list, users.messages.list,
 * users.messages.get).
 *
 * How it behaves like Gmail:
 * - every message added (delivered, or sent through the API) gets the next
 *   history id, and `history.list` returns the records after a start id; a
 *   start id older than `expireHistory()` answers 404, as Gmail does for a
 *   history id it no longer keeps;
 * - a delivered message joins the thread of the message its
 *   `In-Reply-To`/`References` name (or the `threadId` given); a message sent
 *   with a `threadId` stays in that thread only when it references a message
 *   of the thread and its subject matches (Gmail's rule), else it starts one;
 * - sent messages carry the SENT label and a Message-ID Gmail would add;
 * - `messages.list` understands what the CRM asks: `newer_than:Nd` and
 *   `-in:<label>`.
 */

export interface FakeHeader {
  name: string;
  value: string;
}

export interface FakePartJson {
  partId: string;
  mimeType: string;
  filename: string;
  headers: FakeHeader[];
  body: { size: number; data?: string; attachmentId?: string };
  parts?: FakePartJson[];
}

export interface FakeMessageJson {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  historyId: string;
  internalDate: string;
  sizeEstimate: number;
  payload: FakePartJson;
}

export interface FakeMailbox {
  email: string;
  nextHistory: number;
  /** History ids below this are gone (404). */
  floor: number;
  messages: FakeMessageJson[];
}

export interface FakeDelivery {
  from: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  replyTo?: string;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  /** Extra headers, e.g. `List-Unsubscribe`. */
  headers?: Record<string, string>;
  /** Labels besides INBOX (e.g. CATEGORY_PROMOTIONS). */
  labels?: string[];
  /** File names; their content is never asked for. */
  attachments?: string[];
  date?: Date;
}

const id16 = () => randomBytes(8).toString("hex");
const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

export function createFakeMailbox(email: string): FakeMailbox {
  return { email: email.toLowerCase(), nextHistory: 5000, floor: 0, messages: [] };
}

function header(headers: FakeHeader[], name: string): string {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function ids(value: string): string[] {
  return value.match(/<[^<>\s]+>/g) ?? [];
}

/** The thread of the message one of these Message-IDs names, if any. */
function threadOf(box: FakeMailbox, refs: string[]): string | null {
  for (const ref of refs.reverse()) {
    const m = box.messages.find((x) => header(x.payload.headers, "Message-ID") === ref);
    if (m) return m.threadId;
  }
  return null;
}

const bare = (subject: string) => subject.replace(/^(\s*(re|fwd?|aw)\s*:\s*)+/i, "").trim().toLowerCase();

function add(box: FakeMailbox, message: Omit<FakeMessageJson, "historyId">): FakeMessageJson {
  const stored = { ...message, historyId: String(box.nextHistory) };
  box.nextHistory += 1;
  box.messages.push(stored);
  return stored;
}

function textPart(partId: string, mimeType: string, text: string): FakePartJson {
  return {
    partId,
    mimeType,
    filename: "",
    headers: [{ name: "Content-Type", value: `${mimeType}; charset="UTF-8"` }],
    body: { size: Buffer.byteLength(text), data: b64url(text) },
  };
}

/** Someone's email arriving in the inbox. */
export function deliverFakeMail(box: FakeMailbox, d: FakeDelivery): { id: string; threadId: string; messageId: string } {
  const id = id16();
  const messageId = `<${id}@mail.example.test>`;
  const date = d.date ?? new Date();
  const refs = [...ids(d.references ?? ""), ...ids(d.inReplyTo ?? "")];
  const threadId = d.threadId ?? threadOf(box, [...refs]) ?? id;
  const headers: FakeHeader[] = [
    { name: "From", value: d.from },
    { name: "To", value: d.to ?? box.email },
    { name: "Subject", value: d.subject ?? "" },
    { name: "Date", value: date.toUTCString() },
    { name: "Message-ID", value: messageId },
  ];
  if (d.replyTo) headers.push({ name: "Reply-To", value: d.replyTo });
  if (d.inReplyTo) headers.push({ name: "In-Reply-To", value: d.inReplyTo });
  if (d.references) headers.push({ name: "References", value: d.references });
  for (const [name, value] of Object.entries(d.headers ?? {})) headers.push({ name, value });

  const text = d.text ?? "";
  const body: FakePartJson[] = [textPart("0.0", "text/plain", text)];
  if (d.html) body.push(textPart("0.1", "text/html", d.html));
  const attachments = (d.attachments ?? []).map(
    (name, i): FakePartJson => ({
      partId: String(i + 1),
      mimeType: "application/octet-stream",
      filename: name,
      headers: [{ name: "Content-Disposition", value: `attachment; filename="${name}"` }],
      body: { size: 1024, attachmentId: `att-${id}-${i}` },
    }),
  );
  let payload: FakePartJson;
  if (!attachments.length && !d.html) {
    payload = { ...textPart("", "text/plain", text), headers: [...headers, ...textPart("", "text/plain", text).headers] };
  } else {
    const alternative: FakePartJson = d.html
      ? { partId: "0", mimeType: "multipart/alternative", filename: "", headers: [], body: { size: 0 }, parts: body }
      : { ...body[0], partId: "0" };
    payload = {
      partId: "",
      mimeType: attachments.length ? "multipart/mixed" : "multipart/alternative",
      filename: "",
      headers,
      body: { size: 0 },
      parts: attachments.length ? [alternative, ...attachments] : body,
    };
  }
  add(box, {
    id,
    threadId,
    labelIds: ["INBOX", "UNREAD", ...(d.labels ?? ["CATEGORY_PERSONAL"])],
    snippet: text.slice(0, 120),
    internalDate: String(date.getTime()),
    sizeEstimate: Buffer.byteLength(text) + 500,
    payload,
  });
  return { id, threadId, messageId };
}

/**
 * A message sent through the API (`messages.send`): filed under SENT with
 * the Message-ID Gmail adds, in `threadId` when Gmail would keep it there.
 */
export function addFakeSent(
  box: FakeMailbox,
  sent: { headers: Record<string, string>; body: string; threadId?: string | null; id?: string; newThreadId?: string },
): { id: string; threadId: string; messageId: string; keptThread: boolean } {
  const id = sent.id ?? id16();
  const messageId = sent.headers["message-id"] || `<${id}@mail.gmail.example.test>`;
  const subject = sent.headers.subject ?? "";
  let threadId = sent.newThreadId ?? id;
  let keptThread = false;
  if (sent.threadId) {
    const thread = box.messages.filter((m) => m.threadId === sent.threadId);
    const refs = [...ids(sent.headers["references"] ?? ""), ...ids(sent.headers["in-reply-to"] ?? "")];
    const referenced = thread.some((m) => refs.includes(header(m.payload.headers, "Message-ID")));
    const sameSubject = thread.some((m) => bare(header(m.payload.headers, "Subject")) === bare(subject));
    if (referenced && sameSubject) {
      threadId = sent.threadId;
      keptThread = true;
    }
  }
  const headers: FakeHeader[] = Object.entries(sent.headers).map(([name, value]) => ({ name, value }));
  if (!sent.headers["message-id"]) headers.push({ name: "Message-ID", value: messageId });
  add(box, {
    id,
    threadId,
    labelIds: ["SENT"],
    snippet: sent.body.slice(0, 120),
    internalDate: String(Date.now()),
    sizeEstimate: Buffer.byteLength(sent.body) + 500,
    payload: { ...textPart("", "text/plain", sent.body), headers },
  });
  return { id, threadId, messageId, keptThread };
}

/** From now on, history ids before the current one answer 404. */
export function expireFakeHistory(box: FakeMailbox): void {
  box.floor = box.nextHistory;
}

export function fakeProfile(box: FakeMailbox): { emailAddress: string; messagesTotal: number; historyId: string } {
  return { emailAddress: box.email, messagesTotal: box.messages.length, historyId: String(box.nextHistory - 1) };
}

/** `users.history.list` (messageAdded); null: 404, the start id is too old. */
export function fakeHistoryPage(
  box: FakeMailbox,
  input: { startHistoryId: string; pageToken?: string | null; maxResults?: number },
): Record<string, unknown> | null {
  const start = Number(input.startHistoryId);
  if (!Number.isFinite(start) || start < box.floor) return null;
  const after = box.messages.filter((m) => Number(m.historyId) > start);
  const offset = Number(input.pageToken ?? 0) || 0;
  const size = Math.min(Math.max(input.maxResults ?? 100, 1), 500);
  const page = after.slice(offset, offset + size);
  const more = offset + size < after.length;
  const body: Record<string, unknown> = { historyId: String(box.nextHistory - 1) };
  if (page.length) {
    body.history = page.map((m) => ({
      id: m.historyId,
      messages: [{ id: m.id, threadId: m.threadId }],
      messagesAdded: [{ message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } }],
    }));
  }
  if (more) body.nextPageToken = String(offset + size);
  return body;
}

const LABEL_OF: Record<string, string> = { sent: "SENT", drafts: "DRAFT", draft: "DRAFT", chats: "CHAT", spam: "SPAM", trash: "TRASH", inbox: "INBOX" };

/** `users.messages.list`, newest first, for the queries the CRM sends. */
export function fakeMessageList(
  box: FakeMailbox,
  input: { q?: string | null; maxResults?: number; pageToken?: string | null },
  now = Date.now(),
): Record<string, unknown> {
  let rows = [...box.messages];
  for (const term of (input.q ?? "").split(/\s+/).filter(Boolean)) {
    const newer = /^newer_than:(\d+)d$/i.exec(term);
    if (newer) {
      const since = now - Number(newer[1]) * 86_400_000;
      rows = rows.filter((m) => Number(m.internalDate) >= since);
      continue;
    }
    const not = /^-in:(\w+)$/i.exec(term);
    if (not) {
      const label = LABEL_OF[not[1].toLowerCase()] ?? not[1].toUpperCase();
      rows = rows.filter((m) => !m.labelIds.includes(label));
    }
  }
  rows.sort((a, b) => Number(b.internalDate) - Number(a.internalDate) || Number(b.historyId) - Number(a.historyId));
  const offset = Number(input.pageToken ?? 0) || 0;
  const size = Math.min(Math.max(input.maxResults ?? 100, 1), 500);
  const page = rows.slice(offset, offset + size);
  const body: Record<string, unknown> = { resultSizeEstimate: rows.length };
  if (page.length) body.messages = page.map((m) => ({ id: m.id, threadId: m.threadId }));
  if (offset + size < rows.length) body.nextPageToken = String(offset + size);
  return body;
}

/** `users.messages.get`; null: 404. `metadata` keeps only the headers asked for, and no parts. */
export function fakeMessage(
  box: FakeMailbox,
  id: string,
  input: { format: string; metadataHeaders?: string[] },
): FakeMessageJson | null {
  const m = box.messages.find((x) => x.id === id);
  if (!m) return null;
  if (input.format !== "metadata") return structuredClone(m);
  const wanted = new Set((input.metadataHeaders ?? []).map((h) => h.toLowerCase()));
  return {
    ...structuredClone(m),
    payload: {
      partId: "",
      mimeType: m.payload.mimeType,
      filename: "",
      headers: m.payload.headers.filter((h) => wanted.has(h.name.toLowerCase())),
      body: { size: 0 },
    },
  };
}
