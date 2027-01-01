import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb } from "@/db/client";
import { n8nKeys, n8nPushLog, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import type { N8nKeyView, N8nOverview, N8nPushView } from "@/lib/n8n-types";
import { requireAdmin } from "@/server/auth";
import { audit } from "./audit";
import { ConflictError, InvalidInputError, NotFoundError } from "./errors";
import { displayName } from "./lead-summary";
import { hashN8nKey } from "./n8n";

/**
 * Settings → N8N (unit 2.5, done rule n8n.md 6): one key per N8N workflow,
 * created and revoked by an admin. Every function starts with
 * `requireAdmin()`, so a rep calling a Server Action directly gets
 * `ForbiddenError`.
 *
 * A key is "n8n_" and 32 random bytes in base64url. Only its SHA-256 hash and
 * its first characters (to tell keys apart) are stored; the whole key is
 * returned once, by `createN8nKey`, and can't be shown again. Revoking keeps
 * the row (its pushes in the log still name it) and refuses the key from then
 * on. Nothing here contacts anyone.
 */

const NAME_MAX = 80;
const PREFIX_LENGTH = 12;
const RECENT_PUSHES = 20;

const creators = alias(users, "creators");
const revokers = alias(users, "revokers");

function nameOf(row: { name: string | null; email: string | null }): string | null {
  return row.email ? displayName({ name: row.name, email: row.email }) : null;
}

async function loadKeys(): Promise<N8nKeyView[]> {
  const db = await getDb();
  const rows = await db
    .select({
      id: n8nKeys.id,
      workflowName: n8nKeys.workflowName,
      keyPrefix: n8nKeys.keyPrefix,
      createdAt: n8nKeys.createdAt,
      lastUsedAt: n8nKeys.lastUsedAt,
      revokedAt: n8nKeys.revokedAt,
      creatorName: creators.name,
      creatorEmail: creators.email,
      revokerName: revokers.name,
      revokerEmail: revokers.email,
    })
    .from(n8nKeys)
    .leftJoin(creators, eq(n8nKeys.createdById, creators.id))
    .leftJoin(revokers, eq(n8nKeys.revokedById, revokers.id))
    .orderBy(sql`${n8nKeys.revokedAt} is not null`, desc(n8nKeys.createdAt));
  return rows.map((r) => ({
    id: r.id,
    workflowName: r.workflowName,
    keyPrefix: r.keyPrefix,
    createdAt: r.createdAt.toISOString(),
    createdByName: nameOf({ name: r.creatorName, email: r.creatorEmail }),
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    revokedAt: r.revokedAt?.toISOString() ?? null,
    revokedByName: nameOf({ name: r.revokerName, email: r.revokerEmail }),
  }));
}

/** The keys (active first, then revoked; newest first) and the latest pushes, for the admin screen. */
export async function getN8nOverview(): Promise<N8nOverview> {
  await requireAdmin();
  const db = await getDb();
  const [keys, pushes] = await Promise.all([
    loadKeys(),
    db
      .select({
        id: n8nPushLog.id,
        workflowName: n8nPushLog.workflowName,
        kind: n8nPushLog.kind,
        outcome: n8nPushLog.outcome,
        httpStatus: n8nPushLog.httpStatus,
        detail: n8nPushLog.detail,
        createdAt: n8nPushLog.createdAt,
      })
      .from(n8nPushLog)
      .orderBy(desc(n8nPushLog.createdAt), desc(n8nPushLog.id))
      .limit(RECENT_PUSHES),
  ]);
  return {
    keys,
    pushes: pushes.map(
      (p): N8nPushView => ({
        id: p.id,
        workflowName: p.workflowName,
        kind: p.kind,
        outcome: p.outcome as N8nPushView["outcome"],
        httpStatus: p.httpStatus,
        detail: p.detail,
        at: p.createdAt.toISOString(),
      }),
    ),
  };
}

/** A new key for a workflow. The whole key is in the answer, once; it isn't stored. */
export async function createN8nKey(workflowName: string): Promise<{ key: N8nKeyView; secret: string }> {
  const admin = await requireAdmin();
  const name = typeof workflowName === "string" ? workflowName.replace(/\s+/g, " ").trim() : "";
  if (!name) throw new InvalidInputError("Name the workflow the key is for.");
  if (name.length > NAME_MAX) throw new InvalidInputError(`Workflow names can be up to ${NAME_MAX} characters.`);
  const db = await getDb();
  const secret = `n8n_${randomBytes(32).toString("base64url")}`;
  const id = await db.transaction(async (tx) => {
    // One active key per workflow name, so the timeline's "N8N (name)" says which workflow it was.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('properlypr:n8n-key-names'))`);
    const [same] = await tx
      .select({ id: n8nKeys.id })
      .from(n8nKeys)
      .where(and(isNull(n8nKeys.revokedAt), sql`lower(${n8nKeys.workflowName}) = ${name.toLowerCase()}`))
      .limit(1);
    if (same) {
      throw new ConflictError(`"${name}" already has a key. Revoke it first, or give this workflow another name.`);
    }
    const [row] = await tx
      .insert(n8nKeys)
      .values({ workflowName: name, keyHash: hashN8nKey(secret), keyPrefix: secret.slice(0, PREFIX_LENGTH), createdById: admin.id })
      .returning({ id: n8nKeys.id });
    // Unit 6.3: the key's name and prefix only; never the key or its hash.
    await audit(tx, {
      actor: admin,
      action: "n8n_key.created",
      target: { type: "n8n_key", id: row.id, label: name },
      after: { workflowName: name, keyPrefix: secret.slice(0, PREFIX_LENGTH) },
    });
    return row.id;
  });
  const key = (await loadKeys()).find((k) => k.id === id)!;
  return { key, secret };
}

/** Revokes a key: every push with it is refused from now on. Revoking twice changes nothing. */
export async function revokeN8nKey(keyId: string): Promise<N8nKeyView> {
  const admin = await requireAdmin();
  if (typeof keyId !== "string" || !isUuid(keyId)) throw new NotFoundError("That key no longer exists.");
  const db = await getDb();
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ revokedAt: n8nKeys.revokedAt, workflowName: n8nKeys.workflowName, keyPrefix: n8nKeys.keyPrefix })
      .from(n8nKeys)
      .where(eq(n8nKeys.id, keyId))
      .for("update")
      .limit(1);
    const [updated] = await tx
      .update(n8nKeys)
      .set({ revokedAt: sql`coalesce(${n8nKeys.revokedAt}, ${now})`, revokedById: sql`coalesce(${n8nKeys.revokedById}, ${admin.id}::uuid)`, updatedAt: now })
      .where(eq(n8nKeys.id, keyId))
      .returning({ id: n8nKeys.id });
    // Unit 6.3: only the revoke that changed something is a row (revoking twice changes nothing).
    if (updated && before && !before.revokedAt) {
      await audit(tx, {
        actor: admin,
        action: "n8n_key.revoked",
        target: { type: "n8n_key", id: keyId, label: before.workflowName },
        before: { revokedAt: null },
        after: { revokedAt: now },
        details: { keyPrefix: before.keyPrefix },
      });
    }
    return updated;
  });
  if (!row) throw new NotFoundError("That key no longer exists.");
  return (await loadKeys()).find((k) => k.id === keyId)!;
}
