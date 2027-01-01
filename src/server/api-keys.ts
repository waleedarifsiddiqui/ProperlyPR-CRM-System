import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { apiKeys, apiRequests, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import type { ApiKeyView, ApiRequestView } from "@/lib/public-api-types";
import { requireAdmin } from "@/server/auth";
import { audit } from "./audit";
import { InvalidInputError, NotFoundError } from "./errors";
import { displayName } from "./lead-summary";

/**
 * Settings → API keys (unit 6.2, done rule platform.md 4): keys for the
 * read-only public API, made and revoked by an admin, in the shape of N8N's
 * keys (src/server/n8n-keys.ts): a name, "ppr_" and 32 random bytes in
 * base64url, stored as its SHA-256 hash with the first 12 characters for
 * display, the whole key returned once by `createApiKey`, revoking keeps the
 * row. Every admin function starts with `requireAdmin()`, so a rep calling a
 * Server Action directly gets `ForbiddenError`.
 *
 * `authenticateApiKey` is the check the API runs on every request (no
 * session): the presented key's hash looked up, then compared in constant
 * time. `lastUsedAt` is written at most once a minute per key.
 */

const NAME_MAX = 80;
const PREFIX_LENGTH = 12;
export const API_KEY_RECENT_REQUESTS = 20;
/** "Last used" is written at most this often per key. */
export const LAST_USED_EVERY_MS = 60_000;

const creators = alias(users, "creators");
const revokers = alias(users, "revokers");

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

function nameOf(row: { name: string | null; email: string | null }): string | null {
  return row.email ? displayName({ name: row.name, email: row.email }) : null;
}

export interface PresentedKey {
  id: string;
  name: string;
  revoked: boolean;
}

/**
 * The key a request presented, or null when it is none of the CRM's. The
 * hash is looked up by its unique index and then compared with
 * `timingSafeEqual`, so the answer doesn't depend on how much of it matched.
 */
export async function authenticateApiKey(db: Database, presented: string): Promise<PresentedKey | null> {
  if (!presented || presented.length > 200) return null;
  const hash = hashApiKey(presented);
  const [row] = await db
    .select({ id: apiKeys.id, name: apiKeys.name, keyHash: apiKeys.keyHash, revokedAt: apiKeys.revokedAt })
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hash))
    .limit(1);
  if (!row) return null;
  const given = Buffer.from(hash, "hex");
  const stored = Buffer.from(row.keyHash, "hex");
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;
  return { id: row.id, name: row.name, revoked: row.revokedAt !== null };
}

const globalForKeys = globalThis as typeof globalThis & { __properlyprApiKeyUsed?: Map<string, number> };

/** Sets the key's "last used", unless this process did so less than a minute ago (and the database agrees). */
export async function touchApiKey(db: Database, keyId: string, now: Date): Promise<void> {
  const written = (globalForKeys.__properlyprApiKeyUsed ??= new Map());
  const last = written.get(keyId);
  if (last !== undefined && now.getTime() - last < LAST_USED_EVERY_MS) return;
  written.set(keyId, now.getTime());
  const before = new Date(now.getTime() - LAST_USED_EVERY_MS);
  await db
    .update(apiKeys)
    .set({ lastUsedAt: now })
    .where(and(eq(apiKeys.id, keyId), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, before))));
}

async function loadKeys(db: Database, onlyId?: string): Promise<ApiKeyView[]> {
  const rows = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      keyPrefix: apiKeys.keyPrefix,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
      creatorName: creators.name,
      creatorEmail: creators.email,
      revokerName: revokers.name,
      revokerEmail: revokers.email,
    })
    .from(apiKeys)
    .leftJoin(creators, eq(apiKeys.createdById, creators.id))
    .leftJoin(revokers, eq(apiKeys.revokedById, revokers.id))
    .where(onlyId ? eq(apiKeys.id, onlyId) : undefined)
    .orderBy(sql`${apiKeys.revokedAt} is not null`, desc(apiKeys.createdAt));
  return Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      name: r.name,
      keyPrefix: r.keyPrefix,
      createdAt: r.createdAt.toISOString(),
      createdByName: nameOf({ name: r.creatorName, email: r.creatorEmail }),
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      revokedAt: r.revokedAt?.toISOString() ?? null,
      revokedByName: nameOf({ name: r.revokerName, email: r.revokerEmail }),
      requests: await loadRequests(db, r.id),
    })),
  );
}

async function loadRequests(db: Database, keyId: string): Promise<ApiRequestView[]> {
  const rows = await db
    .select({
      id: apiRequests.id,
      method: apiRequests.method,
      path: apiRequests.path,
      status: apiRequests.status,
      ms: apiRequests.ms,
      createdAt: apiRequests.createdAt,
    })
    .from(apiRequests)
    .where(eq(apiRequests.keyId, keyId))
    .orderBy(desc(apiRequests.createdAt), desc(apiRequests.id))
    .limit(API_KEY_RECENT_REQUESTS);
  return rows.map((r) => ({ id: r.id, method: r.method, path: r.path, status: r.status, ms: r.ms, at: r.createdAt.toISOString() }));
}

/** The keys (active first, then revoked; newest first), each with its latest 20 requests. */
export async function listApiKeys(): Promise<ApiKeyView[]> {
  await requireAdmin();
  return loadKeys(await getDb());
}

/** A new key. The whole key is in the answer, once; only its hash is stored. */
export async function createApiKey(name: string): Promise<{ key: ApiKeyView; secret: string }> {
  const admin = await requireAdmin();
  const clean = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
  if (!clean) throw new InvalidInputError("Name the key after what will use it.");
  if (clean.length > NAME_MAX) throw new InvalidInputError(`Key names can be up to ${NAME_MAX} characters.`);
  const db = await getDb();
  const secret = `ppr_${randomBytes(32).toString("base64url")}`;
  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(apiKeys)
      .values({ name: clean, keyHash: hashApiKey(secret), keyPrefix: secret.slice(0, PREFIX_LENGTH), createdById: admin.id })
      .returning({ id: apiKeys.id });
    // Batch 6 merge (done rule platform.md 7, "keys"): an audit row in the same transaction, never the key or its hash.
    await audit(tx, {
      actor: admin,
      action: "api_key.created",
      target: { type: "api_key", id: inserted.id, label: clean },
      after: { name: clean, keyPrefix: secret.slice(0, PREFIX_LENGTH) },
    });
    return inserted;
  });
  const [key] = await loadKeys(db, row.id);
  return { key, secret };
}

/** Revokes a key: every request with it gets 401 from now on. Revoking twice changes nothing. */
export async function revokeApiKey(keyId: string): Promise<ApiKeyView> {
  const admin = await requireAdmin();
  if (typeof keyId !== "string" || !isUuid(keyId)) throw new NotFoundError("That key no longer exists.");
  const db = await getDb();
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ name: apiKeys.name, keyPrefix: apiKeys.keyPrefix, revokedAt: apiKeys.revokedAt })
      .from(apiKeys)
      .where(eq(apiKeys.id, keyId))
      .for("update")
      .limit(1);
    if (!before) return null;
    const [updated] = await tx
      .update(apiKeys)
      .set({
        revokedAt: sql`coalesce(${apiKeys.revokedAt}, ${now.toISOString()}::timestamptz)`,
        revokedById: sql`coalesce(${apiKeys.revokedById}, ${admin.id}::uuid)`,
        updatedAt: now,
      })
      .where(eq(apiKeys.id, keyId))
      .returning({ id: apiKeys.id });
    // Batch 6 merge (done rule platform.md 7): the first revoke is an audit row; revoking again changes nothing.
    if (before.revokedAt === null) {
      await audit(tx, {
        actor: admin,
        action: "api_key.revoked",
        target: { type: "api_key", id: keyId, label: before.name },
        before: { revokedAt: null },
        after: { revokedAt: now },
        details: { keyPrefix: before.keyPrefix },
      });
    }
    return updated;
  });
  if (!row) throw new NotFoundError("That key no longer exists.");
  const [key] = await loadKeys(db, keyId);
  return key;
}
