import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { apiRequests, leads, users, webhookDeliveries, webhooks, type Webhook, type WebhookDelivery } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import {
  WEBHOOK_EVENT_NAMES,
  type WebhookDeliveryView,
  type WebhookEventName,
  type WebhookView,
} from "@/lib/public-api-types";
import { requireAdmin } from "@/server/auth";
import { audit, auditDiff } from "./audit";
import { ConflictError, InvalidInputError, NotFoundError } from "./errors";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";
import { loadApiCall, loadApiEmail, loadApiLeads, type ApiItem } from "./public-api";
import { decryptToken, encryptToken } from "./token-crypto";

/**
 * Webhooks (unit 6.2, done rule platform.md 6; docs/api.md "Webhooks").
 *
 * An admin registers a URL with a secret on Settings → Webhooks and picks
 * events. When one happens, `enqueueWebhookEventInTx` writes one
 * `webhook_deliveries` row per active webhook that wants it, in the same
 * transaction as the change, with the payload as the API returns the
 * resource at that moment: if the change rolls back, nothing is sent, and no
 * network call ever happens inside a database transaction.
 *
 * The `webhooks.deliver` job (src/server/job-list.ts, every 10 s on the
 * in-app timer) claims due rows and posts them, signed:
 *
 *   X-ProperlyPR-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *   X-ProperlyPR-Event: <event>
 *   X-ProperlyPR-Delivery: <delivery id>
 *
 * A 2xx within 10 seconds is delivered. Anything else is tried again after
 * 1, 5, 15 and 60 minutes, then every hour, until 24 hours after the event;
 * then it is failed. Settings shows each webhook's last 20 deliveries with
 * the answer, and Retry now and Send test post at once.
 *
 * Where the events come from (each in the writer's transaction):
 * - `lead.created`: src/server/organizations.ts (Add organization, and
 *   "Create lead from this call"), src/server/imports.ts (`writePlan`: the
 *   CSV import and N8N's new organizations), src/server/campaign-import.ts
 *   (Sales Dialer contacts).
 * - `lead.status_changed` and `lead.rep_assigned`: `applyLeadChangeInTx`
 *   (src/server/leads.ts), which every status and rep change passes through,
 *   and the follow-up engine's own moves (`moveStatus`, src/server/follow-up.ts).
 * - `call.logged`: the JustCall webhook, when a call's "call completed"
 *   event first arrives (src/server/justcall.ts, `applyCallEvent`).
 * - `email.reply_received`: an email from a lead stored on the lead, by the
 *   inbox poll or attached from Review (src/server/mailbox-poll.ts,
 *   `recordOnLeadInTx`).
 */

type Db = Database | Tx;

export const WEBHOOK_TIMEOUT_MS = 10_000;
/** How long after the event a delivery keeps being tried. */
export const WEBHOOK_WINDOW_MS = 24 * 60 * 60_000;
/** The waits after the 1st, 2nd, 3rd and 4th failed try; every hour after that. */
export const WEBHOOK_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const HOURLY_MS = 60 * 60_000;
/** A sender holds a claimed delivery this long (longer than one post can take). */
const CLAIM_MS = 2 * 60_000;
/** Deliveries one job run posts at most, and how many at once. */
const BATCH = 60;
const CONCURRENCY = 6;
const RESPONSE_BODY_MAX = 500;
const RECENT_DELIVERIES = 20;
const URL_MAX = 2000;
const SECRET_MIN = 16;
const SECRET_MAX = 200;
const SECRET_PREFIX_LENGTH = 10;
export const TEST_EVENT = "webhook.test";

const creators = alias(users, "creators");

/** The delay before the next try after `attempts` failed tries. */
export function webhookBackoffMs(attempts: number): number {
  return WEBHOOK_BACKOFF_MS[attempts - 1] ?? HOURLY_MS;
}

/** The signature header's value for a body sent at `t` (Unix seconds). */
export function signWebhookBody(secret: string, body: string, t: number): string {
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`, "utf8").digest("hex");
  return `t=${t},v1=${v1}`;
}

function secretContext(webhookId: string): string {
  return `webhook-secret:${webhookId}`;
}

function isEvent(value: unknown): value is WebhookEventName {
  return typeof value === "string" && (WEBHOOK_EVENT_NAMES as readonly string[]).includes(value);
}

// --- Writing deliveries (in the change's transaction) ------------------------------

/**
 * One delivery per active webhook subscribed to `event`, for each item
 * `dataFor` returns (only called when some webhook wants the event, so a CRM
 * with no webhooks pays one small query). Returns how many rows it wrote.
 */
export async function enqueueWebhookEventInTx(
  tx: Db,
  event: WebhookEventName,
  dataFor: () => Promise<ApiItem[]>,
): Promise<number> {
  const hooks = await tx
    .select({ id: webhooks.id })
    .from(webhooks)
    .where(and(eq(webhooks.active, true), sql`${event} = any(${webhooks.events})`));
  if (!hooks.length) return 0;
  const items = await dataFor();
  if (!items.length) return 0;
  const now = new Date();
  const rows = items.flatMap((data) => {
    const eventId = randomUUID();
    const payload = { id: eventId, event, created_at: now.toISOString(), data };
    return hooks.map((h) => ({ webhookId: h.id, eventId, event, payload, nextAt: now, createdAt: now, updatedAt: now }));
  });
  for (let i = 0; i < rows.length; i += 500) await tx.insert(webhookDeliveries).values(rows.slice(i, i + 500));
  return rows.length;
}

/** `lead.created` for leads this transaction created. */
export async function webhookLeadsCreatedInTx(tx: Db, leadIds: readonly string[]): Promise<void> {
  if (!leadIds.length) return;
  await enqueueWebhookEventInTx(tx, "lead.created", () => loadApiLeads(tx, leadIds));
}

/**
 * `lead.status_changed` / `lead.rep_assigned` for a change to an existing
 * lead. Not for a lead created in this same transaction (its `lead.created`,
 * written at the end of that transaction, already carries the final status
 * and rep): such a lead's `created_at` is the transaction's `now()`.
 */
export async function webhookLeadChangedInTx(
  tx: Db,
  event: "lead.status_changed" | "lead.rep_assigned",
  leadId: string,
  extra: ApiItem,
): Promise<void> {
  await enqueueWebhookEventInTx(tx, event, async () => {
    const [fresh] = await tx
      .select({ createdHere: sql<boolean>`${leads.createdAt} = now()` })
      .from(leads)
      .where(eq(leads.id, leadId))
      .limit(1);
    if (!fresh || fresh.createdHere === true || String(fresh.createdHere) === "t") return [];
    const [lead] = await loadApiLeads(tx, [leadId]);
    return lead ? [{ ...lead, ...extra }] : [];
  });
}

/** `call.logged` for a call whose "call completed" event just arrived. */
export async function webhookCallLoggedInTx(tx: Db, callId: string): Promise<void> {
  await enqueueWebhookEventInTx(tx, "call.logged", async () => {
    const call = await loadApiCall(tx, callId);
    return call ? [call] : [];
  });
}

/** `email.reply_received` for an email from a lead now on the lead. */
export async function webhookReplyReceivedInTx(tx: Db, receivedEmailId: string): Promise<void> {
  await enqueueWebhookEventInTx(tx, "email.reply_received", async () => {
    const email = await loadApiEmail(tx, receivedEmailId);
    return email ? [email] : [];
  });
}

// --- Posting ---------------------------------------------------------------------

interface Attempt {
  ok: boolean;
  responseStatus: number | null;
  responseBody: string | null;
  error: string | null;
}

async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < max) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text.slice(0, max);
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return `No answer within ${WEBHOOK_TIMEOUT_MS / 1000} seconds.`;
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
    const detail = cause?.code ?? cause?.message ?? error.message;
    return `Couldn't reach the URL (${String(detail).slice(0, 200)}).`;
  }
  return "Couldn't reach the URL.";
}

/** Posts one delivery, signed. Never throws. */
async function post(webhook: Webhook, delivery: WebhookDelivery, fetcher: typeof fetch): Promise<Attempt> {
  let secret: string;
  try {
    secret = decryptToken(webhook.secretEncrypted, secretContext(webhook.id));
  } catch {
    return {
      ok: false,
      responseStatus: null,
      responseBody: null,
      error: "The webhook's secret can't be read on this server (was AUTH_SECRET changed?). Delete the webhook and add it again.",
    };
  }
  const body = JSON.stringify(delivery.payload);
  const t = Math.floor(Date.now() / 1000);
  try {
    const response = await fetcher(webhook.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "ProperlyPR-CRM-Webhooks/1",
        "X-ProperlyPR-Event": delivery.event,
        "X-ProperlyPR-Delivery": delivery.id,
        "X-ProperlyPR-Signature": signWebhookBody(secret, body, t),
      },
      body,
      // A redirect isn't followed (the signed body would go somewhere the admin didn't register); it counts as a failure.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      cache: "no-store",
    });
    const text = await readCapped(response, RESPONSE_BODY_MAX).catch(() => "");
    const ok = response.status >= 200 && response.status < 300;
    return {
      ok,
      responseStatus: response.status,
      responseBody: text,
      error: ok ? null : response.status >= 300 && response.status < 400 ? `Answered with a redirect (${response.status}); redirects aren't followed.` : `Answered ${response.status}.`,
    };
  } catch (error) {
    return { ok: false, responseStatus: null, responseBody: null, error: errorText(error) };
  }
}

/** Saves what a try did: delivered, tried again later with backoff, or failed past the 24 hours (or a test). */
async function recordAttempt(db: Database, delivery: WebhookDelivery, lockedUntil: Date, attempt: Attempt, now: Date) {
  const attempts = delivery.attempts + 1;
  const base = {
    attempts,
    lastAttemptAt: now,
    responseStatus: attempt.responseStatus,
    responseBody: attempt.responseBody,
    lastError: attempt.error,
    lockedUntil: null,
    updatedAt: now,
  };
  let set: Partial<typeof webhookDeliveries.$inferInsert>;
  if (attempt.ok) {
    set = { ...base, status: "delivered", deliveredAt: now, nextAt: null };
  } else {
    const next = new Date(now.getTime() + webhookBackoffMs(attempts));
    const expired = delivery.test || next.getTime() > delivery.createdAt.getTime() + WEBHOOK_WINDOW_MS;
    set = expired ? { ...base, status: "failed", nextAt: null } : { ...base, status: "pending", nextAt: next };
  }
  // Only while this sender still holds it (a run that outlived its claim doesn't overwrite a newer one).
  await db
    .update(webhookDeliveries)
    .set(set)
    .where(and(eq(webhookDeliveries.id, delivery.id), eq(webhookDeliveries.lockedUntil, lockedUntil)));
  return set.status as WebhookDeliveryView["status"];
}

async function sendClaimed(
  db: Database,
  claimed: WebhookDelivery[],
  lockedUntil: Date,
  fetcher: typeof fetch,
): Promise<Record<WebhookDeliveryView["status"], number>> {
  const counts = { delivered: 0, pending: 0, failed: 0 };
  if (!claimed.length) return counts;
  const hooks = await db
    .select()
    .from(webhooks)
    .where(inArray(webhooks.id, [...new Set(claimed.map((d) => d.webhookId))]));
  const byId = new Map(hooks.map((h) => [h.id, h]));
  let next = 0;
  const worker = async () => {
    while (next < claimed.length) {
      const delivery = claimed[next++]!;
      const hook = byId.get(delivery.webhookId);
      if (!hook) continue;
      const attempt = await post(hook, delivery, fetcher);
      const status = await recordAttempt(db, delivery, lockedUntil, attempt, new Date());
      counts[status]++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, claimed.length) }, worker));
  return counts;
}

/**
 * The `webhooks.deliver` job: fails what is past its 24 hours (a paused
 * webhook's deliveries wait, then fail the same way), then claims up to 60
 * due deliveries of active webhooks (`FOR UPDATE SKIP LOCKED`, and a claim
 * time), and posts them, six at a time.
 */
export async function runWebhookDeliveries({
  db,
  now = new Date(),
  fetcher = fetch,
}: {
  db: Database;
  now?: Date;
  fetcher?: typeof fetch;
}): Promise<Record<string, number>> {
  const expired = await db
    .update(webhookDeliveries)
    .set({ status: "failed", nextAt: null, lastError: sql`coalesce(${webhookDeliveries.lastError} || ' ', '') || 'Not delivered within 24 hours.'`, updatedAt: now })
    .where(
      and(
        eq(webhookDeliveries.status, "pending"),
        lt(webhookDeliveries.createdAt, new Date(now.getTime() - WEBHOOK_WINDOW_MS)),
        or(isNull(webhookDeliveries.lockedUntil), lte(webhookDeliveries.lockedUntil, now)),
      ),
    )
    .returning({ id: webhookDeliveries.id });
  const lockedUntil = new Date(now.getTime() + CLAIM_MS);
  const due = db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(
      and(
        eq(webhookDeliveries.status, "pending"),
        lte(webhookDeliveries.nextAt, now),
        eq(webhooks.active, true),
        or(isNull(webhookDeliveries.lockedUntil), lte(webhookDeliveries.lockedUntil, now)),
      ),
    )
    .orderBy(asc(webhookDeliveries.nextAt), asc(webhookDeliveries.createdAt))
    .limit(BATCH)
    .for("update", { of: webhookDeliveries, skipLocked: true });
  const claimed = await db
    .update(webhookDeliveries)
    .set({ lockedUntil })
    .where(
      and(
        inArray(webhookDeliveries.id, due),
        eq(webhookDeliveries.status, "pending"),
        or(isNull(webhookDeliveries.lockedUntil), lte(webhookDeliveries.lockedUntil, now)),
      ),
    )
    .returning();
  claimed.sort((a, b) => (a.nextAt?.getTime() ?? 0) - (b.nextAt?.getTime() ?? 0) || a.createdAt.getTime() - b.createdAt.getTime());
  const counts = await sendClaimed(db, claimed, lockedUntil, fetcher);
  return { sent: claimed.length, delivered: counts.delivered, retrying: counts.pending, failed: counts.failed, expired: expired.length };
}

/** Claims one delivery (not delivered, not being sent) and posts it now: Retry now and Send test. */
async function sendNow(db: Database, deliveryId: string, fetcher: typeof fetch = fetch): Promise<void> {
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + CLAIM_MS);
  const claimed = await db
    .update(webhookDeliveries)
    .set({ lockedUntil })
    .where(
      and(
        eq(webhookDeliveries.id, deliveryId),
        ne(webhookDeliveries.status, "delivered"),
        or(isNull(webhookDeliveries.lockedUntil), lte(webhookDeliveries.lockedUntil, now)),
      ),
    )
    .returning();
  if (!claimed.length) {
    const [row] = await db.select({ status: webhookDeliveries.status }).from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId)).limit(1);
    if (!row) throw new NotFoundError("That delivery no longer exists.");
    if (row.status === "delivered") throw new ConflictError("That delivery was already delivered.");
    throw new ConflictError("That delivery is being sent right now. Look again in a moment.");
  }
  await sendClaimed(db, claimed, lockedUntil, fetcher);
}

/** The nightly clean-up (`api.purge`): API request logs and finished deliveries older than 30 days. */
export async function runApiPurge({ db, now = new Date() }: { db: Database; now?: Date }): Promise<Record<string, number>> {
  const before = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
  const requests = await db.delete(apiRequests).where(lt(apiRequests.createdAt, before)).returning({ id: apiRequests.id });
  const deliveries = await db
    .delete(webhookDeliveries)
    .where(and(lt(webhookDeliveries.createdAt, before), ne(webhookDeliveries.status, "pending")))
    .returning({ id: webhookDeliveries.id });
  return { apiRequests: requests.length, deliveries: deliveries.length };
}

// --- Settings → Webhooks (admins) --------------------------------------------------

function deliveryView(d: WebhookDelivery): WebhookDeliveryView {
  return {
    id: d.id,
    event: d.event,
    test: d.test,
    status: d.status as WebhookDeliveryView["status"],
    attempts: d.attempts,
    createdAt: d.createdAt.toISOString(),
    lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null,
    nextAt: d.status === "pending" ? (d.nextAt?.toISOString() ?? null) : null,
    responseStatus: d.responseStatus,
    responseBody: d.responseBody,
    lastError: d.lastError,
  };
}

async function loadWebhooks(db: Database, onlyId?: string): Promise<WebhookView[]> {
  const rows = await db
    .select({ hook: webhooks, creatorName: creators.name, creatorEmail: creators.email })
    .from(webhooks)
    .leftJoin(creators, eq(webhooks.createdById, creators.id))
    .where(onlyId ? eq(webhooks.id, onlyId) : undefined)
    .orderBy(desc(webhooks.createdAt));
  return Promise.all(
    rows.map(async ({ hook, creatorName, creatorEmail }) => {
      const deliveries = await db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.webhookId, hook.id))
        .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
        .limit(RECENT_DELIVERIES);
      return {
        id: hook.id,
        url: hook.url,
        events: hook.events.filter(isEvent),
        active: hook.active,
        secretPrefix: hook.secretPrefix,
        createdAt: hook.createdAt.toISOString(),
        createdByName: creatorEmail ? displayName({ name: creatorName, email: creatorEmail }) : null,
        deliveries: deliveries.map(deliveryView),
      };
    }),
  );
}

async function loadOne(db: Database, id: string): Promise<WebhookView> {
  const [view] = await loadWebhooks(db, id);
  if (!view) throw new NotFoundError("That webhook no longer exists.");
  return view;
}

/** Every webhook, newest first, each with its latest 20 deliveries. */
export async function listWebhooks(): Promise<WebhookView[]> {
  await requireAdmin();
  return loadWebhooks(await getDb());
}

/** An http(s) URL without a user name or password, and not a link-local address (cloud metadata). */
export function readWebhookUrl(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new InvalidInputError("Give the URL the CRM should post to.");
  if (text.length > URL_MAX) throw new InvalidInputError(`URLs can be up to ${URL_MAX} characters.`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InvalidInputError("That isn't a URL. Start it with https://.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InvalidInputError("The URL must start with https:// or http://.");
  if (url.username || url.password) throw new InvalidInputError("Leave the user name and password out of the URL; the signature proves it is the CRM.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^169\.254\./.test(host) || /^fe80:/i.test(host) || host === "metadata.google.internal") {
    throw new InvalidInputError("That address is reserved for the server's own use.");
  }
  return url.toString();
}

function readEvents(value: unknown): WebhookEventName[] {
  const list = Array.isArray(value) ? value : [];
  const events = WEBHOOK_EVENT_NAMES.filter((e) => list.includes(e));
  if (list.some((e) => !isEvent(e))) throw new InvalidInputError("One of the events isn't one the CRM sends.");
  if (!events.length) throw new InvalidInputError("Pick at least one event.");
  return events;
}

function readSecret(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  if (text.length < SECRET_MIN || text.length > SECRET_MAX) {
    throw new InvalidInputError(`A secret must be ${SECRET_MIN} to ${SECRET_MAX} characters, or leave it empty for the CRM to make one.`);
  }
  if (/[^\x21-\x7e]/.test(text)) throw new InvalidInputError("Use letters, digits and punctuation only in the secret (no spaces).");
  return text;
}

export interface WebhookInput {
  url: string;
  events: string[];
  /** Empty: the CRM makes one and shows it once. */
  secret?: string;
}

/** Registers a webhook. `secret` is in the answer only when the CRM made it (shown once). */
export async function createWebhook(input: WebhookInput): Promise<{ webhook: WebhookView; secret: string | null }> {
  const admin = await requireAdmin();
  const url = readWebhookUrl(input?.url);
  const events = readEvents(input?.events);
  const typed = readSecret(input?.secret);
  const secret = typed ?? `whsec_${randomBytes(32).toString("base64url")}`;
  const id = randomUUID();
  const secretEncrypted = encryptToken(secret, secretContext(id));
  const db = await getDb();
  await db.transaction(async (tx) => {
    await tx.insert(webhooks).values({
      id,
      url,
      events,
      secretEncrypted,
      secretPrefix: secret.slice(0, SECRET_PREFIX_LENGTH),
      active: true,
      createdById: admin.id,
    });
    // Batch 6 merge (done rule platform.md 7): an audit row in the same transaction; never the secret.
    await audit(tx, {
      actor: admin,
      action: "webhook.created",
      target: { type: "webhook", id, label: webhookAuditLabel(url) },
      after: { url: webhookAuditLabel(url), events, active: true },
      // Not named "secret…": the audit writer drops any key that looks like a secret.
      details: { signingKeyMadeByCrm: !typed },
    });
  });
  return { webhook: await loadOne(db, id), secret: typed ? null : secret };
}

/**
 * Batch 6 merge: how the audit log names a webhook: its scheme and host only,
 * then "/…" when the address goes on. The path, the query string and the
 * credentials can each carry a receiver's token (Slack and Zapier put theirs
 * in the path), and audit rows are kept forever. The row's id still says which
 * webhook it was.
 */
function webhookAuditLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const more = (parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search !== "" || parsed.hash !== "" ? "/…" : "";
    return `${parsed.protocol}//${parsed.host}${more}`;
  } catch {
    return "(an address that could not be read)";
  }
}

function readId(id: unknown): string {
  if (typeof id !== "string" || !isUuid(id)) throw new NotFoundError("That webhook no longer exists.");
  return id;
}

/** Changes a webhook's URL and events (the secret stays). */
export async function updateWebhook(webhookId: string, input: { url: string; events: string[] }): Promise<WebhookView> {
  const admin = await requireAdmin();
  const id = readId(webhookId);
  const url = readWebhookUrl(input?.url);
  const events = readEvents(input?.events);
  const db = await getDb();
  const row = await db.transaction(async (tx) => {
    const [before] = await tx.select({ url: webhooks.url, events: webhooks.events }).from(webhooks).where(eq(webhooks.id, id)).for("update").limit(1);
    if (!before) return null;
    const [updated] = await tx.update(webhooks).set({ url, events, updatedAt: new Date() }).where(eq(webhooks.id, id)).returning({ id: webhooks.id });
    // Batch 6 merge (done rule platform.md 7): what changed, in the same transaction.
    const changes = auditDiff(
      { url: webhookAuditLabel(before.url), events: before.events },
      { url: webhookAuditLabel(url), events },
    );
    if (changes || before.url !== url) {
      await audit(tx, {
        actor: admin,
        action: "webhook.edited",
        target: { type: "webhook", id, label: webhookAuditLabel(url) },
        ...(changes ?? { before: null, after: null }),
        // The label hides the path and query string, so say when only those changed.
        details: before.url !== url && !changes?.after.url ? { fullAddressChanged: true } : null,
      });
    }
    return updated;
  });
  if (!row) throw new NotFoundError("That webhook no longer exists.");
  return loadOne(db, id);
}

/** Pauses (no new events; pending ones wait) or resumes a webhook. */
export async function setWebhookActive(webhookId: string, active: boolean): Promise<WebhookView> {
  const admin = await requireAdmin();
  const id = readId(webhookId);
  const db = await getDb();
  const row = await db.transaction(async (tx) => {
    const [before] = await tx.select({ url: webhooks.url, active: webhooks.active }).from(webhooks).where(eq(webhooks.id, id)).for("update").limit(1);
    if (!before) return null;
    const [updated] = await tx
      .update(webhooks)
      .set({ active: active === true, updatedAt: new Date() })
      .where(eq(webhooks.id, id))
      .returning({ id: webhooks.id });
    // Batch 6 merge (done rule platform.md 7).
    if (before.active !== (active === true)) {
      await audit(tx, {
        actor: admin,
        action: active === true ? "webhook.resumed" : "webhook.paused",
        target: { type: "webhook", id, label: webhookAuditLabel(before.url) },
        before: { active: before.active },
        after: { active: active === true },
      });
    }
    return updated;
  });
  if (!row) throw new NotFoundError("That webhook no longer exists.");
  return loadOne(db, id);
}

/** Deletes a webhook and its delivery log. */
export async function deleteWebhook(webhookId: string): Promise<void> {
  const admin = await requireAdmin();
  const id = readId(webhookId);
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(webhooks)
      .where(eq(webhooks.id, id))
      .returning({ id: webhooks.id, url: webhooks.url, events: webhooks.events, active: webhooks.active });
    if (!row) throw new NotFoundError("That webhook no longer exists.");
    // Batch 6 merge (done rule platform.md 7, "deletions").
    await audit(tx, {
      actor: admin,
      action: "webhook.deleted",
      target: { type: "webhook", id, label: webhookAuditLabel(row.url) },
      before: { url: webhookAuditLabel(row.url), events: row.events, active: row.active },
    });
  });
}

/** Send test: a `webhook.test` delivery, posted at once (paused or not), tried once. */
export async function sendWebhookTest(webhookId: string): Promise<WebhookView> {
  const admin = await requireAdmin();
  const id = readId(webhookId);
  const db = await getDb();
  const [hook] = await db.select({ id: webhooks.id, url: webhooks.url }).from(webhooks).where(eq(webhooks.id, id)).limit(1);
  if (!hook) throw new NotFoundError("That webhook no longer exists.");
  const now = new Date();
  const eventId = randomUUID();
  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(webhookDeliveries)
      .values({
        webhookId: id,
        eventId,
        event: TEST_EVENT,
        test: true,
        payload: {
          id: eventId,
          event: TEST_EVENT,
          created_at: now.toISOString(),
          data: { message: "A test from the ProperlyPR CRM.", webhook_id: id, sent_by: displayName(admin) },
        },
        nextAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: webhookDeliveries.id });
    // Batch 6 merge (done rule platform.md 7): Send test is an admin's action; the answer stays in the delivery log.
    await audit(tx, {
      actor: admin,
      action: "webhook.test_sent",
      target: { type: "webhook", id, label: webhookAuditLabel(hook.url) },
      details: { deliveryId: inserted.id, eventId },
    });
    return inserted;
  });
  await sendNow(db, row.id);
  return loadOne(db, id);
}

/** Retry now: posts a pending or failed delivery at once. */
export async function retryWebhookDelivery(deliveryId: string): Promise<WebhookView> {
  const admin = await requireAdmin();
  if (typeof deliveryId !== "string" || !isUuid(deliveryId)) throw new NotFoundError("That delivery no longer exists.");
  const db = await getDb();
  const [row] = await db
    .select({ webhookId: webhookDeliveries.webhookId, event: webhookDeliveries.event, status: webhookDeliveries.status, url: webhooks.url })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhookDeliveries.webhookId, webhooks.id))
    .where(eq(webhookDeliveries.id, deliveryId))
    .limit(1);
  if (!row) throw new NotFoundError("That delivery no longer exists.");
  // Batch 6 merge (done rule platform.md 7): Retry now is an admin's action (the outcome is in the delivery log).
  await audit(db, {
    actor: admin,
    action: "webhook.delivery_retried",
    target: { type: "webhook", id: row.webhookId, label: webhookAuditLabel(row.url) },
    details: { deliveryId, event: row.event, statusBefore: row.status },
  });
  await sendNow(db, deliveryId);
  return loadOne(db, row.webhookId);
}
