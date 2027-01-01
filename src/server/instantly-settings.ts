import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { getDb } from "@/db/client";
import { instantlyWebhookEvents, instantlyWebhooks, users } from "@/db/schema";
import { listedInstantlyEvents, type InstantlyEventRule } from "@/lib/instantly-events";
import type {
  InstantlyConnectionView,
  InstantlyDeliveryView,
  InstantlyOtherWebhookView,
  InstantlyOverview,
} from "@/lib/instantly-types";
import { isUuid } from "@/lib/lead-query";
import { statusLabel } from "@/lib/statuses";
import { requireAdmin } from "@/server/auth";
import { audit } from "./audit";
import { ConflictError, NotConfiguredError, NotFoundError } from "./errors";
import { hashInstantlySecret } from "./instantly";
import {
  INSTANTLY_NOT_CONFIGURED_MESSAGE,
  InstantlyApiError,
  instantlyClientFromEnv,
  type InstantlyClient,
  type InstantlyWebhookInfo,
} from "./instantly-api";
import { displayName } from "./lead-summary";

/**
 * Settings → Instantly (unit 2.7, done rules instantly.md 2 and 7). Admins
 * only: every function starts with `requireAdmin()`, so a rep calling a
 * Server Action directly gets ForbiddenError.
 *
 * "Connect webhooks" creates one subscription in Instantly
 * (`POST /api/v2/webhooks`, event type `all_events`, which is the only way to
 * receive auto-replies as well) pointing at `<AUTH_URL>/api/instantly/webhook`,
 * with a new random secret in the `Authorization` header Instantly sends with
 * every delivery. The secret is never shown or stored; only its SHA-256 is
 * (`instantly_webhooks`), which is what the webhook checks. "Remove" deletes
 * the subscription in Instantly and refuses its secret from then on.
 *
 * The API key is read from the server's environment (`INSTANTLY_API_KEY`) and
 * never leaves the server (done rule instantly.md 7).
 */

const SUBSCRIPTION_NAME = "ProperlyPR CRM";
const EVENT_TYPE = "all_events";
const RECENT_DELIVERIES = 20;
/** How long Settings → Instantly waits for Instantly's list of webhooks. */
const OVERVIEW_WAIT_MS = 6_000;
export const INSTANTLY_WEBHOOK_PATH = "/api/instantly/webhook";

type ClientFactory = () => InstantlyClient | null;
let clientFactory: ClientFactory = () => instantlyClientFromEnv();

/** Tests: use this client instead of the one from the environment (null restores it). */
export function setInstantlyClientForTests(factory: ClientFactory | null): void {
  clientFactory = factory ?? (() => instantlyClientFromEnv());
}

/** The client the Instantly screens use (the environment's, or the tests' stand-in); null when not set up. */
export function currentInstantlyClient(): InstantlyClient | null {
  return clientFactory();
}

function requireClient(): InstantlyClient {
  const client = clientFactory();
  if (!client) throw new NotConfiguredError(INSTANTLY_NOT_CONFIGURED_MESSAGE);
  return client;
}

/**
 * Where Instantly should post: `AUTH_URL` (each environment's public URL,
 * docs/deployment.md) plus the webhook's path. A production build never takes
 * it from the request's Host headers; locally (`npm run dev`, tests) the
 * address the request came to.
 */
export async function instantlyWebhookUrl(): Promise<string | null> {
  const configured = process.env.AUTH_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) return `${configured.replace(/\/+$/, "")}${INSTANTLY_WEBHOOK_PATH}`;
  if (process.env.NODE_ENV === "production") return null;
  try {
    const list = await headers();
    const host = list.get("x-forwarded-host") ?? list.get("host");
    if (!host) return null;
    const proto = list.get("x-forwarded-proto")?.split(",")[0]?.trim() || (host.startsWith("localhost") ? "http" : "https");
    return `${proto}://${host}${INSTANTLY_WEBHOOK_PATH}`;
  } catch {
    return null;
  }
}

function effectOf(rule: InstantlyEventRule): string {
  if (rule.status) return `Timeline entry; status to ${statusLabel(rule.status)} (never backwards)`;
  if (rule.doNotEmail) return "Timeline entry; marks do not email and removes them from Instantly's campaigns";
  if (rule.bounce) return "Timeline entry; Review item “email bounced”";
  return "Timeline entry";
}

async function loadConnections(): Promise<
  { id: string; instantlyId: string; eventType: string; targetUrl: string; createdAt: Date; createdByName: string | null }[]
> {
  const db = await getDb();
  const rows = await db
    .select({
      id: instantlyWebhooks.id,
      instantlyId: instantlyWebhooks.instantlyId,
      eventType: instantlyWebhooks.eventType,
      targetUrl: instantlyWebhooks.targetUrl,
      createdAt: instantlyWebhooks.createdAt,
      creatorName: users.name,
      creatorEmail: users.email,
    })
    .from(instantlyWebhooks)
    .leftJoin(users, eq(instantlyWebhooks.createdById, users.id))
    .where(isNull(instantlyWebhooks.removedAt))
    .orderBy(desc(instantlyWebhooks.createdAt));
  return rows.map((r) => ({
    ...r,
    createdByName: r.creatorEmail ? displayName({ name: r.creatorName, email: r.creatorEmail }) : null,
  }));
}

function connectionView(
  row: Awaited<ReturnType<typeof loadConnections>>[number],
  remote: InstantlyWebhookInfo[] | null,
): InstantlyConnectionView {
  const found = remote?.find((w) => w.id === row.instantlyId);
  return {
    id: row.id,
    instantlyId: row.instantlyId,
    eventType: row.eventType,
    targetUrl: row.targetUrl,
    createdAt: row.createdAt.toISOString(),
    createdByName: row.createdByName,
    remoteState: remote === null ? "unknown" : !found ? "missing" : found.status === -1 ? "disabled" : "active",
    disableReason: found?.disableReason ?? null,
  };
}

function messageOf(error: unknown): string {
  return error instanceof InstantlyApiError ? error.message : "Instantly couldn't be reached.";
}

/** The connection, what Instantly says about it, the events handled and the latest deliveries. */
export async function getInstantlyOverview(): Promise<InstantlyOverview> {
  await requireAdmin();
  const db = await getDb();
  const client = clientFactory();
  const [connections, deliveries, webhookUrl] = await Promise.all([
    loadConnections(),
    db
      .select({
        id: instantlyWebhookEvents.id,
        eventType: instantlyWebhookEvents.eventType,
        leadEmail: instantlyWebhookEvents.leadEmail,
        outcome: instantlyWebhookEvents.outcome,
        httpStatus: instantlyWebhookEvents.httpStatus,
        detail: instantlyWebhookEvents.detail,
        campaignRemoval: instantlyWebhookEvents.campaignRemoval,
        createdAt: instantlyWebhookEvents.createdAt,
      })
      .from(instantlyWebhookEvents)
      .orderBy(desc(instantlyWebhookEvents.createdAt), desc(instantlyWebhookEvents.id))
      .limit(RECENT_DELIVERIES),
    instantlyWebhookUrl(),
  ]);

  let remote: InstantlyWebhookInfo[] | null = null;
  let remoteError: string | null = null;
  if (client) {
    // The page doesn't wait on a slow Instantly: past a few seconds it shows
    // the connection as "couldn't be asked" and says why.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new InstantlyApiError("timeout", `Instantly didn't answer within ${OVERVIEW_WAIT_MS / 1000} seconds.`)),
        OVERVIEW_WAIT_MS,
      );
    });
    try {
      remote = await Promise.race([client.listWebhooks(), tooSlow]);
    } catch (error) {
      remoteError = messageOf(error);
    } finally {
      clearTimeout(timer);
    }
  }
  const ours = new Set(connections.map((c) => c.instantlyId));
  const others: InstantlyOtherWebhookView[] = (remote ?? [])
    .filter((w) => !ours.has(w.id))
    .map((w) => ({ id: w.id, name: w.name, targetUrl: w.targetUrl, eventType: w.eventType, active: w.status !== -1 }));

  return {
    configured: client !== null,
    webhookUrl,
    connections: connections.map((c) => connectionView(c, remote)),
    others,
    remoteError,
    events: listedInstantlyEvents().map(({ type, rule }) => ({ type, effect: effectOf(rule) })),
    deliveries: deliveries.map(
      (d): InstantlyDeliveryView => ({
        id: d.id,
        eventType: d.eventType,
        leadEmail: d.leadEmail,
        outcome: d.outcome as InstantlyDeliveryView["outcome"],
        httpStatus: d.httpStatus,
        detail: d.detail,
        campaignRemoval: typeof d.campaignRemoval?.status === "string" ? d.campaignRemoval.status : null,
        at: d.createdAt.toISOString(),
      }),
    ),
  };
}

/**
 * "Connect webhooks": one subscription for every event, with a new secret.
 * Refused while one is connected and still in Instantly; one that Instantly
 * no longer has is marked removed first, so connecting again repairs it.
 */
export async function connectInstantlyWebhooks(): Promise<InstantlyConnectionView> {
  const admin = await requireAdmin();
  const client = requireClient();
  const targetUrl = await instantlyWebhookUrl();
  if (!targetUrl) {
    throw new NotConfiguredError("This server doesn't know its public address. Set AUTH_URL in its variables first.");
  }
  const db = await getDb();
  const conflict = () => new ConflictError("Webhooks are already connected. Remove the connection first to connect again.");
  const activeRows = (reader: Pick<typeof db, "select">) =>
    reader
      .select({ id: instantlyWebhooks.id, instantlyId: instantlyWebhooks.instantlyId })
      .from(instantlyWebhooks)
      .where(isNull(instantlyWebhooks.removedAt));

  // Instantly is called outside any transaction, so a slow or rate-limited
  // answer never holds a database connection or lock.
  const active = await activeRows(db);
  if (active.length) {
    const remote = await client.listWebhooks();
    const gone = active.filter((a) => !remote.some((w) => w.id === a.instantlyId));
    if (gone.length < active.length) throw conflict();
    const now = new Date();
    for (const g of gone) {
      await db
        .update(instantlyWebhooks)
        .set({ removedAt: now, removedById: admin.id, updatedAt: now })
        .where(and(eq(instantlyWebhooks.id, g.id), isNull(instantlyWebhooks.removedAt)));
    }
  }
  const secret = randomBytes(32).toString("base64url");
  const created = await client.createWebhook({
    name: SUBSCRIPTION_NAME,
    targetUrl,
    eventType: EVENT_TYPE,
    headers: { Authorization: `Bearer ${secret}` },
  });
  let id: string;
  try {
    id = await db.transaction(async (tx) => {
      // Two admins clicking at once keep one subscription, not two: the
      // second finds the first's row here and gives its own up.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('properlypr:instantly-connect'))`);
      if ((await activeRows(tx)).length) throw conflict();
      const [row] = await tx
        .insert(instantlyWebhooks)
        .values({
          instantlyId: created.id,
          eventType: EVENT_TYPE,
          targetUrl,
          secretHash: hashInstantlySecret(secret),
          createdById: admin.id,
        })
        .returning({ id: instantlyWebhooks.id });
      // Unit 6.3: never the secret or its hash.
      await audit(tx, {
        actor: admin,
        action: "settings.instantly_connected",
        target: { type: "settings", id: "instantly_webhooks", label: "Instantly webhooks" },
        after: { eventType: EVENT_TYPE, targetUrl },
        details: { connectionId: row.id, replacedGone: active.length },
      });
      return row.id;
    });
  } catch (error) {
    // Don't leave a subscription in Instantly whose secret nobody knows.
    await client.deleteWebhook(created.id).catch((deleteError: unknown) => {
      // It would only post deliveries that are refused (401); say so, so an admin can delete it in Instantly.
      console.error(
        `Instantly: couldn't delete the webhook ${created.id} that was just created and not kept; delete it in Instantly (Settings → Webhooks).`,
        deleteError instanceof Error ? deleteError.message : deleteError,
      );
    });
    throw error;
  }
  const row = (await loadConnections()).find((c) => c.id === id)!;
  return connectionView(row, null);
}

/**
 * "Remove": deletes the subscription in Instantly (already gone there is
 * fine) and refuses its secret from now on. If Instantly can't be reached the
 * connection stays and the admin is told; nothing is half done.
 */
export async function removeInstantlyWebhook(connectionId: string): Promise<void> {
  const admin = await requireAdmin();
  if (typeof connectionId !== "string" || !isUuid(connectionId)) throw new NotFoundError("That connection no longer exists.");
  const client = requireClient();
  const db = await getDb();
  const [row] = await db
    .select({ id: instantlyWebhooks.id, instantlyId: instantlyWebhooks.instantlyId, removedAt: instantlyWebhooks.removedAt })
    .from(instantlyWebhooks)
    .where(eq(instantlyWebhooks.id, connectionId))
    .limit(1);
  if (!row || row.removedAt) throw new NotFoundError("That connection no longer exists.");
  await client.deleteWebhook(row.instantlyId);
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(instantlyWebhooks)
      .set({ removedAt: now, removedById: admin.id, updatedAt: now })
      .where(eq(instantlyWebhooks.id, connectionId));
    await audit(tx, {
      actor: admin,
      action: "settings.instantly_webhook_removed",
      target: { type: "settings", id: "instantly_webhooks", label: "Instantly webhooks" },
      before: { removedAt: null },
      after: { removedAt: now },
      details: { connectionId },
    });
  });
}
