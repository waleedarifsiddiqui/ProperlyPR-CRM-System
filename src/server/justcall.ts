import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, count, eq, gt, gte, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  calls,
  justcallWebhookEvents,
  leadStatusHistory,
  leads,
  organizations,
  reviewItems,
  users,
  type Call,
  type CallAiInsights,
  type CallTranscriptLine,
} from "@/db/schema";
import { callAsksOutcome } from "@/lib/call-outcome";
import { isMissedIncomingCall, missedCallLabel } from "@/lib/calls";
import { dispositionRule, normalizeDisposition } from "@/lib/justcall-dispositions";
import { clearStaleAgreedTime } from "@/lib/meetings";
import { formatPhone, normalizePhone } from "@/lib/phone";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { formatEasternMoment } from "@/lib/time";
import { audit, auditDiff } from "./audit";
import { loadCallChange } from "./call-audience";
import { attachPickedInboundCallInTx } from "./caller-lookup";
import { attachScriptSheetInTx } from "./call-scripts";
import { NotFoundError } from "./errors";
import { publishCallChanged, publishNotificationsChanged } from "./events";
import { displayName } from "./lead-summary";
import {
  addNotified,
  applyLeadChangeInTx,
  claimLeadByCallInTx,
  JUSTCALL_ACTOR,
  notificationActorOf,
  publishAppliedChange,
  type Actor,
  type AppliedLeadChange,
  type LeadChange,
  type Tx,
} from "./leads";
import { insertReviewItemsInTx, labelActor, notifyUnmatchedCallInTx } from "./notifications";
import { findUserByAnyEmail } from "./users";
import { contactIdForPhone, leadHasPhone } from "./contact-store";
import { webhookCallLoggedInTx } from "./webhooks";

/**
 * JustCall webhook (unit 2.1; docs/architecture.md, "JustCall").
 *
 * JustCall posts an event to `POST /api/justcall/webhook` when a call ends
 * ("call completed") and whenever its disposition or notes change ("call
 * updated"; the disposition is usually not in the completed event, since the
 * rep sets it afterwards). This module does all of the work; the route only
 * reads the body.
 *
 * 1. Verify (`verifyJustCallSignature`): JustCall's documented signature
 *    (https://developer.justcall.io/docs/dynamic-webhook-signatures), an
 *    HMAC-SHA256 keyed with the JustCall API secret over
 *    `secret|encodeURIComponent(webhook URL)|event type|request timestamp`,
 *    hex, in `x-justcall-signature`, with `x-justcall-signature-version: v1`
 *    and `x-justcall-request-timestamp`. Compared in constant time; a
 *    timestamp more than 5 minutes from now is refused. Note: JustCall's
 *    scheme doesn't sign the body, only the type and the time.
 * 2. Once per delivery: JustCall's `request_id` goes into
 *    `justcall_webhook_events` in the same transaction as the work, so a
 *    retried delivery is answered 200 and does nothing. The call's own state
 *    (`calls.matchStatus`, `handledDisposition`, `timelineNotes`) also stops a
 *    repeat under a new request id from matching, reviewing or changing a
 *    status twice.
 * 3. The call (`calls`, keyed by JustCall's call id) is created by whichever
 *    event arrives first; JustCall doesn't promise their order.
 * 4. Matching, when the number first arrives (call completed): leads not in
 *    Trash whose phone is the call's number as ten digits. Exactly one: the
 *    call is the lead's. None or several: a Review item (`unmatched_call` or
 *    `multi_match_call`) for admins and the agent's rep (src/server/review.ts).
 *    The agent is matched to a CRM user by email; an unknown agent's items are
 *    for admins only. Unit 3.9: an answered incoming call with several
 *    matches that its agent picked a lead for on the dock's caller card (at
 *    most two hours before) is attached to that lead instead, as Review's
 *    Attach would (`attachPickedInboundCallInTx`, src/server/caller-lookup.ts).
 * 5. Disposition → status (src/lib/justcall-dispositions.ts) through
 *    `applyLeadChangeInTx` as `JUSTCALL_ACTOR` (timeline source "justcall",
 *    no author), so the change is published live exactly like a manual one.
 *    Do-not-call stays sticky: nothing here can clear it. A call to a lead
 *    that is already do-not-call is recorded with a timeline note and (unit
 *    2.11) a `dnc_call` Review item for admins. The lead's rep is never
 *    changed here, except that a rep's call to a lead with no rep claims it
 *    for that rep (unit 2.11). `applyCallToLead` is that step on its own, so
 *    a person attaching a call from Review (src/server/call-review.ts, unit
 *    2.2) goes through exactly the same code.
 * 6. AI reports (unit 2.3): "Call AI report generated" (`jc.call_ai_generated`,
 *    `sd.call_ai_generated`) stores JustCall's AI notes, transcript, sentiment,
 *    score and moments on the call (`readAiReport`), the newest report by its
 *    signed time. It never matches a number or changes a lead; a report that
 *    arrives before "call completed" waits on the call like an early update.
 *    After the commit, an event that changed nothing on a lead publishes
 *    `call.changed`, so open Calls lists and lead records show it.
 * 7. Unit 2.3b. The team's real dispositions ("ProperlyPR Sales: No Answer";
 *    the list name is dropped): "Wrong / Bad Number" moves the lead to Not
 *    connected and adds a `wrong_number` Review item on it, once per call;
 *    "Pipedrive: Call" is noted without a status change. Missed incoming calls
 *    (`calls.missed`, from `call_info.type` / `missed_call_reason`) that match
 *    no lead or several get no Review item (they are listed on Calls under
 *    "Missed"); one that matches a lead gets a "Missed call from …" timeline
 *    entry. Outgoing calls nobody picked up keep the handling above.
 *
 * Nothing here calls, texts, emails or exports anyone.
 */

type Env = Partial<Record<string, string | undefined>>;

export const SIGNATURE_HEADER = "x-justcall-signature";
export const SIGNATURE_VERSION_HEADER = "x-justcall-signature-version";
export const TIMESTAMP_HEADER = "x-justcall-request-timestamp";
/** A delivery whose timestamp is further than this from now is refused. */
export const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
/**
 * Call payloads are a few KB. An AI report carries the whole transcript (one
 * entry per utterance with its timings, about 100 KB for an hour's call), so
 * the cap leaves room for very long calls (unit 2.3).
 */
export const WEBHOOK_MAX_BYTES = 4_000_000;
const NOTE_MAX = 2000;
const CANDIDATE_IDS_MAX = 50;
/** Limits on what an AI report may store (unit 2.3); JustCall's own reports are far smaller. */
const AI_SUMMARY_MAX = 20_000;
const AI_TRANSCRIPT_LINES_MAX = 5_000;
const AI_SENTENCE_MAX = 4_000;
const AI_LIST_MAX = 50;
const AI_ITEM_MAX = 300;
const AI_SENTIMENT_MAX = 60;

export type CallFamily = "justcall" | "sales_dialer";
type EventKind = "completed" | "updated" | "ai_report";

/** The events this webhook acts on. Anything else is answered 200 and recorded as ignored. */
export const HANDLED_EVENTS: Readonly<Record<string, { family: CallFamily; kind: EventKind }>> = {
  "call.completed": { family: "justcall", kind: "completed" },
  "call.updated": { family: "justcall", kind: "updated" },
  "sd.call_completed": { family: "sales_dialer", kind: "completed" },
  "sd.call_updated": { family: "sales_dialer", kind: "updated" },
  // "Call AI report generated" (unit 2.3): the AI notes, transcript and
  // sentiment JustCall makes after the call (https://developer.justcall.io/docs/call-events).
  "jc.call_ai_generated": { family: "justcall", kind: "ai_report" },
  "sd.call_ai_generated": { family: "sales_dialer", kind: "ai_report" },
};

// --- Signature ------------------------------------------------------------------

/** JustCall's signature for a delivery (hex), as documented. */
export function justCallSignature(secret: string, webhookUrl: string, type: string, timestamp: string): string {
  const payload = `${secret}|${encodeURIComponent(webhookUrl)}|${type}|${timestamp}`;
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

/**
 * `x-justcall-request-timestamp`. JustCall's sample is "2024-03-21 17:08:22"
 * with no zone, read as UTC (JustCall's call times are UTC); the docs' table
 * also calls it an int, so Unix seconds (or milliseconds) are accepted too.
 */
export function parseJustCallTimestamp(value: string | null | undefined): Date | null {
  const text = (value ?? "").trim();
  if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1000);
  if (/^\d{13}$/.test(text)) return new Date(Number(text));
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(text);
  if (!m) return null;
  const zone = !m[8] || m[8].toUpperCase() === "Z" ? "Z" : m[8].length === 5 ? `${m[8].slice(0, 3)}:${m[8].slice(3)}` : m[8];
  const date = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ""}${zone}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface HeaderReader {
  get(name: string): string | null;
}

export type SignatureCheck =
  | { ok: true; eventAt: Date }
  | { ok: false; reason: "missing" | "version" | "timestamp" | "mismatch" | "stale" };

export function verifyJustCallSignature({
  secret,
  webhookUrl,
  type,
  headers,
  now = new Date(),
}: {
  secret: string;
  webhookUrl: string;
  type: string;
  headers: HeaderReader;
  now?: Date;
}): SignatureCheck {
  const given = headers.get(SIGNATURE_HEADER)?.trim().toLowerCase();
  const timestamp = headers.get(TIMESTAMP_HEADER)?.trim();
  if (!given || !timestamp) return { ok: false, reason: "missing" };
  const version = headers.get(SIGNATURE_VERSION_HEADER)?.trim().toLowerCase();
  if (version && version !== "v1") return { ok: false, reason: "version" };
  const eventAt = parseJustCallTimestamp(timestamp);
  if (!eventAt) return { ok: false, reason: "timestamp" };

  const expected = Buffer.from(justCallSignature(secret, webhookUrl, type, timestamp), "hex");
  const provided = /^[0-9a-f]{64}$/.test(given) ? Buffer.from(given, "hex") : null;
  if (!provided || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: "mismatch" };
  }
  if (Math.abs(now.getTime() - eventAt.getTime()) > MAX_SIGNATURE_AGE_SECONDS * 1000) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, eventAt };
}

// --- Reading JustCall's payloads -----------------------------------------------

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-empty string (numbers become text), or null. */
function text(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function seconds(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/** `call_date` + `call_time`, both UTC per JustCall's call object. */
function utcInstant(date: unknown, time: unknown): Date | null {
  const d = text(date);
  const t = text(time);
  if (!d || !t || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}:\d{2}$/.test(t)) return null;
  const instant = new Date(`${d}T${t}Z`);
  return Number.isNaN(instant.getTime()) ? null : instant;
}

/** What one event says about a call. `undefined` means "this event doesn't say". */
export interface CallFacts {
  callId: string | null;
  callSid: string | null;
  contactNumber?: string | null;
  justcallNumber?: string | null;
  agentEmail?: string | null;
  agentName?: string | null;
  direction?: "incoming" | "outgoing" | null;
  /** `call_info.type`, lower case ("answered", "missed", "voicemail", ...), from the completed event (unit 2.3b). */
  callType?: string | null;
  /** `call_info.missed_call_reason` ("Call arrived after your working hours"), from the completed event. */
  missedReason?: string | null;
  startedAt?: Date | null;
  durationSeconds?: number | null;
  recordingUrl?: string;
  disposition?: string | null;
  notes?: string | null;
  /** An AI-report event's `justcall_ai`, read (`readAiReport`); null when it carries nothing. */
  aiReport?: AiReportFacts | null;
}

/** What a "Call AI report generated" event says (`data.justcall_ai`), trimmed and capped. */
export interface AiReportFacts {
  summary: string | null;
  transcript: CallTranscriptLine[] | null;
  sentiment: string | null;
  score: number | null;
  insights: CallAiInsights;
}

function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** A number of zero or more (JSON number or numeric text), or null. */
function nonNegative(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => text(item))
    .filter((item): item is string => item !== null)
    .slice(0, AI_LIST_MAX)
    .map((item) => clipText(item, AI_ITEM_MAX));
}

/**
 * JustCall's AI report (`justcall_ai` in the "Call AI report generated"
 * events): `call_summary` (the AI notes, with action items), `call_transcription`
 * (`{ speaker_id, sentence, timestamp: { starttime, endtime } }[]`),
 * `customer_sentiment`, `call_score`, `call_moments`, `tags` and
 * `action_items` when present (not in JustCall's AI-report samples). Null when the event has no `justcall_ai` or it is
 * empty (JustCall's call-completed sample has the same block, empty).
 */
export function readAiReport(value: unknown): AiReportFacts | null {
  if (!isRecord(value)) return null;
  const summaryText = typeof value.call_summary === "string" ? value.call_summary.trim() : "";
  const lines: CallTranscriptLine[] = [];
  if (Array.isArray(value.call_transcription)) {
    for (const entry of value.call_transcription) {
      if (lines.length >= AI_TRANSCRIPT_LINES_MAX) break;
      if (!isRecord(entry)) continue;
      const sentence = text(entry.sentence);
      if (!sentence) continue;
      const timing = isRecord(entry.timestamp) ? entry.timestamp : {};
      const speaker = nonNegative(entry.speaker_id);
      lines.push({
        speaker: speaker === null ? null : Math.round(speaker),
        text: clipText(sentence, AI_SENTENCE_MAX),
        start: nonNegative(timing.starttime),
        end: nonNegative(timing.endtime),
      });
    }
  }
  const sentiment = text(value.customer_sentiment);
  const rawScore = typeof value.call_score === "number" ? value.call_score : Number.NaN;
  const insights: CallAiInsights = {
    moments: textList(value.call_moments),
    tags: textList(value.tags),
    actionItems: textList(value.action_items),
  };
  const report: AiReportFacts = {
    summary: summaryText ? clipText(summaryText, AI_SUMMARY_MAX) : null,
    transcript: lines.length ? lines : null,
    sentiment: sentiment ? clipText(sentiment, AI_SENTIMENT_MAX) : null,
    score: Number.isFinite(rawScore) ? Math.round(rawScore) : null,
    insights,
  };
  const empty =
    !report.summary &&
    !report.transcript &&
    !report.sentiment &&
    !insights.moments.length &&
    !insights.tags.length &&
    !insights.actionItems.length;
  // An empty block (as in JustCall's call-completed sample, with a score of 0) says nothing.
  return empty ? null : report;
}

/**
 * The call fields of a JustCall or Sales Dialer event's `data`
 * (https://developer.justcall.io/docs/call-events). A completed event carries
 * the whole call; its disposition and notes are usually empty and are only
 * taken when filled in. An updated event carries the call id and only the
 * fields that changed, so a disposition or notes key that is present (even
 * empty) is taken as the new value.
 */
export function readCallFacts(family: CallFamily, kind: EventKind, data: Json): CallFacts {
  const info = isRecord(data.call_info) ? data.call_info : {};
  const facts: CallFacts = {
    callId: text(family === "sales_dialer" ? (data.call_id ?? data.id) : data.id),
    callSid: text(data.call_sid),
  };
  const recording = text(info.recording);
  if (recording) facts.recordingUrl = recording;

  if (kind === "completed") {
    facts.contactNumber = text(data.contact_number);
    facts.justcallNumber = text(family === "sales_dialer" ? data.sales_dialer_number : data.justcall_number);
    facts.agentEmail = text(data.agent_email)?.toLowerCase() ?? null;
    facts.agentName = text(data.agent_name);
    const direction = text(info.direction)?.toLowerCase();
    facts.direction = direction === "incoming" || direction === "outgoing" ? direction : null;
    facts.callType = text(info.type)?.toLowerCase() ?? null;
    facts.missedReason = text(info.missed_call_reason);
    facts.startedAt = utcInstant(data.call_date, data.call_time);
    const durations = isRecord(data.call_duration) ? data.call_duration : {};
    facts.durationSeconds = seconds(family === "sales_dialer" ? info.duration : durations.total_duration);
    const disposition = text(info.disposition);
    if (disposition) facts.disposition = disposition;
    const notes = text(info.notes);
    if (notes) facts.notes = notes;
  } else if (kind === "updated") {
    if ("disposition" in info) facts.disposition = text(info.disposition);
    if ("notes" in info) facts.notes = text(info.notes);
  } else {
    // An AI report also repeats the call object, but disposition and notes
    // stay with "call updated" and the number with "call completed": the
    // report only adds the AI notes, so it can't change a lead (unit 2.3).
    facts.aiReport = readAiReport(data.justcall_ai);
  }
  return facts;
}

// --- The request ------------------------------------------------------------------

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface WebhookLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

let warnedNoSecret = false;

/** Forgets that the missing-secret warning was logged (tests). */
export function resetJustCallWarnings(): void {
  warnedNoSecret = false;
}

/**
 * One delivery to `POST /api/justcall/webhook`, from its raw body and headers.
 * No session: JustCall is a machine, authenticated by its signature.
 *
 * - 503 while `JUSTCALL_WEBHOOK_SECRET` isn't set (logged once).
 * - 400 for a body that isn't a JustCall event.
 * - 200, nothing done, for the URL-validation request JustCall sends when the
 *   URL is saved (`{ webhook_url, type }` with no `data`). The docs say it
 *   comes with valid headers; if it has a signature it is checked, and if it
 *   has none it is still answered 200, since it can do nothing.
 * - 401 for an event that is unsigned, wrongly signed or stale.
 * - 200 for a repeated delivery (nothing done again) and after processing.
 * - 500 if processing failed (nothing was saved; JustCall retries 5xx).
 */
export async function handleJustCallWebhook(
  request: { body: string; headers: HeaderReader },
  {
    env = process.env,
    now = new Date(),
    db = getDb,
    log = console,
  }: { env?: Env; now?: Date; db?: () => Promise<Database>; log?: WebhookLog } = {},
): Promise<WebhookResponse> {
  const secret = env.JUSTCALL_WEBHOOK_SECRET?.trim();
  if (!secret) {
    if (!warnedNoSecret) {
      warnedNoSecret = true;
      log.warn("JustCall webhook: JUSTCALL_WEBHOOK_SECRET is not set, so every delivery is refused with 503.");
    }
    return { status: 503, body: { error: "The JustCall webhook is not configured on this server." } };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(request.body);
  } catch {
    return { status: 400, body: { error: "The body isn't JSON." } };
  }
  if (!isRecord(payload) || typeof payload.type !== "string" || !payload.type) {
    return { status: 400, body: { error: "The body isn't a JustCall webhook event." } };
  }
  const type = payload.type;
  const validation = !("data" in payload);
  if (validation && request.headers.get(SIGNATURE_HEADER) === null) {
    log.info(`JustCall webhook: answered an unsigned URL validation request for ${type}; nothing was processed.`);
    return { status: 200, body: { ok: true, validation: true } };
  }

  const webhookUrl = env.JUSTCALL_WEBHOOK_URL?.trim() || (typeof payload.webhook_url === "string" ? payload.webhook_url : "");
  const check = verifyJustCallSignature({ secret, webhookUrl, type, headers: request.headers, now });
  if (!check.ok) {
    log.warn(`JustCall webhook: refused a ${type} delivery (${describeRefusal(check.reason, request.headers, now)}).`);
    return { status: 401, body: { error: "Signature check failed." } };
  }
  if (validation) return { status: 200, body: { ok: true, validation: true } };

  try {
    const result = await processJustCallEvent(await db(), payload, { eventAt: check.eventAt, rawBody: request.body, log });
    return { status: 200, body: { ok: true, ...result } };
  } catch (error) {
    log.error(`JustCall webhook: processing ${type} (request ${text(payload.request_id) ?? "without an id"}) failed; nothing was saved.`, error);
    return { status: 500, body: { error: "Processing failed; nothing was saved." } };
  }
}

function describeRefusal(reason: Exclude<SignatureCheck, { ok: true }>["reason"], headers: HeaderReader, now: Date): string {
  switch (reason) {
    case "missing":
      return "no signature or timestamp header";
    case "version":
      return `unknown signature version ${JSON.stringify(headers.get(SIGNATURE_VERSION_HEADER))}`;
    case "timestamp":
      return `unreadable timestamp ${JSON.stringify(headers.get(TIMESTAMP_HEADER))}`;
    case "mismatch":
      return "signature doesn't match; check JUSTCALL_WEBHOOK_SECRET and JUSTCALL_WEBHOOK_URL";
    case "stale": {
      const at = parseJustCallTimestamp(headers.get(TIMESTAMP_HEADER));
      const off = at ? Math.round((now.getTime() - at.getTime()) / 1000) : NaN;
      return `timestamp ${JSON.stringify(headers.get(TIMESTAMP_HEADER))} is ${off} s from this server's clock`;
    }
  }
}

// --- Processing -----------------------------------------------------------------

export interface ProcessResult {
  /** True when this delivery (`request_id`) was already handled; nothing was done again. */
  duplicate: boolean;
  outcome: "processed" | "ignored" | "duplicate";
  detail: string;
}

/** `actor`: who the live event names (unit 3.9: the agent whose pick attached the call); JustCall when absent. */
type Applied = { leadId: string; outcome: Awaited<ReturnType<typeof applyLeadChangeInTx>>; actor?: Actor };

/**
 * Applies one verified event, once. Exported for tests; the route goes
 * through `handleJustCallWebhook`.
 */
export async function processJustCallEvent(
  db: Database,
  payload: Json,
  {
    eventAt,
    rawBody,
    log = console,
  }: { eventAt: Date; rawBody: string; log?: Pick<WebhookLog, "error"> },
): Promise<ProcessResult> {
  const type = String(payload.type);
  const requestId = text(payload.request_id) ?? `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;
  // Own keys only: "constructor" or "__proto__" as a type must not find anything.
  const spec = Object.hasOwn(HANDLED_EVENTS, type) ? HANDLED_EVENTS[type] : undefined;
  const data = isRecord(payload.data) ? payload.data : {};
  const facts = spec ? readCallFacts(spec.family, spec.kind, data) : null;

  const done = await db.transaction(async (tx) => {
    const [event] = await tx
      .insert(justcallWebhookEvents)
      .values({ requestId, eventType: type, justcallCallId: facts?.callId ?? null, outcome: "processing", eventAt })
      .onConflictDoNothing({ target: justcallWebhookEvents.requestId })
      .returning({ id: justcallWebhookEvents.id });
    if (!event) {
      return {
        duplicate: true,
        outcome: "duplicate" as const,
        detail: "Already handled.",
        callId: null as string | null,
        applied: [] as Applied[],
        notified: [] as string[],
      };
    }
    const finish = async (
      outcome: "processed" | "ignored",
      detail: string,
      callId: string | null,
      applied: Applied[],
      notified: string[] = [],
    ) => {
      await tx
        .update(justcallWebhookEvents)
        .set({ outcome, detail, callId, updatedAt: new Date() })
        .where(eq(justcallWebhookEvents.id, event.id));
      return { duplicate: false, outcome, detail, callId, applied, notified };
    };
    if (!spec || !facts) return finish("ignored", `The ${type} event isn't one this webhook acts on.`, null, []);
    if (!facts.callId) return finish("ignored", "The event has no call id.", null, []);
    const work = await applyCallEvent(tx, type, spec, facts, data, eventAt);
    return finish("processed", work.detail, work.callId, work.applied, work.notified);
  });

  // After the commit, as every other writer does: open screens update now.
  for (const { leadId, outcome, actor } of done.applied) {
    try {
      await publishAppliedChange(db, actor ?? JUSTCALL_ACTOR, leadId, outcome);
    } catch (error) {
      // Saved; only the live update failed. Screens catch up on their next refresh.
      log.error(`JustCall webhook: the change to lead ${leadId} was saved but couldn't be published live.`, error);
    }
  }
  // Nothing on the lead changed (a call just stored, an AI report): tell open
  // Calls lists and records about the call itself (unit 2.3). A lead change
  // above already makes those screens refresh, so it isn't sent twice.
  if (done.outcome === "processed" && done.callId && done.applied.length === 0) {
    try {
      const change = await loadCallChange(db, done.callId);
      if (change) publishCallChanged(change);
    } catch (error) {
      log.error(`JustCall webhook: call ${done.callId} was saved but couldn't be published live.`, error);
    }
  }
  // Unit 3.2a: the rep whose call matched no single lead counts their bell again (after the call's own event).
  publishNotificationsChanged(done.notified);
  return { duplicate: done.duplicate, outcome: done.outcome, detail: done.detail };
}

/** Unit 6.3: the call columns the audit log compares (never the raw payload, the transcript or the recording link). */
const CALL_AUDIT_FIELDS = [
  "direction",
  "contactPhone",
  "agentEmail",
  "agentUserId",
  "matchStatus",
  "leadId",
  "startedAt",
  "endedAt",
  "durationSeconds",
  "disposition",
  "notes",
  "callType",
  "missed",
  "aiSummary",
  "aiReportAt",
] as const;

const JUSTCALL_AUDIT_ACTOR = { system: "justcall" } as const;

async function applyCallEvent(
  tx: Tx,
  type: string,
  spec: { family: CallFamily; kind: EventKind },
  facts: CallFacts,
  data: Json,
  eventAt: Date,
): Promise<{ callId: string; detail: string; applied: Applied[]; notified: string[] }> {
  const callKey = and(eq(calls.source, spec.family), eq(calls.justcallCallId, facts.callId!));
  await tx
    .insert(calls)
    .values({ source: spec.family, justcallCallId: facts.callId! })
    .onConflictDoNothing({ target: [calls.source, calls.justcallCallId] });
  // The call is locked first, then (through applyLeadChangeInTx) its lead:
  // two events for one call wait for each other. The only other writer that
  // locks a call is Review (src/server/call-review.ts: its item, then the
  // call, then the lead), so the order call before lead, and the usual
  // lead-before-organization order, are kept everywhere.
  const [stored] = await tx.select().from(calls).where(callKey).for("update").limit(1);

  const set: Partial<typeof calls.$inferInsert> = {
    rawPayload: { ...stored.rawPayload, [type]: spec.kind === "ai_report" ? withoutTranscript(data) : data },
  };
  if (facts.callSid) set.callSid = facts.callSid;
  if (facts.recordingUrl) set.recordingUrl = facts.recordingUrl;
  const aiNotes: string[] = [];
  if (spec.kind === "ai_report") {
    if (!facts.aiReport) {
      aiNotes.push("the AI report was empty; nothing stored");
    } else if (stored.aiReportAt && eventAt < stored.aiReportAt) {
      // JustCall doesn't promise order: a newer report already arrived.
      aiNotes.push("an older AI report than the one stored; ignored");
    } else {
      const report = facts.aiReport;
      set.aiSummary = report.summary;
      set.aiTranscript = report.transcript;
      set.aiSentiment = report.sentiment;
      set.aiScore = report.score;
      set.aiInsights = report.insights;
      set.aiReportAt = eventAt;
      aiNotes.push(
        `AI report stored (${[
          report.summary ? "notes" : null,
          report.transcript ? `transcript of ${report.transcript.length} lines` : null,
          report.sentiment ? "sentiment" : null,
        ]
          .filter(Boolean)
          .join(", ") || "insights only"})`,
      );
    }
  }
  if (spec.kind === "completed") {
    set.contactNumberRaw = facts.contactNumber ?? null;
    set.contactPhone = normalizePhone(facts.contactNumber);
    set.justcallNumber = facts.justcallNumber ?? null;
    set.agentEmail = facts.agentEmail ?? null;
    set.agentName = facts.agentName ?? null;
    set.direction = facts.direction ?? null;
    set.callType = facts.callType ?? null;
    set.missedReason = facts.missedReason ?? null;
    set.missed = isMissedIncomingCall(facts.direction, facts.callType, facts.missedReason);
    set.startedAt = facts.startedAt ?? null;
    set.durationSeconds = facts.durationSeconds ?? null;
    set.endedAt =
      facts.startedAt && facts.durationSeconds != null ? new Date(facts.startedAt.getTime() + facts.durationSeconds * 1000) : null;
    set.agentUserId = null;
    if (facts.agentEmail) {
      // Any of the person's sign-in emails is their JustCall login (unit 3.31, user-emails.md rule 2).
      const agent = await findUserByAnyEmail(tx, facts.agentEmail);
      set.agentUserId = agent?.id ?? null;
    }
  }
  // Disposition and notes: the newest event wins, whatever order they arrive in.
  const saysSomething = facts.disposition !== undefined || facts.notes !== undefined;
  if (saysSomething && (!stored.dispositionEventAt || eventAt >= stored.dispositionEventAt)) {
    if (facts.disposition !== undefined) set.disposition = facts.disposition;
    if (facts.notes !== undefined) set.notes = facts.notes;
    set.dispositionEventAt = eventAt;
  }

  const call: Call = { ...stored, ...set } as Call;
  const notes: string[] = [...aiNotes];
  const applied: Applied[] = [];
  // Unit 3.2a: people a call that matched no single lead notified (published after the commit).
  const notified: string[] = [];

  // Matching: once, when the number first arrives.
  let newlyMatched = false;
  // Unit 3.9: attached to the lead the agent picked on the dock's caller card (already applied, as Review's attach).
  let attachedByPick = false;
  if (call.matchStatus === "pending" && spec.kind === "completed") {
    const match = await matchLeads(tx, call.contactPhone);
    const picked = match.total > 1 ? await attachPickedInboundCallInTx(tx, call) : null;
    if (match.ids.length === 1) {
      set.matchStatus = call.matchStatus = "matched";
      set.leadId = call.leadId = match.ids[0];
      newlyMatched = true;
      notes.push(`matched lead ${match.ids[0]}`);
    } else if (picked) {
      set.matchStatus = call.matchStatus = "matched";
      set.leadId = call.leadId = picked.leadId;
      set.resolution = call.resolution = "attached";
      Object.assign(set, picked.work.set);
      applied.push(...picked.work.applied.map((a) => ({ ...a, actor: picked.picker })));
      attachedByPick = true;
      notes.push(`matched ${match.total} leads; attached to lead ${picked.leadId}, picked in the dock by its agent`, ...picked.work.notes);
    } else {
      set.matchStatus = call.matchStatus = match.total === 0 ? "unmatched" : "multiple";
      const found = match.total === 0 ? "matched no lead" : `matched ${match.total} leads`;
      if (call.missed) {
        // Unit 2.3b (decisions.md, "Missed inbound calls"): a missed incoming
        // call is listed on Calls ("Missed" filter) for someone to call back,
        // not put on Review, which it would flood (about 140 a week on the
        // Main Line). Several matches too: the rule is about not flooding Review.
        notes.push(`missed incoming call ${found}; no review item (listed on Calls as missed)`);
      } else {
        const [item] = await tx
          .insert(reviewItems)
          .values({
            reason: match.total === 0 ? "unmatched_call" : "multi_match_call",
            details: await reviewDetails(tx, call, match),
          })
          .returning({ id: reviewItems.id });
        notes.push(`${found}; review item added`);
        // Unit 3.2a (done rule notifications.md 1(b), rule 8): the rep who made or took the call is told.
        const told = await notifyUnmatchedCallInTx(tx, { id: item.id, agentUserId: call.agentUserId ?? null }, labelActor("JustCall"));
        notified.push(...told);
        if (!told.length) notes.push("no CRM user for the agent; nobody notified");
      }
    }
  }

  if (call.matchStatus === "matched" && call.leadId && !attachedByPick) {
    try {
      const leadWork = await applyCallToLead(tx, JUSTCALL_ACTOR, call, { newlyMatched });
      Object.assign(set, leadWork.set);
      applied.push(...leadWork.applied);
      notes.push(...leadWork.notes);
    } catch (error) {
      // The lead went to Trash after the call was matched: keep the call, change nothing.
      if (!(error instanceof NotFoundError)) throw error;
      notes.push("the lead is in Trash; not changed");
    }
  } else if (call.matchStatus === "pending") {
    notes.push("waiting for the call-completed event to match the number");
  }

  // Unit 3.10 (done rule several-contacts.md 3): which contact of the lead the call was with (the contact
  // whose phone is the call's number), once the call has its lead.
  if (call.leadId && call.contactPhone && (set.leadId !== undefined || !stored.contactId)) {
    const contactId = await contactIdForPhone(tx, call.leadId, call.contactPhone);
    if (contactId !== stored.contactId) set.contactId = contactId;
  }
  // Unit 3.11: the rep's call-script tick sheet for this call goes on it (by call id, else by time), whichever came first.
  if (call.matchStatus === "matched" && call.leadId) {
    const sheet = await attachScriptSheetInTx(tx, call);
    if (sheet) notes.push(`call script sheet ${sheet} attached`);
  }

  await tx
    .update(calls)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(calls.id, stored.id));
  // Unit 6.2 (done rule platform.md 6): the call is logged once, when its "call completed" event first
  // arrives (the only event that moves a call out of `pending`), with what is known of it by then.
  if (stored.matchStatus === "pending" && spec.kind === "completed") await webhookCallLoggedInTx(tx, stored.id);
  // Unit 6.3 (done rule platform.md 7): what JustCall's event changed on the call, by `system:justcall`.
  // The call's fields only (no raw payload, transcript or recording link); the lead's changes have their own rows.
  const changes = auditDiff(stored as unknown as Record<string, unknown>, { ...stored, ...set } as Record<string, unknown>, CALL_AUDIT_FIELDS);
  if (changes) {
    await audit(tx, {
      actor: JUSTCALL_AUDIT_ACTOR,
      action: "call.logged",
      target: {
        type: "call",
        id: stored.id,
        label: `Call with ${formatPhone((set.contactPhone ?? stored.contactPhone) ?? null) || "unknown number"}`,
      },
      ...changes,
      details: { event: type, justcallCallId: facts.callId },
    });
  }
  return { callId: stored.id, detail: `${type} for call ${facts.callId}: ${notes.join("; ") || "stored"}.`, applied, notified };
}

/**
 * An AI report's `data` for `rawPayload`, without the transcript (stored once,
 * in `aiTranscript`; the raw copy keeps how many lines it had).
 */
function withoutTranscript(data: Json): Json {
  if (!isRecord(data.justcall_ai)) return data;
  const { call_transcription: transcript, ...ai } = data.justcall_ai;
  return {
    ...data,
    justcall_ai: { ...ai, call_transcription_lines: Array.isArray(transcript) ? transcript.length : 0 },
  };
}

/**
 * Leads (not in Trash) with this ten-digit number, oldest first. Unit 3.9:
 * also the dock's caller card (src/server/caller-lookup.ts), so the card
 * finds exactly the leads this webhook will match the call to.
 */
export async function matchLeads(tx: Database | Tx, phone: string | null): Promise<{ ids: string[]; total: number }> {
  if (!phone) return { ids: [], total: 0 };
  // Unit 3.10 (several-contacts.md 5 and 7): a call matches a lead by any of its contacts' numbers.
  const where = and(leadHasPhone(phone), isNull(leads.deletedAt), isNull(organizations.deletedAt));
  const [{ total }] = await tx
    .select({ total: count() })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(where);
  const rows = await tx
    .select({ id: leads.id })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(where)
    .orderBy(asc(leads.createdAt), asc(leads.id))
    .limit(CANDIDATE_IDS_MAX);
  return { ids: rows.map((r) => r.id), total };
}

/** The Review item's details for a call with no single lead (src/server/review.ts reads `agentUserId`). */
async function reviewDetails(tx: Tx, call: Call, match: { ids: string[]; total: number }): Promise<Record<string, unknown>> {
  const agent = await agentLabel(tx, call);
  const number = call.contactPhone ? formatPhone(call.contactPhone) : (call.contactNumberRaw ?? "an unknown number");
  const at = (call.startedAt ?? new Date()).toISOString();
  const with_ = call.direction === "incoming" ? "from" : call.direction === "outgoing" ? "to" : "with";
  const what = match.total === 0 ? "No lead has this number." : `${match.total} leads have this number.`;
  return {
    callId: call.id,
    justcallCallId: call.justcallCallId,
    source: call.source,
    phone: call.contactPhone ?? call.contactNumberRaw,
    direction: call.direction,
    agentEmail: call.agentEmail,
    agentName: call.agentName,
    agentUserId: call.agentUserId,
    at,
    ...(match.total > 0 ? { candidateLeadIds: match.ids, candidateCount: match.total } : {}),
    note: `Call ${with_} ${number}${agent ? ` by ${agent}` : ""}, ${formatEasternMoment(at)}. ${what}`,
  };
}

/** Who made or took the call: the CRM user's name, else JustCall's agent name or email. */
export async function agentLabel(tx: Tx, call: Call): Promise<string | null> {
  if (call.agentUserId) {
    const [user] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, call.agentUserId)).limit(1);
    if (user) return displayName(user);
  }
  return call.agentName ?? call.agentEmail ?? null;
}

/** What applying a call to its lead did: columns to set on the call, changes to publish after the commit, log notes. */
export interface CallLeadWork {
  set: Partial<typeof calls.$inferInsert>;
  applied: AppliedCallChange[];
  notes: string[];
  /** Unit 2.11: the call claimed the lead for its agent rep (the last entry of `applied`). */
  claimed?: boolean;
}

/** One lead change to publish after the commit (`publishAppliedChange`). */
export type AppliedCallChange = Applied;

/**
 * A call that now has exactly one lead (`call.leadId`), applied to that lead.
 * The one code path for both ways a call gets its lead:
 *
 * - the webhook matching the number by itself (`actor` = `JUSTCALL_ACTOR`);
 * - a person attaching it from Review (src/server/call-review.ts: `actor` =
 *   that person, `attachedBy` = their name), so the status change, the
 *   timeline row and the live `lead.changed` are exactly a live match's.
 *
 * When the call has only just got its lead (`newlyMatched`) and the lead is
 * do-not-call, a note says a call was received; the flag stays (nothing here
 * can clear it). Then the disposition and notes, each at most once
 * (`handledDisposition`, `timelineNotes`):
 * - a new disposition that maps to a status other than the lead's: a
 *   `status_change` with the call's notes (do not call sets the sticky flag);
 *   unless a person already logged this call's outcome in the CRM (unit 3.25,
 *   `personOutcomeForCall`; not for do not call): then a `note` saying so,
 *   the status and the follow-up left alone;
 * - one that maps to the status the lead already has: a `note` saying it was
 *   set (with any new notes), so every logged call is on the timeline (unit
 *   3.7a-1, done rule follow-up.md 6);
 * - one that isn't mapped: a `note` saying so (plus new notes);
 * - new notes with no new disposition: a `note` with them.
 *
 * Unit 2.11: a newly matched call with a do-not-call lead also adds a
 * `dnc_call` Review item (once per lead per call, `addDncCallItem`). And a
 * newly matched call that wasn't a missed incoming one claims a lead with no
 * rep for the call's agent when the agent is a CRM rep
 * (`claimLeadByCallInTx`, the only way the rep changes here; never a lead
 * that has a rep, is do not call, paused or in Trash).
 *
 * Every row has `source: justcall`. Throws `NotFoundError` if the lead is in
 * Trash. The caller saves `set` on the call and publishes `applied` after its
 * commit.
 */
export async function applyCallToLead(
  tx: Tx,
  actor: Actor,
  call: Call,
  { newlyMatched, attachedBy = null }: { newlyMatched: boolean; attachedBy?: string | null },
): Promise<CallLeadWork> {
  const leadId = call.leadId;
  if (!leadId) throw new Error("applyCallToLead needs a call with a lead.");
  const agent = await agentLabel(tx, call);
  const attached = attachedBy ? `, attached by ${attachedBy}` : "";
  const work: CallLeadWork = { set: {}, applied: [], notes: [] };

  if (newlyMatched) {
    const dncNote = `Call received for a do-not-call lead.${
      agent ? ` JustCall call by ${agent}${attached}.` : attachedBy ? ` Attached by ${attachedBy}.` : ""
    }`;
    // Unit 2.11: a call with a do-not-call lead also goes on Review (admins).
    let dncLead: { organizationId: string } | null = null;
    const outcome = await applyLeadChangeInTx(tx, actor, leadId, (lead) => {
      if (lead.doNotCall) dncLead = { organizationId: lead.organizationId };
      return call.missed
        ? {
            // Unit 2.3b: a missed incoming call on a lead is a timeline entry
            // (author JustCall), with no status change; a disposition, if
            // JustCall ever sends one for it, applies below as usual.
            set: {},
            history: {
              kind: "note",
              fromStatus: lead.status,
              toStatus: lead.status,
              source: "justcall",
              note: clip(`${missedCallNote(call, attachedBy)}${lead.doNotCall ? ` ${dncNote} Don't call back.` : ""}`),
            },
          }
        : lead.doNotCall
          ? {
              set: {},
              history: {
                kind: "note",
                fromStatus: lead.status,
                toStatus: lead.status,
                source: "justcall",
                note: clip(dncNote),
              },
            }
          : { set: {}, history: null };
    });
    if (outcome.row) {
      work.applied.push({ leadId, outcome });
      work.notes.push(call.missed ? "missed call noted" : "do-not-call lead noted");
    }
    const flagged = dncLead as { organizationId: string } | null;
    const dncItem = flagged ? await addDncCallItem(tx, actor, call, leadId, flagged.organizationId, agent, attachedBy) : null;
    if (dncItem) {
      work.notes.push("do-not-call call; review item added");
      publishNotifiedWith(work.applied, leadId, outcome, dncItem.notified);
    }
  }
  const dispositionWork = await applyDisposition(tx, actor, call, agent, attachedBy);
  Object.assign(work.set, dispositionWork.set);
  work.applied.push(...dispositionWork.applied);
  work.notes.push(...dispositionWork.notes);

  // Unit 2.11 (done rule phase2-followups.md 1): a rep's call to a lead with
  // no rep claims it for that rep: the call's agent (never the person who
  // attached it), when the agent is a CRM rep. After the disposition, so a
  // call whose disposition marks the lead do not call doesn't claim it. A
  // missed incoming call isn't the rep's call, so it never claims.
  if (newlyMatched && !call.missed) {
    const claim = await claimLeadByCallInTx(tx, actor, leadId, call.agentUserId, { source: "justcall" });
    if (claim) {
      work.applied.push({ leadId, outcome: claim });
      work.claimed = true;
      work.notes.push(`claimed for the agent ${call.agentUserId}`);
    }
  }
  return work;
}

/** The Review reason for a call with a do-not-call lead (unit 2.11). */
export const DNC_CALL_REASON = "dnc_call" as const;

/**
 * Unit 2.11 (done rule phase2-followups.md 2): a call JustCall reports with a
 * lead that is do not call (dialled by hand in JustCall, an incoming call, or
 * a missed one) puts the lead on Review as well as on its timeline, so an
 * admin sees it. One open item per lead per call: a repeated event, or the
 * same call attached again, adds none. Admins only see and resolve these
 * (src/server/review.ts). Returns null when no item was added; else who was
 * notified of it (unit 3.2a: the lead's rep, done rule notifications.md 1(b)).
 */
async function addDncCallItem(
  tx: Tx,
  actor: Actor,
  call: Call,
  leadId: string,
  organizationId: string,
  agent: string | null,
  attachedBy: string | null,
): Promise<{ notified: string[] } | null> {
  const [open] = await tx
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.reason, DNC_CALL_REASON),
        eq(reviewItems.leadId, leadId),
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.details} ->> 'callId' = ${call.id}`,
      ),
    )
    .limit(1);
  if (open) return null;
  const { notified } = await insertReviewItemsInTx(
    tx,
    [{ organizationId, leadId, reason: DNC_CALL_REASON, details: dncCallDetails(call, agent, attachedBy) }],
    notificationActorOf(actor),
  );
  return { notified };
}

/**
 * Unit 3.2a: people a Review item notified are told after the commit with
 * the lead change it came with (`publishAppliedChange` publishes
 * `outcome.notified`); if that change wrote nothing, it is published anyway
 * for them.
 */
function publishNotifiedWith(applied: Applied[], leadId: string, outcome: AppliedLeadChange, notified: string[]): void {
  if (!notified.length) return;
  addNotified(outcome, notified);
  if (!applied.some((a) => a.outcome === outcome)) applied.push({ leadId, outcome });
}

/** A `dnc_call` item's details: the call, who made or took it, and a sentence for Review. */
function dncCallDetails(call: Call, agent: string | null, attachedBy: string | null): Record<string, unknown> {
  const number = call.contactPhone ? formatPhone(call.contactPhone) : (call.contactNumberRaw ?? "an unknown number");
  const at = (call.startedAt ?? new Date()).toISOString();
  const when = formatEasternMoment(at);
  const what = call.missed
    ? `Missed call from ${number}, ${when}${agent ? ` (to ${agent})` : ""}.`
    : call.direction === "outgoing"
      ? `${agent ?? "Someone"} called ${number} through JustCall, ${when}.`
      : call.direction === "incoming"
        ? `${number} called in and ${agent ?? "someone"} took the call, ${when}.`
        : `A JustCall call with ${number}${agent ? ` by ${agent}` : ""}, ${when}.`;
  return {
    callId: call.id,
    justcallCallId: call.justcallCallId,
    source: call.source,
    phone: call.contactPhone ?? call.contactNumberRaw,
    direction: call.direction,
    missed: call.missed,
    agentEmail: call.agentEmail,
    agentName: agent,
    agentUserId: call.agentUserId,
    at,
    ...(attachedBy ? { attachedBy } : {}),
    note: `${what}${attachedBy ? ` Attached by ${attachedBy}.` : ""} The lead is marked do not call. Check with the rep, then mark this resolved.`,
  };
}

/** The disposition and notes part of `applyCallToLead`. */
async function applyDisposition(
  tx: Tx,
  actor: Actor,
  call: Call,
  agent: string | null,
  attachedBy: string | null,
): Promise<CallLeadWork> {
  const leadId = call.leadId!;
  const attached = attachedBy ? `, attached by ${attachedBy}` : "";
  const set: Partial<typeof calls.$inferInsert> = {};
  const applied: Applied[] = [];
  const notes: string[] = [];
  const freshNotes = call.notes && call.notes !== call.timelineNotes ? call.notes : null;
  const disposition = call.disposition;
  const newDisposition = Boolean(disposition) && normalizeDisposition(disposition) !== normalizeDisposition(call.handledDisposition);

  let change: LeadChange | null = null;
  // Unit 2.3b: "Wrong / Bad Number" also puts the lead on Review, once per call.
  let wrongNumber: { organizationId: string | null; phone: string | null } | null = null;
  // Unit 3.25 (call-outcome-prompt.md rule 2): the outcome a person already logged for this call, when the
  // disposition maps to a different status than the lead has: then it is noted only, and logs no outcome.
  let alreadyLogged: PersonOutcome | null = null;
  if (newDisposition && disposition) {
    const rule = dispositionRule(disposition);
    const status = rule?.status ?? null;
    // Not for do not call: the contact asked not to be contacted, which marks the lead (the sticky flag,
    // all-features.md rules 2 and 5) whatever outcome the rep logged first.
    if (status && status !== "do_not_call") {
      // The lead's lock first (the call's is held; the usual call-before-lead order), so a person's
      // outcome being saved right now is either read here or waits until this change is done.
      const [locked] = await tx.select({ status: leads.status }).from(leads).where(eq(leads.id, leadId)).for("update").limit(1);
      if (locked && locked.status !== status) alreadyLogged = await personOutcomeForCall(tx, call);
    }
    const flagsWrongNumber = Boolean(rule?.wrongNumber) && !(await hasOpenWrongNumberItem(tx, call.id));
    const onReview = flagsWrongNumber ? " The number is on Review as a wrong number." : "";
    const by = `${agent ? ` by ${agent}` : ""}${attached}`;
    const withNotes = (head: string) => clip(freshNotes ? `${head}\nCall notes: ${freshNotes}` : head);
    change = (lead) => {
      if (flagsWrongNumber) wrongNumber = { organizationId: lead.organizationId, phone: lead.phone };
      if (rule && !status) {
        // Listed as note only ("Pipedrive: Call"): recorded, no status change.
        notes.push(`disposition '${disposition}' noted (no status change)`);
        return {
          set: {},
          history: {
            kind: "note",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "justcall",
            note: withNotes(`JustCall disposition '${disposition}' set${by}; it doesn't change the status.`),
          },
        };
      }
      if (!status) {
        notes.push(`disposition '${disposition}' not mapped`);
        return {
          set: {},
          history: {
            kind: "note",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "justcall",
            note: withNotes(
              `JustCall disposition '${disposition}' is not mapped to a status.${
                attachedBy ? ` Call${agent ? ` by ${agent},` : ""} attached by ${attachedBy}.` : ""
              }`,
            ),
          },
        };
      }
      if (lead.status === status) {
        notes.push(`status already ${status}`);
        // Unit 3.7a-1 (done rule follow-up.md 6, "every attempt and outcome lands on the timeline"):
        // the disposition is the rep's log of this call, so it is on the timeline even when it
        // repeats the status (No answer on the Day 3 call), with or without notes.
        return {
          set: {},
          history: {
            kind: "note",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "justcall",
            note: withNotes(`JustCall disposition '${disposition}' set${by}; the status was already ${statusLabel(status)}.${onReview}`),
          },
        };
      }
      if (alreadyLogged) {
        // Unit 3.25 (call-outcome-prompt.md rule 2): the rep answered first; this call's outcome is theirs.
        // The disposition is kept on the call (handledDisposition below) and noted; the status stays.
        notes.push(`outcome already logged as ${alreadyLogged.status}; status kept`);
        return {
          set: {},
          history: {
            kind: "note",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "justcall",
            note: withNotes(
              `JustCall disposition '${disposition}'${by} for this call; the outcome was already logged by ${
                alreadyLogged.name ?? "someone"
              } as ${statusLabel(alreadyLogged.status)}.${onReview}`,
            ),
          },
        };
      }
      notes.push(`status ${lead.status} -> ${status}`);
      // Run 3 (R04): a disposition carries no meeting time, so an agreed time left from before isn't the meeting's.
      const stale = clearStaleAgreedTime(status, lead.agreedTime);
      return {
        // Sticky: a disposition can set do-not-call, never clear it
        // (applyLeadChangeInTx keeps the flag whatever is set here).
        set: { status, doNotCall: lead.doNotCall || status === "do_not_call", ...stale.set },
        history: {
          kind: "status_change",
          fromStatus: lead.status,
          toStatus: status,
          source: "justcall",
          note: withNotes(`JustCall disposition '${disposition}' set${by}.${onReview}${stale.line ? ` ${stale.line}` : ""}`),
        },
      };
    };
    set.handledDisposition = disposition;
    if (freshNotes) set.timelineNotes = freshNotes;
  } else if (freshNotes) {
    change = (lead) => {
      notes.push("notes added");
      return {
        set: {},
        history: {
          kind: "note",
          fromStatus: lead.status,
          toStatus: lead.status,
          source: "justcall",
          note: clip(
            `JustCall call notes${agent || attachedBy ? ` (${[agent, attachedBy && `attached by ${attachedBy}`].filter(Boolean).join(", ")})` : ""}: ${freshNotes}`,
          ),
        },
      };
    };
    set.timelineNotes = freshNotes;
  }

  // Unit 3.7a-1 (done rules follow-up.md 1 and 6): a disposition that maps to a
  // status is the rep's log of the call's outcome, so the follow-up engine sets
  // the lead's next step. When: the call's start (Day 1 of a track is the day
  // of the call, even if the disposition is set later). Who: the call's agent.
  // Unit 3.25: not when a person already logged this call's outcome (noted only, above).
  const loggedRule = newDisposition && disposition ? dispositionRule(disposition) : null;
  const mapped = loggedRule?.status ?? null;
  // Unit 3.27: a wrong number ("Wrong / Bad Number", Not connected plus a Review item) sets no default next step.
  const logged =
    mapped && !alreadyLogged ? { outcome: { at: call.startedAt ?? new Date(), byUserId: call.agentUserId, wrongNumber: Boolean(loggedRule?.wrongNumber) } } : {};
  let outcome: AppliedLeadChange | null = null;
  if (change) {
    outcome = await applyLeadChangeInTx(tx, actor, leadId, change, logged);
    if (outcome.row) applied.push({ leadId, outcome });
  }
  // After the lead's lock and change (a lead in Trash threw above, so it gets no item).
  const flagged = wrongNumber as { organizationId: string | null; phone: string | null } | null;
  if (flagged && disposition && outcome) {
    // Unit 3.2a (done rule notifications.md 1(b)): the lead's rep is told.
    const { notified } = await insertReviewItemsInTx(
      tx,
      [
        {
          organizationId: flagged.organizationId,
          leadId,
          reason: WRONG_NUMBER_REASON,
          details: wrongNumberDetails(call, disposition, agent, attachedBy, flagged.phone),
        },
      ],
      notificationActorOf(actor),
    );
    publishNotifiedWith(applied, leadId, outcome, notified);
    notes.push("wrong number; review item added");
  }
  return { set, applied, notes };
}

/** An outcome a person logged on the lead, and who (`personOutcomeForCall`). */
interface PersonOutcome {
  status: LeadStatus;
  name: string | null;
}

/**
 * Unit 3.25 (docs/done/call-outcome-prompt.md rule 2: "if the rep answers
 * first, a later disposition for the same call does not log a second
 * outcome"): the first outcome a person logged for this call, or null. As on
 * the lead's Calls panel (`assignCallOutcomes`, src/lib/call-outcome.ts): a
 * call that asks for an outcome (`callAsksOutcome`: not incoming, not missed)
 * owns the outcomes people logged on its lead from its start
 * (`coalesce(started_at, created_at)`) up to the start of the lead's next such
 * call. A person's outcome is a `status_change` row that logged one
 * (`logsOutcome`), made in the CRM (`source` manual) by a person
 * (`changed_by_id`); JustCall's own rows have none.
 */
async function personOutcomeForCall(tx: Tx, call: Call): Promise<PersonOutcome | null> {
  if (!call.leadId || !callAsksOutcome(call)) return null;
  const from = call.startedAt ?? call.createdAt;
  const callStart = sql`coalesce(${calls.startedAt}, ${calls.createdAt})`;
  const nextCall = tx
    .select({ at: sql`min(${callStart})` })
    .from(calls)
    .where(
      and(
        eq(calls.leadId, call.leadId),
        ne(calls.id, call.id),
        or(isNull(calls.direction), ne(calls.direction, "incoming")),
        eq(calls.missed, false),
        gt(callStart, from),
      ),
    );
  const [row] = await tx
    .select({ status: leadStatusHistory.toStatus, name: users.name, email: users.email })
    .from(leadStatusHistory)
    .leftJoin(users, eq(leadStatusHistory.changedById, users.id))
    .where(
      and(
        eq(leadStatusHistory.leadId, call.leadId),
        eq(leadStatusHistory.kind, "status_change"),
        eq(leadStatusHistory.logsOutcome, true),
        eq(leadStatusHistory.source, "manual"),
        isNotNull(leadStatusHistory.changedById),
        gte(leadStatusHistory.createdAt, from),
        lt(leadStatusHistory.createdAt, sql`coalesce((${nextCall}), 'infinity'::timestamptz)`),
      ),
    )
    .orderBy(asc(leadStatusHistory.createdAt))
    .limit(1);
  if (!row) return null;
  return { status: row.status, name: row.email ? displayName({ name: row.name, email: row.email }) : null };
}

/** The Review reason a "Wrong / Bad Number" disposition adds (unit 2.3b; in the enum since 1.4). */
export const WRONG_NUMBER_REASON = "wrong_number" as const;

/** An open wrong-number item for this call already: a repeat or a re-set disposition adds no second one. */
async function hasOpenWrongNumberItem(tx: Tx, callId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.reason, WRONG_NUMBER_REASON),
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.details} ->> 'callId' = ${callId}`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * A wrong-number item's details: the call (id, number, who, when, the
 * disposition) and the lead's phone when it was reported, so Review can say
 * whether it has been changed since.
 */
function wrongNumberDetails(
  call: Call,
  disposition: string,
  agent: string | null,
  attachedBy: string | null,
  leadPhone: string | null,
): Record<string, unknown> {
  const phone = call.contactPhone ?? call.contactNumberRaw;
  const number = call.contactPhone ? formatPhone(call.contactPhone) : (call.contactNumberRaw ?? "an unknown number");
  const at = (call.startedAt ?? new Date()).toISOString();
  return {
    callId: call.id,
    justcallCallId: call.justcallCallId,
    source: call.source,
    phone,
    leadPhone,
    direction: call.direction,
    disposition,
    agentEmail: call.agentEmail,
    agentName: agent,
    agentUserId: call.agentUserId,
    at,
    ...(attachedBy ? { attachedBy } : {}),
    note: `${agent ?? "The rep"} set '${disposition}' on a JustCall call ${callPreposition(call.direction)} ${number}, ${formatEasternMoment(at)}${
      attachedBy ? `, attached by ${attachedBy}` : ""
    }. Fix or remove the phone on the organization's record, then mark this resolved.`,
  };
}

function callPreposition(direction: string | null): "from" | "to" | "with" {
  return direction === "incoming" ? "from" : direction === "outgoing" ? "to" : "with";
}

/**
 * "Missed call from (609) 520-0900, Dec 19, 2026, 2:58 PM ET (after hours:
 * Call arrived after your working hours)." on the lead's timeline (unit 2.3b).
 */
export function missedCallNote(
  call: Pick<Call, "contactPhone" | "contactNumberRaw" | "startedAt" | "callType" | "missedReason">,
  attachedBy: string | null = null,
): string {
  const number = call.contactPhone ? formatPhone(call.contactPhone) : (call.contactNumberRaw ?? "an unknown number");
  const when = call.startedAt ? `, ${formatEasternMoment(call.startedAt)}` : "";
  const label = missedCallLabel(call.callType, call.missedReason);
  const reason = call.missedReason?.trim();
  const why = label && reason && label !== reason ? `${label}: ${reason}` : (reason ?? label);
  return `Missed call from ${number}${when}${why ? ` (${why})` : ""}.${attachedBy ? ` Attached by ${attachedBy}.` : ""}`;
}

function clip(note: string): string {
  return note.length <= NOTE_MAX ? note : `${note.slice(0, NOTE_MAX - 1)}…`;
}
