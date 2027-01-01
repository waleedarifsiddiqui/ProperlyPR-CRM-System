import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadEmails, leads, mailboxFailures, organizations, outreachLog, receivedEmails, sharedMailbox } from "@/db/schema";
import { GMAIL_READ_SCOPE, hasScope } from "@/lib/email";
import {
  automatedReason,
  DECISION_HEADERS,
  headerMap,
  messageIds,
  ownWords,
  parseAddressList,
  parseMailbox,
  pauseExemptReason,
  receivedEmailNote,
  senderLabel,
  SKIPPED_LABELS,
  storable,
  type MailAddress,
} from "@/lib/mailbox";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import { audit } from "./audit";
import { NotFoundError } from "./errors";
import { publishMailboxChanged, publishTaskChanged } from "./events";
import { forgetSharedMailbox, GmailNotConnectedError, GmailReconnectError, sharedAccessToken } from "./gmail-connect";
import { currentGoogleClient, GoogleApiError, type GmailMessage, type GmailMessageRef, type GoogleClient } from "./google-api";
import { attachmentNames, messageText } from "./gmail-message";
import { addNotified, applyLeadChangeInTx, publishAppliedChange, type MailboxActor, type Tx } from "./leads";
import { loadSync, updateSync } from "./mailbox-sync";
import { insertReviewItemsInTx, labelActor, notifyEmailReplyInTx } from "./notifications";
import { pauseFollowUpForReplyInTx } from "./track-pause";
import { webhookReplyReceivedInTx } from "./webhooks";

/**
 * Replies into the CRM (unit 5.4; done rules docs/done/email-replies.md;
 * docs/architecture.md "Replies into the CRM (unit 5.4)"): the job that reads
 * the shared mailbox, hunza.k@properlypr.com, every minute on the in-app
 * timer (`MAILBOX_POLL_JOB` in src/server/job-list.ts).
 *
 * One run:
 *  1. Off (and says why on Settings) when Google isn't set up, the mailbox
 *     isn't connected, the connection has no read permission (connected
 *     before this unit: rule 1), or Google refused reading for this
 *     connection before (rule 7: polling stops; a reconnect gives the
 *     connection a new id and starts it again). Sending is never touched.
 *  2. What arrived: `users.history.list` from the stored history id. The
 *     first time, or when Gmail says the id is too old (404), a bounded
 *     `users.messages.list` of the last two days instead, and the history id
 *     taken just before it. Nothing missed after downtime (rule 2).
 *  3. Each message once: a Gmail id already in `received_emails`, or one the
 *     CRM sent (`lead_emails`, `outreach_log`), is passed over without asking
 *     Gmail anything. Otherwise its headers only (`metadata`): Sent, Drafts,
 *     Spam, Trash and chats are passed over, as is mail from the shared
 *     mailbox itself (rule 8: what hunza.k sends from Gmail).
 *  4. Matching (rule 3): a thread the CRM started (`lead_emails`), or one
 *     already on a lead (`received_emails`, including one an admin attached
 *     from Review), on exactly one lead outside Trash: that lead. Else the
 *     From address, and Reply-To if present, on exactly one lead's working or
 *     published email (outside Trash): that lead. Else a Review item for
 *     admins (`email_unmatched`), listing the leads when the address is on
 *     several; except mail that isn't a person writing to us (a newsletter,
 *     a mailing list, an automatic message, a no-reply sender, mail from
 *     inside ProperlyPR: `automatedReason`), which is left alone and nothing
 *     of it is kept (rule 7).
 *  5. Only for a message that is kept, the whole message (`full`): its own
 *     words (quoted earlier messages stripped) and its attachments' names.
 *     On a lead: one transaction writes the `received_emails` row (the Gmail
 *     id is unique, so two runs at once store it once), the `email_received`
 *     timeline row by the sender (`MailboxActor`: status, rep, do not call
 *     and do not email untouched, rule 6) and the rep's "<name> replied"
 *     notification; then `lead.changed` and `notification.changed`. Unit
 *     5.5a (done rule cadences.md 2): in the same transaction, a person's
 *     reply (not an automated message: `pauseExemptReason`, kept on the row
 *     as `automated_reason`) pauses the lead's running follow-up, and the
 *     bell says "<name> replied, follow-up paused" (src/server/track-pause.ts).
 *  6. The history id moves on only past what was handled, so a failure
 *     partway is read again next minute; the Gmail id makes that harmless.
 *  7. A message that fails for a reason other than the connection is counted
 *     (`mailbox_failures`); on the third failed run it is set aside with an
 *     `email_set_aside` Review item naming it, and reading goes on past it
 *     (rule 2: an admin sees every message the CRM couldn't store).
 *     Everything read from Gmail loses the control characters Postgres (or
 *     the screens) can't take before it is stored (`storable`).
 *  8. Google refusing the whole permission (refresh refused, send scope
 *     gone) forgets it at once, as a failed send would; Google refusing only
 *     reading stops the poll for that connection and leaves sending alone.
 *
 * Nothing in the mailbox is ever changed (rule 1): the client has no call
 * that could. Nothing of a message is logged, only error kinds.
 */

export const MAILBOX_POLL_JOB = "mailbox.poll";

/** The first read, and after an expired history id: the last two days, without sent mail, drafts, chats, spam or trash. */
export const FALLBACK_QUERY = "newer_than:2d -in:sent -in:drafts -in:chats -in:spam -in:trash";
/** At most this many messages a run (each costs Gmail one or two reads). */
export const MAX_MESSAGES_PER_RUN = 100;
/** At most this many messages a fallback read lists (two pages). */
export const FALLBACK_LIMIT = 200;
const HISTORY_PAGES = 10;

export type PollState = "checked" | "off";

export interface PollResult {
  status: PollState;
  /** Why it is off: not configured, not connected, no read permission, read refused. */
  reason?: "not_configured" | "not_connected" | "no_read_scope" | "read_lost";
  /** Messages looked at this run. */
  seen: number;
  /** Put on a lead's timeline. */
  onLeads: number;
  /** Put on Review. */
  onReview: number;
  /** Left alone (sent mail, drafts, newsletters, already stored, ...). */
  passedOver: number;
  /** Failed on `SET_ASIDE_AFTER` runs and set aside on Review (rule 2). */
  setAside: number;
  /** The read was the two-day list (first read, or the history id had expired). */
  fallback: boolean;
  /** More arrived than one run takes; the rest is read next minute. */
  more: boolean;
  summary: string;
}

interface Deps {
  db?: Database;
  client?: GoogleClient | null;
  now?: () => Date;
}

const emptyResult = (status: PollState, summary: string, reason?: PollResult["reason"]): PollResult => ({
  status,
  ...(reason ? { reason } : {}),
  seen: 0,
  onLeads: 0,
  onReview: 0,
  passedOver: 0,
  setAside: 0,
  fallback: false,
  more: false,
  summary,
});

/** The inbox poll (see the module comment). Throws when the read failed; the job records it. */
export async function pollSharedMailbox(deps: Deps = {}): Promise<PollResult> {
  const db = deps.db ?? (await getDb());
  const now = deps.now ?? (() => new Date());
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return emptyResult("off", "Off: Google isn't set up on this server.", "not_configured");
  const [mailbox] = await db.select({ id: sharedMailbox.id, scope: sharedMailbox.scope }).from(sharedMailbox).limit(1);
  if (!mailbox) return emptyResult("off", `Off: ${SHARED_SENDER_EMAIL} is not connected.`, "not_connected");
  if (!hasScope(mailbox.scope, GMAIL_READ_SCOPE)) {
    return emptyResult("off", `Off: reading replies needs ${SHARED_SENDER_EMAIL} to connect again.`, "no_read_scope");
  }
  const sync = await loadSync(db);
  if (sync.readLostMailboxId === mailbox.id) {
    return emptyResult("off", `Off: Google no longer lets the CRM read ${SHARED_SENDER_EMAIL}.`, "read_lost");
  }

  const session = new ReadSession(db, client, now);
  try {
    await session.start();
    const result = await readInbox(db, session, sync.historyId, now);
    await updateSync(db, {
      historyId: result.historyId,
      lastCheckedAt: now(),
      lastSuccessAt: now(),
      lastError: null,
      lastErrorAt: null,
    });
    return result.result;
  } catch (error) {
    if (isGrantDead(error)) {
      // Google no longer accepts the permission at all (refresh refused, or it lost the send scope): sending is
      // dead too. Forgotten now, as a failed send would, so Settings and the compose panel say "connect again" at
      // once instead of "Sending email works" until the next send. Only the row whose token failed.
      const reason =
        error instanceof GmailReconnectError
          ? error.message
          : `Google no longer accepts the permission for ${SHARED_SENDER_EMAIL}, so the CRM can't read or send email. ${SHARED_SENDER_EMAIL} must connect again on Settings.`;
      await updateSync(db, { lastCheckedAt: now(), lastError: reason, lastErrorAt: now() });
      await forgetSharedMailbox(db, (error instanceof GmailReconnectError ? error.mailboxId : null) ?? session.mailboxId ?? mailbox.id);
      return emptyResult("off", `Stopped: Google no longer accepts the permission; ${SHARED_SENDER_EMAIL} must connect again.`, "not_connected");
    }
    if (isReadRefused(error)) {
      // Rule 7: Google no longer lets the CRM read. Polling stops for this connection (until hunza.k connects
      // again); the permission itself is left alone, so sending carries on as long as Google allows it.
      const reason = `Google no longer lets the CRM read ${SHARED_SENDER_EMAIL} (the permission was removed or narrowed), so replies aren't being read. Sending isn't affected. Reading replies needs ${SHARED_SENDER_EMAIL} to connect again.`;
      await updateSync(db, {
        readLostMailboxId: session.mailboxId ?? mailbox.id,
        readLostAt: now(),
        readLostReason: reason,
        lastCheckedAt: now(),
        lastError: reason,
        lastErrorAt: now(),
      });
      // Settings (which follows mailbox.changed) shows it at once. Sending is untouched: still connected.
      try {
        publishMailboxChanged({ connected: true });
      } catch {
        // Settings shows it on the next visit.
      }
      return emptyResult("off", "Stopped: Google refused reading the mailbox.", "read_lost");
    }
    const message = readErrorText(error);
    await updateSync(db, { lastCheckedAt: now(), lastError: message, lastErrorAt: now() });
    console.warn("Inbox poll failed", error instanceof GoogleApiError ? error.kind : error instanceof Error ? error.name : "error");
    throw new Error(message);
  }
}

/** The whole permission is gone (sending too): `sharedAccessToken` refused it, or Google answered invalid_grant. */
function isGrantDead(error: unknown): boolean {
  return error instanceof GmailReconnectError || (error instanceof GoogleApiError && error.kind === "invalid_grant");
}

/** Reading only is refused (rule 7): the scope narrowed, or a token refused again after a fresh one. Sending may still work. */
function isReadRefused(error: unknown): boolean {
  return error instanceof GoogleApiError && (error.kind === "insufficient_scope" || error.kind === "unauthorized");
}

function readErrorText(error: unknown): string {
  if (error instanceof MessageFailedError) return error.message;
  if (error instanceof GoogleApiError) return error.message;
  return "The inbox couldn't be read. The CRM tries again in a minute.";
}

// --- A message that keeps failing (rule 2) ---------------------------------------------

/** Runs that fail on the same message before it is set aside on Review. */
export const SET_ASIDE_AFTER = 3;

/** The Review reason of a set-aside message (admins only: it has no lead). */
export const EMAIL_SET_ASIDE = "email_set_aside" as const;

/** A run stopped on one message and kept its place: it is tried again next run, and set aside on the third. */
export class MessageFailedError extends Error {
  constructor(
    readonly failures: number,
    readonly reason: unknown,
  ) {
    super(
      `One email in ${SHARED_SENDER_EMAIL} couldn't be stored (try ${failures} of ${SET_ASIDE_AFTER}). The CRM tries again in a minute; after ${SET_ASIDE_AFTER} tries it sets the email aside on Review for an admin and reads on.`,
    );
    this.name = "MessageFailedError";
  }
}

/**
 * Failures that are about the connection, not the message (permission, rate
 * limit, timeout, network): the run stops as before and nothing is counted
 * against the message. A Gmail outage fails the run's first call (history or
 * list), before any message, so it sets nothing aside. A Gmail 5xx on one
 * message (`server`) does count: three runs in a row of it set that message
 * aside on Review (docs/known-limits.md).
 */
function aboutTheConnection(error: unknown): boolean {
  if (error instanceof GmailReconnectError || error instanceof GmailNotConnectedError) return true;
  return (
    error instanceof GoogleApiError &&
    ["invalid_grant", "unauthorized", "insufficient_scope", "rate_limited", "network", "timeout"].includes(error.kind)
  );
}

/**
 * What went wrong, for Review and `mailbox_failures`: the error's kind and
 * message, never the email's content. A database error is taken from its
 * cause: drizzle's own message ("Failed query: … params: …") carries the
 * values being written, the email's text among them, so it is never used.
 */
function failureText(error: unknown): string {
  let root = error;
  for (let depth = 0; depth < 5 && root instanceof Error && root.cause instanceof Error; depth += 1) root = root.cause;
  const text =
    root instanceof GoogleApiError
      ? `Gmail: ${root.message}`
      : root instanceof Error
        ? /failed query|params:/i.test(root.message)
          ? `${root.name}: a database error`
          : `${root.name}: ${root.message}`
        : "Unknown error";
  return storable(text).replace(/\s+/g, " ").trim().slice(0, 300);
}

/** One more failed run on this message; how many runs have failed on it now. */
async function recordFailure(db: Database, gmailMessageId: string, error: unknown, at: Date): Promise<number> {
  const lastError = failureText(error);
  const [row] = await db
    .insert(mailboxFailures)
    .values({ gmailMessageId, failures: 1, lastError, lastFailedAt: at })
    .onConflictDoUpdate({
      target: mailboxFailures.gmailMessageId,
      set: { failures: sql`${mailboxFailures.failures} + 1`, lastError, lastFailedAt: at, updatedAt: at },
    })
    .returning({ failures: mailboxFailures.failures });
  return row.failures;
}

/**
 * Rule 2 ("nothing missed"): the message failed on `SET_ASIDE_AFTER` runs, so
 * it is set aside with an `email_set_aside` Review item for admins naming it
 * (Gmail id and thread; sender, subject and date when its headers were read;
 * the error), and the poll reads on past it. If the item can't be written
 * with the headers, it is written with the id and the error alone.
 */
async function setAside(
  db: Database,
  ref: GmailMessageRef,
  head: ReceivedHeaders | null,
  failures: number,
  error: unknown,
  at: Date,
): Promise<void> {
  const gmailMessageId = storable(ref.id);
  const base = {
    source: "mailbox",
    gmailMessageId,
    gmailThreadId: storable(head?.gmailThreadId ?? ref.threadId ?? ""),
    failures,
    error: failureText(error),
  };
  const named = head
    ? {
        ...base,
        fromName: head.from.name,
        fromEmail: head.from.email,
        subject: head.subject,
        receivedAt: head.receivedAt.toISOString(),
        rfcMessageId: head.rfcMessageId,
      }
    : base;
  const write = (details: Record<string, unknown>) =>
    db.transaction(async (tx) => {
      const { ids } = await insertReviewItemsInTx(tx, [{ reason: EMAIL_SET_ASIDE, details }], labelActor("Email"));
      await tx
        .update(mailboxFailures)
        .set({ setAsideAt: at, reviewItemId: ids[0], updatedAt: at })
        .where(eq(mailboxFailures.gmailMessageId, gmailMessageId));
    });
  try {
    await write(named);
  } catch {
    await write(base);
  }
}

/** One run's Google token, refreshed once if Gmail refuses it. */
class ReadSession {
  token = "";
  mailboxId: string | null = null;
  private refreshed = false;
  constructor(
    private readonly db: Database,
    readonly client: GoogleClient,
    private readonly now: () => Date,
  ) {}

  async start() {
    const access = await sharedAccessToken(this.db, this.client, { now: this.now().getTime() });
    this.token = access.token;
    this.mailboxId = access.mailboxId;
  }

  async call<T>(fn: (token: string) => Promise<T>): Promise<T> {
    try {
      return await fn(this.token);
    } catch (error) {
      if (!(error instanceof GoogleApiError) || error.kind !== "unauthorized" || this.refreshed) throw error;
      this.refreshed = true;
      const fresh = await sharedAccessToken(this.db, this.client, { force: true, now: this.now().getTime() });
      this.token = fresh.token;
      this.mailboxId = fresh.mailboxId;
      return fn(this.token);
    }
  }
}

type Outcome = "lead" | "review" | "passed" | "aside";

type Counts = { seen: number; onLeads: number; onReview: number; passedOver: number; setAside: number };

async function readInbox(
  db: Database,
  session: ReadSession,
  startHistoryId: string | null,
  now: () => Date,
): Promise<{ historyId: string; result: PollResult }> {
  const counts: Counts = { seen: 0, onLeads: 0, onReview: 0, passedOver: 0, setAside: 0 };
  const tally = (o: Outcome) => {
    counts.seen += 1;
    if (o === "lead") counts.onLeads += 1;
    else if (o === "review") counts.onReview += 1;
    else if (o === "aside") counts.setAside += 1;
    else counts.passedOver += 1;
  };

  if (startHistoryId) {
    const read = await readHistory(session, startHistoryId);
    if (read) {
      let reached = startHistoryId;
      for (const record of read.records) {
        for (const ref of record.messages) tally(await processMessage(db, session, ref, now));
        reached = record.id;
      }
      const historyId = read.truncated ? reached : read.historyId;
      return { historyId, result: resultOf(counts, false, read.truncated) };
    }
  }

  // The first read, or the history id expired (404): the current history id first, then the last two days,
  // oldest first. Anything arriving in between is read again next time and skipped by its Gmail id.
  const profile = await session.call((t) => session.client.getProfile(t));
  const refs: GmailMessageRef[] = [];
  let pageToken: string | null = null;
  do {
    const page: { messages: GmailMessageRef[]; nextPageToken: string | null } = await session.call((t) =>
      session.client.listMessages(t, { q: FALLBACK_QUERY, maxResults: 100, pageToken }),
    );
    refs.push(...page.messages);
    pageToken = page.nextPageToken;
  } while (pageToken && refs.length < FALLBACK_LIMIT);
  const seenIds = new Set<string>();
  for (const ref of refs.slice(0, FALLBACK_LIMIT).reverse()) {
    if (seenIds.has(ref.id)) continue;
    seenIds.add(ref.id);
    tally(await processMessage(db, session, ref, now));
  }
  return { historyId: profile.historyId, result: resultOf(counts, true, refs.length > FALLBACK_LIMIT || Boolean(pageToken)) };
}

/**
 * `more` after a history read: the rest is read next run (the history id saved is where this one stopped).
 * After the two-day fallback it means the older part of the window was never read: the next run starts
 * from the current history id, so it won't come back (docs/known-limits.md, the 200 cap).
 */
function resultOf(counts: Counts, fallback: boolean, more: boolean): PollResult {
  const rest = !more
    ? ""
    : fallback
      ? ` More than ${FALLBACK_LIMIT} emails in the last two days: the older ones weren't read. Check the inbox in Gmail.`
      : " More next minute.";
  const summary =
    counts.seen === 0
      ? "Checked: nothing new."
      : `Checked: ${counts.seen} new; ${counts.onLeads} on leads, ${counts.onReview} on Review, ${counts.passedOver} left alone${counts.setAside ? `, ${counts.setAside} set aside on Review (couldn't be stored)` : ""}.${rest}`;
  return { status: "checked", ...counts, fallback, more, summary };
}

/** History records after `start`, at most `MAX_MESSAGES_PER_RUN` messages; null when Gmail says the id is too old. */
async function readHistory(
  session: ReadSession,
  start: string,
): Promise<{ records: { id: string; messages: GmailMessageRef[] }[]; historyId: string; truncated: boolean } | null> {
  const records: { id: string; messages: GmailMessageRef[] }[] = [];
  let pageToken: string | null = null;
  let historyId = start;
  let messages = 0;
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    let answer;
    try {
      answer = await session.call((t) => session.client.listHistory(t, { startHistoryId: start, pageToken }));
    } catch (error) {
      if (error instanceof GoogleApiError && error.kind === "not_found") return null;
      throw error;
    }
    historyId = answer.historyId;
    for (const record of answer.records) {
      if (messages + record.messages.length > MAX_MESSAGES_PER_RUN && records.length > 0) {
        return { records, historyId, truncated: true };
      }
      records.push(record);
      messages += record.messages.length;
    }
    pageToken = answer.nextPageToken;
    if (!pageToken) return { records, historyId, truncated: false };
  }
  return { records, historyId, truncated: true };
}

// --- One message ------------------------------------------------------------------------

/** What the poll knows of a message from its headers. */
export interface ReceivedHeaders {
  gmailMessageId: string;
  gmailThreadId: string;
  labelIds: string[];
  from: MailAddress;
  replyTo: MailAddress | null;
  to: MailAddress[];
  subject: string;
  rfcMessageId: string | null;
  references: string | null;
  receivedAt: Date;
  headers: Record<string, string>;
}

/** An address as stored: no unstorable control characters in the name or the address (encoded words are decoded after `headerMap`). */
function cleanAddress(address: MailAddress | null): MailAddress | null {
  if (!address) return null;
  const name = address.name === null ? null : storable(address.name).trim() || null;
  return { name, email: storable(address.email) };
}

function readHeaders(message: GmailMessage, now: Date): ReceivedHeaders | null {
  // `headerMap` already drops unstorable control characters from every raw header value.
  const headers = headerMap(message.payload.headers);
  const from = cleanAddress(parseMailbox(headers["from"]));
  if (!from?.email) return null;
  const replyTo = cleanAddress(parseMailbox(headers["reply-to"]));
  const dated = headers["date"] ? Date.parse(headers["date"]) : NaN;
  const ownId = messageIds(headers["message-id"], 1)[0] ?? null;
  const refs = [...messageIds(headers["references"]), ...messageIds(headers["in-reply-to"])];
  return {
    gmailMessageId: storable(message.id),
    gmailThreadId: storable(message.threadId),
    labelIds: message.labelIds,
    from,
    replyTo: replyTo && replyTo.email && replyTo.email !== from.email ? replyTo : null,
    to: [...parseAddressList(headers["to"]), ...parseAddressList(headers["cc"])].map((a) => cleanAddress(a)!).filter((a) => a.email),
    subject: storable(headers["subject"] ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500),
    rfcMessageId: ownId,
    references: refs.length ? [...new Set(refs)].slice(-20).join(" ") : null,
    receivedAt: message.internalDate ? new Date(message.internalDate) : Number.isFinite(dated) ? new Date(dated) : now,
    headers,
  };
}

/** Whether the CRM already has this Gmail message: kept before, or sent by the CRM itself. */
async function alreadyKnown(db: Database, gmailMessageId: string): Promise<boolean> {
  const [kept] = await db.select({ id: receivedEmails.id }).from(receivedEmails).where(eq(receivedEmails.gmailMessageId, gmailMessageId)).limit(1);
  if (kept) return true;
  const [sent] = await db.select({ id: leadEmails.id }).from(leadEmails).where(eq(leadEmails.gmailMessageId, gmailMessageId)).limit(1);
  if (sent) return true;
  const [dock] = await db.select({ id: outreachLog.id }).from(outreachLog).where(eq(outreachLog.gmailMessageId, gmailMessageId)).limit(1);
  return Boolean(dock);
}

export type MatchResult =
  | { kind: "lead"; leadId: string; by: "thread" | "address" }
  | { kind: "review"; candidateLeadIds: string[] };

/** Leads outside Trash among `ids`. */
async function liveLeads(db: Database | Tx, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db
    .select({ id: leads.id })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(inArray(leads.id, ids), isNull(leads.deletedAt), isNull(organizations.deletedAt)));
  return rows.map((r) => r.id);
}

/**
 * Rule 3. A thread on exactly one lead (the CRM started it, or a message in
 * it is already on a lead); else an address on exactly one lead; else
 * Review, with the leads that have the address when there are several.
 */
export async function matchReceived(db: Database | Tx, input: { threadId: string; addresses: string[] }): Promise<MatchResult> {
  const fromSent = await db
    .selectDistinct({ leadId: leadEmails.leadId })
    .from(leadEmails)
    .where(eq(leadEmails.gmailThreadId, input.threadId));
  const fromReceived = await db
    .selectDistinct({ leadId: receivedEmails.leadId })
    .from(receivedEmails)
    .where(and(eq(receivedEmails.gmailThreadId, input.threadId), isNotNull(receivedEmails.leadId)));
  const threadLeads = await liveLeads(db, [...new Set([...fromSent, ...fromReceived].map((r) => r.leadId!).filter(Boolean))]);
  if (threadLeads.length === 1) return { kind: "lead", leadId: threadLeads[0], by: "thread" };

  const addresses = [...new Set(input.addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  if (!addresses.length) return { kind: "review", candidateLeadIds: threadLeads };
  const list = sql.join(addresses.map((a) => sql`${a}`), sql`, `);
  const rows = await db
    .selectDistinct({ id: leads.id })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        or(sql`lower(btrim(${leads.workingEmail})) in (${list})`, sql`lower(btrim(${leads.publishedEmailCandidate})) in (${list})`),
      ),
    )
    .limit(51);
  const ids = rows.map((r) => r.id);
  if (ids.length === 1) return { kind: "lead", leadId: ids[0], by: "address" };
  return { kind: "review", candidateLeadIds: [...new Set([...threadLeads, ...ids])].slice(0, 50) };
}

/**
 * One message, once (see the module comment), and what happens when it fails
 * (rule 2): a failure that is about the connection stops the run as before.
 * Any other failure is counted against the message (`mailbox_failures`) and
 * stops the run without moving its place, so the message is tried again next
 * minute; on the `SET_ASIDE_AFTER`th failed run it is set aside on Review
 * instead and the run goes on. A set-aside message is never tried again; a
 * message stored after earlier failures loses its failure row.
 */
async function processMessage(db: Database, session: ReadSession, ref: GmailMessageRef, now: () => Date): Promise<Outcome> {
  if (await alreadyKnown(db, ref.id)) return "passed";
  const [failing] = await db
    .select({ setAsideAt: mailboxFailures.setAsideAt })
    .from(mailboxFailures)
    .where(eq(mailboxFailures.gmailMessageId, ref.id))
    .limit(1);
  if (failing?.setAsideAt) return "passed";
  const seen: { head: ReceivedHeaders | null } = { head: null };
  try {
    const outcome = await handleMessage(db, session, ref, now, seen);
    if (failing) {
      await db.delete(mailboxFailures).where(and(eq(mailboxFailures.gmailMessageId, ref.id), isNull(mailboxFailures.setAsideAt)));
    }
    return outcome;
  } catch (error) {
    if (aboutTheConnection(error)) throw error;
    const failures = await recordFailure(db, storable(ref.id), error, now());
    console.warn("An email couldn't be stored", error instanceof GoogleApiError ? error.kind : error instanceof Error ? error.name : "error", failures);
    if (failures < SET_ASIDE_AFTER) throw new MessageFailedError(failures, error);
    await setAside(db, ref, seen.head, failures, error, now());
    return "aside";
  }
}

async function handleMessage(
  db: Database,
  session: ReadSession,
  ref: GmailMessageRef,
  now: () => Date,
  seen: { head: ReceivedHeaders | null },
): Promise<Outcome> {
  let meta: GmailMessage;
  try {
    meta = await session.call((t) =>
      session.client.getMessage(t, ref.id, { format: "metadata", metadataHeaders: [...DECISION_HEADERS] }),
    );
  } catch (error) {
    // Deleted (or moved out of reach) since it was listed: nothing to read.
    if (error instanceof GoogleApiError && error.kind === "not_found") return "passed";
    throw error;
  }
  if (meta.labelIds.some((l) => SKIPPED_LABELS.has(l))) return "passed";
  const head = readHeaders(meta, now());
  if (!head) return "passed";
  seen.head = head;
  // Rule 8: what hunza.k (or the CRM) sends is never read as a reply.
  if (head.from.email === SHARED_SENDER_EMAIL) return "passed";

  const match = await matchReceived(db, {
    threadId: head.gmailThreadId,
    addresses: [head.from.email, ...(head.replyTo ? [head.replyTo.email] : [])],
  });
  // Rule 7: mail that is on no lead and isn't a person writing to us leaves nothing behind.
  if (match.kind === "review" && !match.candidateLeadIds.length && automatedReason(head.headers, head.labelIds, head.from)) return "passed";

  // Kept: now, and only now, the whole message.
  let full: GmailMessage;
  try {
    full = await session.call((t) => session.client.getMessage(t, ref.id, { format: "full" }));
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "not_found") return "passed";
    throw error;
  }
  const body = {
    text: ownWords(storable(messageText(full.payload))),
    attachments: attachmentNames(full.payload).map(storable),
    rawSize: full.sizeEstimate,
    // Unit 5.5a (cadences.md 2): an automatic reply, a bounce or bulk mail never pauses a follow-up.
    automatedReason: pauseExemptReason(head.headers, head.from),
  };

  if (match.kind === "lead") {
    const stored = await storeOnLead(db, head, body, match.leadId, match.by);
    if (stored !== "gone") return stored === "stored" ? "lead" : "passed";
    // The lead went to Trash between the match and the write: Review instead.
    return (await storeForReview(db, head, body, [])) === "stored" ? "review" : "passed";
  }
  return (await storeForReview(db, head, body, match.candidateLeadIds)) === "stored" ? "review" : "passed";
}

interface Body {
  text: string;
  attachments: string[];
  rawSize: number | null;
  /** Unit 5.5a: why it is an automated message (it pauses nothing), or null for a person's reply. */
  automatedReason: string | null;
}

function rowValues(head: ReceivedHeaders, body: Body) {
  return {
    gmailMessageId: head.gmailMessageId,
    gmailThreadId: head.gmailThreadId,
    rfcMessageId: head.rfcMessageId,
    references: head.references,
    fromName: head.from.name,
    fromEmail: head.from.email,
    replyToEmail: head.replyTo?.email ?? null,
    toEmails: head.to.map((a) => a.email).join(", ").slice(0, 2000),
    subject: head.subject,
    receivedAt: head.receivedAt,
    bodyText: body.text,
    attachmentNames: body.attachments,
    rawSize: body.rawSize,
    automatedReason: body.automatedReason,
  };
}

/** The sender as the timeline and the bell name them. */
function actorFor(head: { from: MailAddress }): MailboxActor {
  return { system: "mailbox", label: senderLabel(head.from.name, head.from.email).slice(0, 200) };
}

/**
 * Rule 4: the email on the lead's timeline, with the rep's notification, in
 * one transaction. "duplicate": another run stored it first (nothing
 * written); "gone": the lead is in Trash now.
 */
async function storeOnLead(
  db: Database,
  head: ReceivedHeaders,
  body: Body,
  leadId: string,
  matchedBy: "thread" | "address",
): Promise<"stored" | "duplicate" | "gone"> {
  const actor = actorFor(head);
  let applied;
  try {
    applied = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(receivedEmails)
        .values({ ...rowValues(head, body), leadId, matchedBy })
        .onConflictDoNothing({ target: receivedEmails.gmailMessageId })
        .returning({ id: receivedEmails.id });
      if (!row) return null;
      const change = await recordOnLeadInTx(tx, actor, leadId, row.id, receivedEmailNote(head.subject, head.from.name, head.from.email), {
        automated: body.automatedReason !== null,
      });
      return change;
    });
  } catch (error) {
    if (error instanceof NotFoundError) return "gone";
    throw error;
  }
  if (!applied) return "duplicate";
  await publishQuietly(db, actor, leadId, applied);
  return "stored";
}

/**
 * The timeline row (rule 4, by the sender; nothing else about the lead
 * changes, rule 6) and the rep's notification, for a `received_emails` row
 * now on `leadId`. Shared by the poll and attaching from Review.
 *
 * Unit 5.5a (done rule cadences.md 2): a person's reply (`automated` false)
 * pauses the lead's running follow-up in this transaction
 * (`pauseFollowUpForReplyInTx`); the one bell then says "<name> replied,
 * follow-up paused". A reply while the follow-up is already paused writes a
 * row and sends no second bell. An automated message changes nothing here.
 */
export async function recordOnLeadInTx(
  tx: Tx,
  actor: MailboxActor,
  leadId: string,
  receivedId: string,
  note: string,
  { automated = false }: { automated?: boolean } = {},
) {
  const applied = await applyLeadChangeInTx(tx, actor, leadId, (lead) => ({
    set: {},
    history: { kind: "email_received", fromStatus: lead.status, toStatus: lead.status, source: "mailbox", note },
  }));
  await tx
    .update(receivedEmails)
    .set({ historyId: applied.row?.id ?? null, updatedAt: new Date() })
    .where(eq(receivedEmails.id, receivedId));
  const pause = automated ? null : await pauseFollowUpForReplyInTx(tx, { leadId, by: actor.label });
  if (pause) addNotified(applied, pause.notified);
  if (!pause?.alreadyPaused) {
    addNotified(applied, await notifyEmailReplyInTx(tx, { leadId, sender: actor.label, followUpPaused: Boolean(pause?.paused) }));
  }
  // Unit 6.2 (done rule platform.md 6): a reply from the lead, now on the lead (the poll, or attached from Review).
  await webhookReplyReceivedInTx(tx, receivedId);
  return { ...applied, pausedStepOwners: pause?.ownerIds ?? [] };
}

export async function publishQuietly(db: Database, actor: MailboxActor, leadId: string, applied: Awaited<ReturnType<typeof recordOnLeadInTx>>) {
  try {
    await publishAppliedChange(db, actor, leadId, applied);
    // Unit 5.5a: a paused step leaves its owner's Today and bell, and open records show the pause.
    if (applied.pausedStepOwners.length) {
      const [lead] = await db.select({ assignedRepId: leads.assignedRepId }).from(leads).where(eq(leads.id, leadId)).limit(1);
      publishTaskChanged({ leadId, leadAssignedRepId: lead?.assignedRepId ?? null, ownerIds: applied.pausedStepOwners });
    }
  } catch (error) {
    console.error("An email reached the lead's timeline but wasn't published live", error instanceof Error ? error.name : "error");
  }
}

/** Rule 3: an email that matched no single lead, kept for admins on Review (no lead, so nobody is notified). */
async function storeForReview(db: Database, head: ReceivedHeaders, body: Body, candidateLeadIds: string[]): Promise<"stored" | "duplicate"> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(receivedEmails)
      .values({ ...rowValues(head, body), leadId: null, matchedBy: null })
      .onConflictDoNothing({ target: receivedEmails.gmailMessageId })
      .returning({ id: receivedEmails.id });
    if (!row) return "duplicate" as const;
    const details = {
      source: "mailbox",
      receivedId: row.id,
      fromName: head.from.name,
      fromEmail: head.from.email,
      replyToEmail: head.replyTo?.email ?? null,
      subject: head.subject,
      // No text here: it lives on the received_emails row only, so dismissing clears it.
      gmailMessageId: head.gmailMessageId,
      gmailThreadId: head.gmailThreadId,
      receivedAt: head.receivedAt.toISOString(),
      candidateLeadIds,
      candidateCount: candidateLeadIds.length,
    };
    const { ids } = await insertReviewItemsInTx(tx, [{ reason: "email_unmatched", details }], labelActor("Email"));
    await tx.update(receivedEmails).set({ reviewItemId: ids[0], updatedAt: new Date() }).where(eq(receivedEmails.id, row.id));
    // Unit 6.3 (done rule platform.md 7): by `system:mailbox`; the subject and sender, never the text.
    await audit(tx, {
      actor: { system: "mailbox", label: head.from.email },
      action: "received_email.stored",
      target: { type: "received_email", id: row.id, label: head.subject ?? "(no subject)" },
      details: { from: head.from.email, candidateCount: candidateLeadIds.length, reviewItemId: ids[0] ?? null },
    });
    return "stored" as const;
  });
}
