import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, justcallWebhookEvents, leads, organizations, reviewItems, users, type Call } from "@/db/schema";
import { normalizeDisposition, statusForDisposition } from "@/lib/justcall-dispositions";
import { formatPhone, normalizePhone } from "@/lib/phone";
import { statusLabel } from "@/lib/statuses";
import { formatEasternMoment } from "@/lib/time";
import { NotFoundError } from "./errors";
import { displayName } from "./lead-summary";
import { applyLeadChangeInTx, JUSTCALL_ACTOR, publishAppliedChange, type Actor, type LeadChange, type Tx } from "./leads";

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
 *    for admins only.
 * 5. Disposition → status (src/lib/justcall-dispositions.ts) through
 *    `applyLeadChangeInTx` as `JUSTCALL_ACTOR` (timeline source "justcall",
 *    no author), so the change is published live exactly like a manual one.
 *    Do-not-call stays sticky: nothing here can clear it. A call to a lead
 *    that is already do-not-call is recorded with a timeline note. The lead's
 *    rep is never changed here. `applyCallToLead` is that step on its own, so
 *    a person attaching a call from Review (src/server/call-review.ts, unit
 *    2.2) goes through exactly the same code.
 *
 * Nothing here calls, texts, emails or exports anyone.
 */

type Env = Partial<Record<string, string | undefined>>;

export const SIGNATURE_HEADER = "x-justcall-signature";
export const SIGNATURE_VERSION_HEADER = "x-justcall-signature-version";
export const TIMESTAMP_HEADER = "x-justcall-request-timestamp";
/** A delivery whose timestamp is further than this from now is refused. */
export const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
/** Call payloads are a few KB; AI-report events with transcripts are larger but not subscribed to. */
export const WEBHOOK_MAX_BYTES = 1_000_000;
const NOTE_MAX = 2000;
const CANDIDATE_IDS_MAX = 50;

export type CallFamily = "justcall" | "sales_dialer";
type EventKind = "completed" | "updated";

/** The events this webhook acts on. Anything else is answered 200 and recorded as ignored. */
export const HANDLED_EVENTS: Readonly<Record<string, { family: CallFamily; kind: EventKind }>> = {
  "call.completed": { family: "justcall", kind: "completed" },
  "call.updated": { family: "justcall", kind: "updated" },
  "sd.call_completed": { family: "sales_dialer", kind: "completed" },
  "sd.call_updated": { family: "sales_dialer", kind: "updated" },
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
  startedAt?: Date | null;
  durationSeconds?: number | null;
  recordingUrl?: string;
  disposition?: string | null;
  notes?: string | null;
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
    facts.startedAt = utcInstant(data.call_date, data.call_time);
    const durations = isRecord(data.call_duration) ? data.call_duration : {};
    facts.durationSeconds = seconds(family === "sales_dialer" ? info.duration : durations.total_duration);
    const disposition = text(info.disposition);
    if (disposition) facts.disposition = disposition;
    const notes = text(info.notes);
    if (notes) facts.notes = notes;
  } else {
    if ("disposition" in info) facts.disposition = text(info.disposition);
    if ("notes" in info) facts.notes = text(info.notes);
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

type Applied = { leadId: string; outcome: Awaited<ReturnType<typeof applyLeadChangeInTx>> };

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
      return { duplicate: true, outcome: "duplicate" as const, detail: "Already handled.", applied: [] as Applied[] };
    }
    const finish = async (outcome: "processed" | "ignored", detail: string, callId: string | null, applied: Applied[]) => {
      await tx
        .update(justcallWebhookEvents)
        .set({ outcome, detail, callId, updatedAt: new Date() })
        .where(eq(justcallWebhookEvents.id, event.id));
      return { duplicate: false, outcome, detail, applied };
    };
    if (!spec || !facts) return finish("ignored", `The ${type} event isn't one this webhook acts on.`, null, []);
    if (!facts.callId) return finish("ignored", "The event has no call id.", null, []);
    const work = await applyCallEvent(tx, type, spec, facts, data, eventAt);
    return finish("processed", work.detail, work.callId, work.applied);
  });

  // After the commit, as every other writer does: open screens update now.
  for (const { leadId, outcome } of done.applied) {
    try {
      await publishAppliedChange(db, JUSTCALL_ACTOR, leadId, outcome);
    } catch (error) {
      // Saved; only the live update failed. Screens catch up on their next refresh.
      log.error(`JustCall webhook: the change to lead ${leadId} was saved but couldn't be published live.`, error);
    }
  }
  return { duplicate: done.duplicate, outcome: done.outcome, detail: done.detail };
}

async function applyCallEvent(
  tx: Tx,
  type: string,
  spec: { family: CallFamily; kind: EventKind },
  facts: CallFacts,
  data: Json,
  eventAt: Date,
): Promise<{ callId: string; detail: string; applied: Applied[] }> {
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
    rawPayload: { ...stored.rawPayload, [type]: data },
  };
  if (facts.callSid) set.callSid = facts.callSid;
  if (facts.recordingUrl) set.recordingUrl = facts.recordingUrl;
  if (spec.kind === "completed") {
    set.contactNumberRaw = facts.contactNumber ?? null;
    set.contactPhone = normalizePhone(facts.contactNumber);
    set.justcallNumber = facts.justcallNumber ?? null;
    set.agentEmail = facts.agentEmail ?? null;
    set.agentName = facts.agentName ?? null;
    set.direction = facts.direction ?? null;
    set.startedAt = facts.startedAt ?? null;
    set.durationSeconds = facts.durationSeconds ?? null;
    set.endedAt =
      facts.startedAt && facts.durationSeconds != null ? new Date(facts.startedAt.getTime() + facts.durationSeconds * 1000) : null;
    set.agentUserId = null;
    if (facts.agentEmail) {
      const [agent] = await tx.select({ id: users.id }).from(users).where(eq(users.email, facts.agentEmail)).limit(1);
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
  const notes: string[] = [];
  const applied: Applied[] = [];

  // Matching: once, when the number first arrives.
  let newlyMatched = false;
  if (call.matchStatus === "pending" && spec.kind === "completed") {
    const match = await matchLeads(tx, call.contactPhone);
    if (match.ids.length === 1) {
      set.matchStatus = call.matchStatus = "matched";
      set.leadId = call.leadId = match.ids[0];
      newlyMatched = true;
      notes.push(`matched lead ${match.ids[0]}`);
    } else {
      set.matchStatus = call.matchStatus = match.total === 0 ? "unmatched" : "multiple";
      await tx.insert(reviewItems).values({
        reason: match.total === 0 ? "unmatched_call" : "multi_match_call",
        details: await reviewDetails(tx, call, match),
      });
      notes.push(match.total === 0 ? "matched no lead; review item added" : `matched ${match.total} leads; review item added`);
    }
  }

  if (call.matchStatus === "matched" && call.leadId) {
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

  await tx
    .update(calls)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(calls.id, stored.id));
  return { callId: stored.id, detail: `${type} for call ${facts.callId}: ${notes.join("; ") || "stored"}.`, applied };
}

/** Leads (not in Trash) with this ten-digit number. */
async function matchLeads(tx: Tx, phone: string | null): Promise<{ ids: string[]; total: number }> {
  if (!phone) return { ids: [], total: 0 };
  const where = and(eq(leads.phone, phone), isNull(leads.deletedAt), isNull(organizations.deletedAt));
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
 * - one that maps to the status the lead already has: the notes as a `note`,
 *   if there are new ones;
 * - one that isn't mapped: a `note` saying so (plus new notes);
 * - new notes with no new disposition: a `note` with them.
 *
 * Every row has `source: justcall`. The lead's rep is never changed. Throws
 * `NotFoundError` if the lead is in Trash. The caller saves `set` on the call
 * and publishes `applied` after its commit.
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
    const outcome = await applyLeadChangeInTx(tx, actor, leadId, (lead) =>
      lead.doNotCall
        ? {
            set: {},
            history: {
              kind: "note",
              fromStatus: lead.status,
              toStatus: lead.status,
              source: "justcall",
              note: clip(
                `Call received for a do-not-call lead.${
                  agent ? ` JustCall call by ${agent}${attached}.` : attachedBy ? ` Attached by ${attachedBy}.` : ""
                }`,
              ),
            },
          }
        : { set: {}, history: null },
    );
    if (outcome.row) {
      work.applied.push({ leadId, outcome });
      work.notes.push("do-not-call lead noted");
    }
  }
  const dispositionWork = await applyDisposition(tx, actor, call, agent, attachedBy);
  Object.assign(work.set, dispositionWork.set);
  work.applied.push(...dispositionWork.applied);
  work.notes.push(...dispositionWork.notes);
  return work;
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
  if (newDisposition && disposition) {
    const status = statusForDisposition(disposition);
    const by = `${agent ? ` by ${agent}` : ""}${attached}`;
    const withNotes = (head: string) => clip(freshNotes ? `${head}\nCall notes: ${freshNotes}` : head);
    change = (lead) => {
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
        if (!freshNotes) return { set: {}, history: null };
        return {
          set: {},
          history: {
            kind: "note",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "justcall",
            note: withNotes(`JustCall disposition '${disposition}' set${by}; the status was already ${statusLabel(status)}.`),
          },
        };
      }
      notes.push(`status ${lead.status} -> ${status}`);
      return {
        // Sticky: a disposition can set do-not-call, never clear it
        // (applyLeadChangeInTx keeps the flag whatever is set here).
        set: { status, doNotCall: lead.doNotCall || status === "do_not_call" },
        history: {
          kind: "status_change",
          fromStatus: lead.status,
          toStatus: status,
          source: "justcall",
          note: withNotes(`JustCall disposition '${disposition}' set${by}.`),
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

  if (change) {
    const outcome = await applyLeadChangeInTx(tx, actor, leadId, change);
    if (outcome.row) applied.push({ leadId, outcome });
  }
  return { set, applied, notes };
}

function clip(note: string): string {
  return note.length <= NOTE_MAX ? note : `${note.slice(0, NOTE_MAX - 1)}…`;
}
