import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  instantlyWebhookEvents,
  instantlyWebhooks,
  leadCampaigns,
  leadStatusHistory,
  leads,
  organizations,
  reviewItems,
} from "@/db/schema";
import {
  INSTANTLY_STATUS_RANK,
  instantlyEventRule,
  isStopReply,
  moveStatus,
  timelineLine,
  type InstantlyEventRule,
  type InstantlyEventText,
} from "@/lib/instantly-events";
import { clearStaleAgreedTime } from "@/lib/meetings";
import { statusLabel } from "@/lib/statuses";
import { formatEasternMoment } from "@/lib/time";
import { audit } from "./audit";
import { instantlyClientFromEnv, type InstantlyClient, type InstantlyLead } from "./instantly-api";
import { queueRemovalsForAddress, readRepliesBeforeLeaving, recordCampaignsLeft } from "./outreach-removals";
import { fetchThreadForDelivery, type ThreadRequest, type WebhookReply } from "./instantly-replies";
import { addNotified, applyLeadChangeInTx, INSTANTLY_ACTOR, publishAppliedChange, type AppliedLeadChange, type Tx } from "./leads";
import { publishTaskChanged } from "./events";
import { insertReviewItemsInTx, labelActor, notifyEmailReplyInTx } from "./notifications";
import { pauseFollowUpForReplyInTx } from "./track-pause";

/**
 * Instantly.ai's webhook (unit 2.7; done rules instantly.md 2–5 and 7;
 * docs/architecture.md, "Instantly").
 *
 * Instantly posts one delivery per email event to `POST /api/instantly/webhook`
 * (the route only reads the body, at most 4 MB). This module does the rest:
 *
 * 1. Verify. Instantly doesn't sign deliveries (its create-webhook schema has
 *    no signature or secret field; checked 2026-12-20). So the CRM creates its
 *    subscription with a long random secret in a custom header Instantly sends
 *    with every delivery (`headers: { Authorization: "Bearer <secret>" }`,
 *    src/server/instantly-settings.ts), stores only its SHA-256
 *    (`instantly_webhooks.secretHash`), and refuses (401) any delivery whose
 *    bearer secret isn't that of a subscription still connected.
 * 2. Log. Every delivery gets an `instantly_webhook_events` row: `refused`
 *    (no or wrong secret, too large, not JSON), `ignored` (a repeat, an event
 *    type the CRM doesn't handle, no lead email), `processed`, or `error`.
 * 3. Once only. Instantly's payloads carry no event id, so the row's
 *    `dedupeKey` is a hash of the event type, lead email, campaign id, the
 *    event's timestamp and the step and variant; it is unique and written in
 *    the processing transaction, so a repeat waits for the first and is
 *    logged as `ignored` with nothing done again.
 * 4. Match by email address, ignoring case and spaces, against each lead's
 *    working email and published email (leads and organizations outside
 *    Trash). Every matching lead gets the event; none → a Review item
 *    `instantly_unmatched` (no lead, so admins only), one open item per address.
 * 5. Apply (src/lib/instantly-events.ts) through `applyLeadChangeInTx` as
 *    `INSTANTLY_ACTOR`: one timeline entry per event, the status moved by the
 *    mapping only forward, never to New, never away from Do not call; an
 *    unsubscribe or a "stop" reply sets do not email; a bounce adds a Review
 *    item `email_bounced` on the lead and changes nothing else. Do not call
 *    and the outreach blocks are never touched.
 * 6. After the commit: `lead.changed` for each lead (open screens update with
 *    no refresh), and, for an unsubscribe or a "stop" reply, the address is
 *    removed from Instantly's campaigns (`removeFromInstantlyCampaigns`),
 *    after the answer has gone back, best effort, retried once, recorded on
 *    the log row; a failure never reaches the webhook's answer.
 * 7. Unit 2.9: after a reply or an auto-reply, also after the answer, the
 *    conversation is read from Instantly and stored for the matched leads
 *    (`fetchThread`, src/server/instantly-replies.ts), before any campaign
 *    removal; the result goes on the log row (`threadFetch`), never thrown.
 *
 * Nothing here emails anyone.
 */

type Json = Record<string, unknown>;

export interface HeaderReader {
  get(name: string): string | null;
}

export interface InstantlyLog {
  info?(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

/** Room for a long reply's HTML; Instantly's events are a few KB. Same cap as JustCall's webhook. */
export const INSTANTLY_WEBHOOK_MAX_BYTES = 4_000_000;
/** Refused deliveries logged per minute on one server instance; the rest are only counted. */
export const INSTANTLY_REFUSED_LOG_PER_MINUTE = 60;
const NOTE_MAX = 2000;
const MATCH_LIMIT = 50;
const PAYLOAD_KEEP_BYTES = 200_000;

export function hashInstantlySecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** The bearer secret of a delivery, or null. */
export function readBearerSecret(headers: HeaderReader): string | null {
  const value = headers.get("authorization")?.trim() ?? "";
  const match = /^Bearer\s+(\S{20,512})$/i.exec(value);
  return match ? match[1] : null;
}

// --- Reading Instantly's payload ---------------------------------------------------

/** What one delivery says, as the CRM reads it (https://developer.instantly.ai/guides/webhook-events.md). */
export interface InstantlyEvent {
  eventType: string | null;
  /** `timestamp` as sent. */
  timestamp: string | null;
  eventAt: Date | null;
  /** `lead_email`, lower case and trimmed; null when missing or not an address. */
  leadEmail: string | null;
  campaignId: string | null;
  campaignName: string | null;
  step: number | null;
  variant: number | null;
  text: InstantlyEventText;
}

function str(value: unknown, max = 2000): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function normalizeEmail(value: unknown): string | null {
  const text = str(value, 320)?.toLowerCase();
  if (!text || !/^[^\s@]+@[^\s@]+$/.test(text)) return null;
  return text;
}

export function readInstantlyEvent(payload: Json): InstantlyEvent {
  const timestamp = str(payload.timestamp, 100);
  const parsed = timestamp ? new Date(/^\d{10}$/.test(timestamp) ? Number(timestamp) * 1000 : timestamp) : null;
  return {
    eventType: str(payload.event_type, 200)?.toLowerCase() ?? null,
    timestamp,
    eventAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
    leadEmail: normalizeEmail(payload.lead_email),
    campaignId: str(payload.campaign_id, 100),
    campaignName: str(payload.campaign_name, 300),
    step: int(payload.step),
    variant: int(payload.variant),
    text: {
      subject: str(payload.email_subject, 500) ?? str(payload.reply_subject, 500),
      replySnippet: str(payload.reply_text_snippet, 4000),
      replyText: str(payload.reply_text, 20_000),
      bounceType: str(payload.bounce_type, 40),
      bounceReason: str(payload.bounce_reason, 300),
      campaignName: str(payload.campaign_name, 300),
      step: int(payload.step),
      variant: int(payload.variant),
    },
  };
}

/**
 * The repeat check: Instantly's payloads have no event id, so an event is
 * the same one when its type, lead email, campaign, own timestamp, step and
 * variant are. Without a timestamp (Instantly always sends one) the whole
 * body is hashed instead.
 */
export function instantlyDedupeKey(event: InstantlyEvent, rawBody: string): string {
  const parts = event.timestamp
    ? [event.eventType, event.leadEmail, event.campaignId, event.timestamp, event.step, event.variant]
    : ["body", rawBody];
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
}

/** The payload as stored: very large HTML bodies are dropped (the text stays). */
function storedPayload(payload: Json, rawBody: string): Json {
  if (rawBody.length <= PAYLOAD_KEEP_BYTES) return payload;
  const { reply_html: _r, email_html: _e, ...rest } = payload;
  void _r;
  void _e;
  // The plain texts are kept, cut to 20,000 characters each.
  for (const key of ["reply_text", "email_text"]) {
    const value = rest[key];
    if (typeof value === "string" && value.length > 20_000) rest[key] = `${value.slice(0, 20_000)}…`;
  }
  return { ...rest, _trimmed: "reply_html and email_html left out, texts cut to 20,000 characters (too large)" };
}

// --- The request ---------------------------------------------------------------------

export interface InstantlyWebhookResult {
  status: number;
  body: Record<string, unknown>;
  /**
   * Work to run after the answer has been sent (the route passes it to
   * `after()`): removing an unsubscribed address from Instantly's campaigns.
   * Never throws.
   */
  followUp?: () => Promise<void>;
  /**
   * Unit 2.9, after a reply or an auto-reply: reading the conversation from
   * Instantly and storing it for the matched leads, after the answer (the
   * route runs it before `followUp`). Never throws.
   */
  fetchThread?: () => Promise<void>;
}

interface Options {
  db?: () => Promise<Database>;
  now?: Date;
  log?: InstantlyLog;
  /** The API client for the follow-up; null when INSTANTLY_API_KEY isn't set. */
  client?: () => InstantlyClient | null;
  sleep?: (ms: number) => Promise<void>;
}

let refusedWindow = { start: 0, logged: 0, skipped: 0 };

/** Forgets the refused-delivery log counter (tests). */
export function resetInstantlyLimits(): void {
  refusedWindow = { start: 0, logged: 0, skipped: 0 };
}

/**
 * One delivery to `POST /api/instantly/webhook`. `body` is null when it was
 * larger than `INSTANTLY_WEBHOOK_MAX_BYTES` (not read further).
 *
 * - 401 no or wrong secret (checked before the body is read), 413 too
 *   large, 400 not JSON: refused, logged.
 * - 200 for a repeat, an event the CRM doesn't handle or one with no lead
 *   email (logged as ignored), and after processing.
 * - 500 if processing failed: nothing was saved but an `error` row, and
 *   Instantly's retry runs it again.
 */
export async function handleInstantlyWebhook(
  request: {
    /**
     * The body, or a function that reads it (the route's): it is called only
     * once the secret has been checked, so an unauthenticated caller can't
     * make the server read 4 MB. Null (or a reader answering null): larger
     * than INSTANTLY_WEBHOOK_MAX_BYTES.
     */
    body: string | null | (() => Promise<{ body: string | null; bytes: number }>);
    headers: HeaderReader;
    bodyBytes: number;
  },
  { db = getDb, now = new Date(), log = console, client = () => instantlyClientFromEnv(), sleep }: Options = {},
): Promise<InstantlyWebhookResult> {
  const database = await db();
  let bodyBytes = request.bodyBytes;
  const refuse = async (httpStatus: number, error: string, detail: string): Promise<InstantlyWebhookResult> => {
    log.warn(`Instantly webhook: refused a delivery (${detail}).`);
    await logRefused(database, { httpStatus, detail, bodyBytes, now }, log);
    return { status: httpStatus, body: { ok: false, error } };
  };

  const secret = readBearerSecret(request.headers);
  if (!secret) return refuse(401, "unauthorized", "no webhook secret");
  const [subscription] = await database
    .select({ id: instantlyWebhooks.id })
    .from(instantlyWebhooks)
    .where(and(eq(instantlyWebhooks.secretHash, hashInstantlySecret(secret)), isNull(instantlyWebhooks.removedAt)))
    .limit(1);
  if (!subscription) return refuse(401, "unauthorized", "the webhook secret isn't one of a connected subscription");

  let body: string | null;
  if (typeof request.body === "function") {
    const read = await request.body();
    body = read.body;
    bodyBytes = read.bytes;
  } else {
    body = request.body;
  }
  if (body === null) {
    return refuse(413, "too_large", `body larger than ${INSTANTLY_WEBHOOK_MAX_BYTES / 1_000_000} MB`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return refuse(400, "not_json", "the body isn't JSON");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return refuse(400, "not_json", "the body isn't a JSON object");
  }

  try {
    const result = await processInstantlyEvent(database, payload as Json, { rawBody: body, bodyBytes, log });
    const removal = result.removeEmail;
    const thread = result.thread;
    return {
      status: 200,
      body: { ok: true, outcome: result.outcome, detail: result.detail },
      ...(removal && result.logId
        ? { followUp: () => removeFromInstantlyCampaigns(database, client(), removal, result.logId!, { log, sleep }) }
        : {}),
      ...(thread
        ? {
            fetchThread: async () => {
              await fetchThreadForDelivery(database, client(), thread, { log });
            },
          }
        : {}),
    };
  } catch (error) {
    const type = str((payload as Json).event_type, 200) ?? "an event";
    log.error(`Instantly webhook: processing ${type} failed; nothing was saved.`, error);
    try {
      await database.insert(instantlyWebhookEvents).values({
        eventType: str((payload as Json).event_type, 200),
        leadEmail: normalizeEmail((payload as Json).lead_email),
        outcome: "error",
        httpStatus: 500,
        detail: `Processing failed (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}); nothing was saved. Instantly's retry runs it again.`,
        bodyBytes,
      });
    } catch (logError) {
      log.error("Instantly webhook: the failure couldn't be logged either.", logError);
    }
    return { status: 500, body: { ok: false, error: "processing_failed" } };
  }
}

async function logRefused(
  db: Database,
  row: { httpStatus: number; detail: string; bodyBytes: number; now: Date },
  log: InstantlyLog,
): Promise<void> {
  // A flood of refused requests can't fill the table: at most 60 rows a
  // minute per instance; the rest are counted into the next row's detail.
  const t = row.now.getTime();
  if (t - refusedWindow.start >= 60_000) refusedWindow = { start: t, logged: 0, skipped: refusedWindow.skipped };
  if (refusedWindow.logged >= INSTANTLY_REFUSED_LOG_PER_MINUTE) {
    refusedWindow.skipped++;
    return;
  }
  refusedWindow.logged++;
  const skipped = refusedWindow.skipped;
  refusedWindow.skipped = 0;
  try {
    await db.insert(instantlyWebhookEvents).values({
      outcome: "refused",
      httpStatus: row.httpStatus,
      detail: skipped ? `${row.detail} (and ${skipped} more refused, not logged one by one)` : row.detail,
      bodyBytes: row.bodyBytes,
    });
  } catch (error) {
    log.error("Instantly webhook: a refused delivery couldn't be logged.", error);
  }
}

// --- Processing ------------------------------------------------------------------------

export interface InstantlyProcessResult {
  outcome: "processed" | "ignored";
  detail: string;
  logId: string | null;
  /** The address to remove from Instantly's campaigns after the answer, if any. */
  removeEmail: string | null;
  /** Unit 2.9: the conversation to read from Instantly after the answer (a reply that matched leads), if any. */
  thread: ThreadRequest | null;
}

/** The reply as the delivery carries it (unit 2.9), for when Instantly's own copy can't be read. */
function webhookReply(payload: Json, event: InstantlyEvent, rule: InstantlyEventRule): WebhookReply {
  const emailId = str(payload.email_id, 100);
  const html = typeof payload.reply_html === "string" && payload.reply_html.length <= PAYLOAD_KEEP_BYTES ? payload.reply_html : null;
  return {
    emailId: emailId && /^[0-9a-f-]{8,64}$/i.test(emailId) ? emailId : null,
    mailbox: normalizeEmail(payload.email_account) ?? null,
    subject: str(payload.reply_subject, 1000) ?? str(payload.email_subject, 1000),
    text: event.text.replyText ?? event.text.replySnippet ?? null,
    html,
    autoReply: rule.kind === "auto_reply",
    at: event.eventAt ?? new Date(),
  };
}

type Applied = { leadId: string; outcome: AppliedLeadChange };
/** Unit 5.5a: a lead whose follow-up a reply paused, and the paused step's owners (published after the commit). */
type Paused = { leadId: string; ownerIds: string[] };

/**
 * Applies one authenticated delivery, once. Exported for tests; the route
 * goes through `handleInstantlyWebhook`.
 */
export async function processInstantlyEvent(
  db: Database,
  payload: Json,
  { rawBody, bodyBytes = Buffer.byteLength(rawBody), log = console }: { rawBody: string; bodyBytes?: number; log?: InstantlyLog },
): Promise<InstantlyProcessResult> {
  const event = readInstantlyEvent(payload);
  const rule = instantlyEventRule(event.eventType);
  const dedupeKey = instantlyDedupeKey(event, rawBody);
  const base = {
    eventType: event.eventType,
    leadEmail: event.leadEmail,
    campaignId: event.campaignId,
    campaignName: event.campaignName,
    eventAt: event.eventAt,
    httpStatus: 200,
    payload: storedPayload(payload, rawBody),
    bodyBytes,
  };

  const done = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(instantlyWebhookEvents)
      .values({ ...base, dedupeKey, outcome: "processed", detail: "Processing." })
      .onConflictDoNothing({ target: instantlyWebhookEvents.dedupeKey })
      .returning({ id: instantlyWebhookEvents.id });
    if (!row) {
      const detail = "A repeat of an event already handled; nothing was done again.";
      const [repeat] = await tx
        .insert(instantlyWebhookEvents)
        .values({ ...base, payload: null, outcome: "ignored", detail })
        .returning({ id: instantlyWebhookEvents.id });
      return {
        outcome: "ignored" as const,
        detail,
        logId: repeat.id,
        applied: [] as Applied[],
        paused: [] as Paused[],
        removeEmail: null,
        thread: null,
      };
    }
    const finish = async (
      outcome: "processed" | "ignored",
      detail: string,
      extra: {
        leadIds?: string[];
        reviewItemId?: string | null;
        applied?: Applied[];
        paused?: Paused[];
        removeEmail?: string | null;
        thread?: ThreadRequest | null;
      } = {},
    ) => {
      await tx
        .update(instantlyWebhookEvents)
        .set({
          outcome,
          detail,
          leadIds: extra.leadIds ?? [],
          reviewItemId: extra.reviewItemId ?? null,
          updatedAt: new Date(),
        })
        .where(eq(instantlyWebhookEvents.id, row.id));
      return {
        outcome,
        detail,
        logId: row.id,
        applied: extra.applied ?? [],
        paused: extra.paused ?? [],
        removeEmail: extra.removeEmail ?? null,
        thread: extra.thread ?? null,
      };
    };

    if (!event.eventType) return finish("ignored", "The delivery has no event_type.");
    if (!rule) return finish("ignored", `The event type "${event.eventType}" isn't one the CRM handles.`);
    if (!event.leadEmail) return finish("ignored", `The ${event.eventType} event has no usable lead_email.`);

    const stopReply = rule.kind === "reply" && isStopReply(event.text.replyText ?? event.text.replySnippet);
    const marksDoNotEmail = rule.doNotEmail || stopReply;
    const removeEmail = marksDoNotEmail ? event.leadEmail : null;
    const dneReason = stopReply ? "replied “stop”" : "unsubscribed";
    const dneAt = event.eventAt ?? new Date();

    // Leads in Trash get the do-not-email mark too, so restoring one can't
    // bring back an address that asked to stop (done rule instantly.md 4).
    const trashedMarked = marksDoNotEmail
      ? await markLeadsDoNotEmailDirectly(tx, event, rule, dneReason, dneAt, { trash: true })
      : [];
    let trashedNote = trashedMarked.length ? `; marked do not email on ${trashedMarked.length} lead(s) in Trash` : "";

    const found = await matchLeadsByEmail(tx, event.leadEmail);
    const overCap = found.length > MATCH_LIMIT;
    const matched = overCap ? found.slice(0, MATCH_LIMIT) : found;
    if (overCap) {
      log.warn(`Instantly webhook: more than ${MATCH_LIMIT} leads have ${event.leadEmail}; only the first ${MATCH_LIMIT} got the event.`);
      if (marksDoNotEmail) {
        // The mark itself never depends on the cap.
        const beyond = await markLeadsDoNotEmailDirectly(tx, event, rule, dneReason, dneAt, {
          beyondCap: matched.map((l) => l.id),
        });
        trashedMarked.push(...beyond);
        if (beyond.length) trashedNote += `; marked do not email on ${beyond.length} more lead(s) past the first ${MATCH_LIMIT}`;
      }
    }
    if (!matched.length) {
      if (trashedMarked.length) {
        return finish("processed", `${event.eventType} for ${event.leadEmail}: matched only leads in Trash${trashedNote}.`, {
          leadIds: trashedMarked,
          removeEmail,
        });
      }
      const itemId = await unmatchedReviewItem(tx, event, rule, row.id, marksDoNotEmail);
      return finish("processed", `${event.eventType} for ${event.leadEmail}: matched no lead; on Review.`, {
        reviewItemId: itemId,
        removeEmail,
      });
    }

    const applied: Applied[] = [];
    const paused: Paused[] = [];
    const notes: string[] = [];
    let reviewItemId: string | null = null;
    // In id order (matchLeadsByEmail sorts), so two events for one address can't deadlock.
    for (const lead of matched) {
      let replier: string = event.leadEmail;
      const outcome = await applyLeadChangeInTx(tx, INSTANTLY_ACTOR, lead.id, (current) => {
        replier = current.personName?.trim() || event.leadEmail!;
        const target = stopReply ? null : rule.status;
        const moves = moveStatus(current.status, target);
        const lines = [timelineLine(rule, event.text)];
        if (marksDoNotEmail) {
          lines.push(
            current.doNotEmail
              ? "Already marked do not email."
              : "Marked do not email: the CRM won't email them or add them to a campaign. Instantly is asked to remove them from every campaign.",
          );
        }
        if (target && !moves && current.status !== target) {
          lines.push(
            current.status === "do_not_call"
              ? "The status stays Do not call: Instantly never changes it."
              : INSTANTLY_STATUS_RANK[current.status] === INSTANTLY_STATUS_RANK[target as keyof typeof INSTANTLY_STATUS_RANK]
                ? `The status stays ${statusLabel(current.status)}: it is as far along as ${statusLabel(target)}, and Instantly only moves a lead forward.`
                : `The status stays ${statusLabel(current.status)}: Instantly never moves a lead backwards.`,
          );
        }
        if (target && current.status === target) lines.push(`The status is already ${statusLabel(target)}.`);
        if (rule.bounce) lines.push("On Review as a bounced address. Nothing was cleared or changed.");
        if (current.doNotCall) lines.push("This lead is do not call: the CRM won't call, text, email or export it.");
        // Run 3 (R04): Instantly's "meeting booked" carries no meeting time, so an agreed time left from before isn't the meeting's.
        const stale = moves && target ? clearStaleAgreedTime(target, current.agreedTime) : { set: {}, line: null };
        if (stale.line) lines.push(stale.line);
        const note = clip(lines.join("\n"));
        const dne =
          marksDoNotEmail && !current.doNotEmail
            ? {
                doNotEmail: true,
                doNotEmailReason: dneReason,
                doNotEmailAt: dneAt,
                doNotEmailById: null,
              }
            : {};
        notes.push(
          `lead ${lead.id}: ${moves ? `${current.status} -> ${target}` : "timeline entry"}${dne.doNotEmail ? ", do not email set" : ""}`,
        );
        return moves
          ? {
              set: { ...dne, ...stale.set, status: target! },
              history: { kind: "status_change", fromStatus: current.status, toStatus: target!, source: "instantly", note },
            }
          : {
              set: dne,
              history: { kind: "instantly_event", fromStatus: current.status, toStatus: current.status, source: "instantly", note },
            };
      });
      if (outcome.row) applied.push({ leadId: lead.id, outcome });
      // Unit 5.5a (done rule cadences.md 2): a person's reply (never `auto_reply_received`) pauses the lead's running
      // follow-up, with one bell, "<name> replied, follow-up paused". Instantly sends no bell for a reply otherwise.
      if (rule.kind === "reply") {
        const pause = await pauseFollowUpForReplyInTx(tx, { leadId: lead.id, by: replier });
        addNotified(outcome, pause.notified);
        if (pause.paused) {
          addNotified(outcome, await notifyEmailReplyInTx(tx, { leadId: lead.id, sender: replier, followUpPaused: true }));
          if (!outcome.row) applied.push({ leadId: lead.id, outcome });
          notes.push(`lead ${lead.id}: follow-up paused`);
        } else if (pause.alreadyPaused) {
          notes.push(`lead ${lead.id}: follow-up already paused`);
        }
        if (pause.ownerIds.length) paused.push({ leadId: lead.id, ownerIds: pause.ownerIds });
      }
      if (rule.bounce) {
        const item = await bouncedReviewItem(tx, lead, event, row.id);
        if (item) {
          reviewItemId ??= item.id;
          notes.push(`lead ${lead.id}: bounce on Review`);
          // Unit 3.2a: published with the lead's change after the commit (`publishAppliedChange`).
          if (item.notified.length) {
            addNotified(outcome, item.notified);
            if (!outcome.row) applied.push({ leadId: lead.id, outcome });
          }
        }
      }
    }
    // Said first, so the clip at 2,000 characters never cuts it off.
    const capNote = overCap ? `more than ${MATCH_LIMIT} leads have this address, only the first ${MATCH_LIMIT} got it; ` : "";
    const directNote = trashedNote ? `${trashedNote.slice(2)}; ` : "";
    // Unit 2.9: a reply's conversation is read from Instantly after the answer, for the leads it reached.
    const thread: ThreadRequest | null =
      rule.kind === "reply" || rule.kind === "auto_reply"
        ? {
            leadIds: matched.map((l) => l.id),
            address: event.leadEmail,
            campaignId: event.campaignId,
            campaignName: event.campaignName,
            webhookEventId: row.id,
            fallback: webhookReply(payload, event, rule),
          }
        : null;
    return finish("processed", clip(`${event.eventType} for ${event.leadEmail}: ${capNote}${directNote}${notes.join("; ")}.`), {
      leadIds: [...matched.map((l) => l.id), ...trashedMarked],
      reviewItemId,
      applied,
      paused,
      removeEmail,
      thread,
    });
  });

  // After the commit, as every other writer does: open screens update now.
  for (const { leadId, outcome } of done.applied) {
    try {
      await publishAppliedChange(db, INSTANTLY_ACTOR, leadId, outcome);
    } catch (error) {
      // Saved; only the live update failed. Screens catch up on their next refresh.
      log.error(`Instantly webhook: the change to lead ${leadId} was saved but couldn't be published live.`, error);
    }
  }
  // Unit 5.5a: a paused step leaves its owner's Today and bell; open records show the pause.
  for (const { leadId, ownerIds } of done.paused) {
    try {
      const [lead] = await db.select({ assignedRepId: leads.assignedRepId }).from(leads).where(eq(leads.id, leadId)).limit(1);
      publishTaskChanged({ leadId, leadAssignedRepId: lead?.assignedRepId ?? null, ownerIds });
    } catch (error) {
      log.error(`Instantly webhook: the paused follow-up on lead ${leadId} was saved but couldn't be published live.`, error);
    }
  }
  return { outcome: done.outcome, detail: done.detail, logId: done.logId, removeEmail: done.removeEmail, thread: done.thread };
}

/**
 * An unsubscribe or a "stop" reply, for the leads with the address that
 * don't go through `applyLeadChangeInTx`: the mark is set on them directly,
 * with a timeline row saying so, and no live event. Sticky like any other
 * mark: leads already marked are left as they are.
 *
 * - `{ trash: true }`: leads in Trash (the lead or its organization deleted;
 *   `applyLeadChangeInTx` refuses them), so restoring one can't bring the
 *   address back. No screen shows them.
 * - `{ beyondCap: ids }`: leads outside Trash past the first 50 (the ids that
 *   did get the event), so the mark never depends on how many share the
 *   address. Their screens catch up on the next refresh.
 */
async function markLeadsDoNotEmailDirectly(
  tx: Tx,
  event: InstantlyEvent,
  rule: InstantlyEventRule,
  reason: string,
  at: Date,
  scope: { trash: true } | { beyondCap: string[] },
): Promise<string[]> {
  const email = event.leadEmail!;
  const inTrash = or(
    sql`${leads.deletedAt} is not null`,
    sql`${leads.organizationId} in (select ${organizations.id} from ${organizations} where ${organizations.deletedAt} is not null)`,
  );
  const which =
    "trash" in scope
      ? inTrash
      : and(
          isNull(leads.deletedAt),
          sql`${leads.organizationId} not in (select ${organizations.id} from ${organizations} where ${organizations.deletedAt} is not null)`,
          scope.beyondCap.length ? notInArray(leads.id, scope.beyondCap) : undefined,
        );
  const marked = await tx
    .update(leads)
    .set({
      doNotEmail: true,
      doNotEmailReason: reason,
      doNotEmailAt: at,
      doNotEmailById: null,
      version: sql`${leads.version} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(leads.doNotEmail, false),
        or(
          sql`lower(btrim(${leads.workingEmail})) = ${email}`,
          sql`lower(btrim(${leads.publishedEmailCandidate})) = ${email}`,
        ),
        which,
      ),
    )
    .returning({ id: leads.id, status: leads.status, organizationId: leads.organizationId });
  if (!marked.length) return [];
  const why =
    "trash" in scope
      ? "Marked do not email while in Trash: the CRM won't email them or add them to a campaign."
      : `Marked do not email: the CRM won't email them or add them to a campaign. (More than ${MATCH_LIMIT} leads have this address, so this one got only the mark.)`;
  const note = clip([timelineLine(rule, event.text), why].join("\n"));
  await tx.insert(leadStatusHistory).values(
    marked.map((m) => ({
      leadId: m.id,
      kind: "instantly_event" as const,
      fromStatus: m.status,
      toStatus: m.status,
      source: "instantly" as const,
      actorLabel: "Instantly",
      changedById: null,
      note,
    })),
  );
  // Unit 6.3 (done rule platform.md 7): one row per lead marked, by `system:instantly`.
  const names = await tx
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, [...new Set(marked.map((m) => m.organizationId))]));
  await audit(
    tx,
    marked.map((m) => ({
      actor: { system: "instantly" },
      action: "lead.do_not_email_marked" as const,
      target: { type: "lead" as const, id: m.id, label: names.find((n) => n.id === m.organizationId)?.name ?? "" },
      before: { doNotEmail: false },
      after: { doNotEmail: true, doNotEmailReason: reason },
      // Not the timeline note: it quotes the reply (an email body is never stored in the log).
      details: { organizationId: m.organizationId, event: event.eventType ?? null },
    })),
  );
  return marked.map((m) => m.id);
}

/** Leads (outside Trash) whose working or published email is this address, by id, at most 51 (one more than the cap, to tell). */
async function matchLeadsByEmail(tx: Tx, email: string): Promise<{ id: string; organizationId: string; phone: string | null }[]> {
  return tx
    .select({ id: leads.id, organizationId: leads.organizationId, phone: leads.phone })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        or(
          sql`lower(btrim(${leads.workingEmail})) = ${email}`,
          sql`lower(btrim(${leads.publishedEmailCandidate})) = ${email}`,
        ),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
      ),
    )
    .orderBy(asc(leads.id))
    .limit(MATCH_LIMIT + 1);
}

function eventWhen(event: InstantlyEvent): string {
  return formatEasternMoment((event.eventAt ?? new Date()).toISOString());
}

/**
 * An event for an address no lead has: one open Review item per address
 * (`instantly_unmatched`, no lead, so admins only), updated by later events
 * for the same address rather than repeated.
 */
async function unmatchedReviewItem(
  tx: Tx,
  event: InstantlyEvent,
  rule: InstantlyEventRule,
  logId: string,
  unsubscribed: boolean,
): Promise<string> {
  const email = event.leadEmail!;
  // Two events for one unknown address at once make one item, not two.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`properlypr:instantly-unmatched:${email}`}))`);
  const [open] = await tx
    .select({ id: reviewItems.id, details: reviewItems.details })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.reason, "instantly_unmatched"),
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.details} ->> 'email' = ${email}`,
      ),
    )
    .for("update")
    .limit(1);
  const campaign = event.campaignName ? ` (campaign ${event.campaignName})` : "";
  const at = (event.eventAt ?? new Date()).toISOString();
  const count = Number(open?.details?.eventCount ?? 0) + 1;
  const firstAt = typeof open?.details?.firstAt === "string" ? open.details.firstAt : at;
  const unsubscribedEver = unsubscribed || open?.details?.unsubscribed === true;
  const note = [
    `Instantly: ${rule.label} for ${email}${campaign}, ${eventWhen(event)}.`,
    count > 1 ? `${count} events for this address so far.` : null,
    "No organization outside Trash has this address as its working or published email. Add it to the right organization's record (or restore it from Trash), then mark this resolved.",
    unsubscribedEver ? "They unsubscribed: Instantly is asked to remove them from every campaign." : null,
  ]
    .filter(Boolean)
    .join(" ");
  const details = {
    source: "instantly",
    email,
    eventType: event.eventType,
    eventLabel: rule.label,
    campaignId: event.campaignId,
    campaignName: event.campaignName,
    at,
    firstAt,
    eventCount: count,
    eventLogId: logId,
    unsubscribed: unsubscribedEver,
    note,
  };
  if (open) {
    await tx.update(reviewItems).set({ details, updatedAt: new Date() }).where(eq(reviewItems.id, open.id));
    return open.id;
  }
  const [item] = await tx.insert(reviewItems).values({ reason: "instantly_unmatched", details }).returning({ id: reviewItems.id });
  return item.id;
}

/**
 * A bounce (done rule instantly.md 5): a Review item "email bounced" on the
 * lead so a person fixes the address. Nothing is cleared or deleted. One open
 * item per lead and address.
 */
async function bouncedReviewItem(
  tx: Tx,
  lead: { id: string; organizationId: string },
  event: InstantlyEvent,
  logId: string,
): Promise<{ id: string; notified: string[] } | null> {
  const email = event.leadEmail!;
  const [open] = await tx
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.leadId, lead.id),
        eq(reviewItems.reason, "email_bounced"),
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.details} ->> 'email' = ${email}`,
      ),
    )
    .limit(1);
  if (open) return null;
  const type = event.text.bounceType && event.text.bounceType !== "unknown" ? ` (${event.text.bounceType} bounce)` : "";
  const reason = event.text.bounceReason ? `: ${event.text.bounceReason}` : "";
  const campaign = event.campaignName ? ` from campaign ${event.campaignName}` : "";
  // Unit 3.2a (done rule notifications.md 1(b)): the lead's rep is told.
  const { ids, notified } = await insertReviewItemsInTx(
    tx,
    [
      {
        organizationId: lead.organizationId,
        leadId: lead.id,
        reason: "email_bounced",
        details: {
          source: "instantly",
          email,
          bounceType: event.text.bounceType ?? null,
          bounceReason: event.text.bounceReason ?? null,
          campaignId: event.campaignId,
          campaignName: event.campaignName,
          at: (event.eventAt ?? new Date()).toISOString(),
          eventLogId: logId,
          note: `Instantly couldn't deliver an email${campaign} to ${email}${type}${reason}, ${eventWhen(event)}. Fix the email on the organization's record, then mark this resolved. Nothing was cleared or changed.`,
        },
      },
    ],
    labelActor("Instantly"),
  );
  return { id: ids[0], notified };
}

function clip(note: string): string {
  return note.length <= NOTE_MAX ? note : `${note.slice(0, NOTE_MAX - 1)}…`;
}

// --- Removing an unsubscribed address from Instantly's campaigns ---------------------

/**
 * Done rule instantly.md 4, "removed from every campaign": deletes every
 * Instantly lead with this address that is in a campaign
 * (`POST /leads/list` with `contacts`, then `DELETE /leads/{id}`; leads only
 * in a list aren't being emailed and are left). Instantly stops sending to an
 * address that unsubscribed by itself; this is belt and braces. Best effort:
 * tried, then once more after a pause, and the result is recorded on the
 * event's log row (`campaignRemoval`). Never throws.
 */
export async function removeFromInstantlyCampaigns(
  db: Database,
  client: InstantlyClient | null,
  email: string,
  logId: string,
  { log = console, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) }: { log?: InstantlyLog; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const record = async (result: Record<string, unknown>) => {
    try {
      await db
        .update(instantlyWebhookEvents)
        .set({ campaignRemoval: { ...result, at: new Date().toISOString() }, updatedAt: new Date() })
        .where(eq(instantlyWebhookEvents.id, logId));
    } catch (error) {
      log.error("Instantly: the campaign removal's result couldn't be recorded.", error);
    }
  };
  // Unit 2.12: the leads this event marked do not email. Any campaign they are
  // still in afterwards (with this address, if this failed, or with another one)
  // gets a removal of its own: retried, shown on the record, failed → Review.
  const queueTheRest = async () => {
    let leadIds: string[] = [];
    try {
      const [row] = await db
        .select({ leadIds: instantlyWebhookEvents.leadIds })
        .from(instantlyWebhookEvents)
        .where(eq(instantlyWebhookEvents.id, logId))
        .limit(1);
      leadIds = row?.leadIds ?? [];
    } catch (error) {
      log.error("Instantly: the unsubscribed leads couldn't be read for their campaign removals.", error);
    }
    await queueRemovalsForAddress(db, email, "do_not_email", { log, leadIds });
  };
  if (!client) {
    log.warn("Instantly: INSTANTLY_API_KEY isn't set, so an unsubscribed address wasn't removed from Instantly's campaigns.");
    await record({ status: "failed", deleted: 0, attempts: 0, error: "INSTANTLY_API_KEY isn't set on this server." });
    await queueTheRest();
    return;
  }
  // Unit 2.9 before the removal: the conversations in the campaigns it is leaving, where it replied.
  await readRepliesBeforeLeaving(db, client, email, { log });
  let lastError = "";
  const progress = { deleted: 0 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { inCampaigns } = await deleteAddressFromInstantlyCampaigns(client, email, { progress });
      // Unit 2.8: the address is in no Instantly campaign now, so the CRM's
      // records of adding it end too ("In Instantly campaign …" goes away);
      // unit 2.12 records each on its lead's timeline and in the removals.
      const closed = await closeLeadCampaigns(db, email, log);
      await recordCampaignsLeft(db, closed, "do_not_email", { log });
      await record({
        status: inCampaigns.length ? "removed" : "none",
        deleted: progress.deleted,
        inCampaigns: inCampaigns.length,
        campaigns: [...new Set(inCampaigns.map((l) => l.campaignId))],
        attempts: attempt,
        ...(closed.length ? { crmCampaignRows: closed.length } : {}),
      });
      await queueTheRest();
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "unknown error";
      if (attempt === 1) await sleep(2_000);
    }
  }
  log.error(`Instantly: couldn't remove an unsubscribed address from Instantly's campaigns after 2 attempts: ${lastError}`);
  await record({ status: "failed", deleted: progress.deleted, attempts: 2, error: lastError.slice(0, 300) });
  await queueTheRest();
}

/**
 * Takes an address out of Instantly's campaigns: every Instantly lead with
 * this address that is in a campaign (`POST /leads/list` with `contacts`,
 * then `DELETE /leads/{id}`), or only those in `campaignIds`. The one
 * function both unit 2.7's unsubscribe follow-up and unit 2.12's removals
 * (src/server/outreach-removals.ts) use. Throws Instantly's error;
 * `progress.deleted` counts the deletions made before it.
 */
export async function deleteAddressFromInstantlyCampaigns(
  client: InstantlyClient,
  email: string,
  { campaignIds, progress = { deleted: 0 } }: { campaignIds?: string[]; progress?: { deleted: number } } = {},
): Promise<{ inCampaigns: InstantlyLead[]; deleted: number }> {
  const found = await client.findLeadsByEmail(email);
  const inCampaigns = found.filter((l) => l.campaignId && (!campaignIds || campaignIds.includes(l.campaignId)));
  let deleted = 0;
  for (const lead of inCampaigns) {
    if (await client.deleteLead(lead.id)) {
      deleted++;
      progress.deleted++;
    }
  }
  return { inCampaigns, deleted };
}

/** A `lead_campaigns` row the unsubscribe follow-up closed. */
export interface ClosedCampaignRow {
  id: string;
  leadId: string;
  campaignId: string;
  campaignName: string;
}

/**
 * Unit 2.8: after an unsubscribed address was taken out of Instantly's
 * campaigns, the CRM's `lead_campaigns` rows with that address (any lead,
 * Trash included) get `removedAt`, so the record and the slide-over stop
 * saying "In Instantly campaign …". Only when the removal worked: if
 * Instantly couldn't be asked, the rows stay, as the lead may still be there.
 * Returns the rows it closed; never throws.
 */
async function closeLeadCampaigns(db: Database, email: string, log: InstantlyLog): Promise<ClosedCampaignRow[]> {
  try {
    const now = new Date();
    return await db
      .update(leadCampaigns)
      .set({ removedAt: now, removedReason: "unsubscribed", updatedAt: now })
      .where(and(isNull(leadCampaigns.removedAt), sql`lower(btrim(${leadCampaigns.email})) = ${email}`))
      .returning({
        id: leadCampaigns.id,
        leadId: leadCampaigns.leadId,
        campaignId: leadCampaigns.campaignId,
        campaignName: leadCampaigns.campaignName,
      });
  } catch (error) {
    log.error("Instantly: the CRM's campaign records for an unsubscribed address couldn't be closed.", error);
    return [];
  }
}
