import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "@/db/client";
import { auditLog } from "@/db/schema";
import type { AuditAction, AuditSource, AuditTargetType } from "@/lib/audit";

/**
 * The audit log (unit 6.3; done rule docs/done/platform.md 7; docs/architecture.md,
 * "Audit log (unit 6.3)").
 *
 * Writing: `audit(tx, entry)` is the one way a row is written. Call it with
 * the transaction that makes the change, so the change and its row commit or
 * roll back together. It stores only what the caller passes as `before` and
 * `after` (the changed fields: build them with `auditDiff`), cleaned by
 * `cleanAuditValue`: secrets are dropped by key name wherever they are, and
 * every value is cut to 2,000 characters.
 *
 * Reading: `listAudit` and `exportAuditCsv` in src/server/audit-log.ts,
 * admins only. This module imports nothing from auth, so every writer
 * (the sign-in callback included) can use it.
 */

/** A transaction handle, or the database itself for writes that are a single statement (downloads, sign-ins). */
export type AuditExecutor = Pick<Database, "insert">;

/** A person (the signed-in user) or an integration / the CRM acting on its own. */
export type AuditActor =
  | { id: string; email: string; name: string | null }
  | {
      /** One of `AUDIT_SYSTEM_SOURCES` (`justcall`, `n8n`, `crm`, ...). */
      system: string;
      /** Shown after the source: "system:n8n (Prospect research)". */
      label?: string | null;
    };

export interface AuditEntry {
  actor: AuditActor;
  action: AuditAction;
  target: { type: AuditTargetType; id?: string | null; label?: string | null };
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  details?: Record<string, unknown> | null;
  source?: AuditSource;
  requestId?: string | null;
  /** Default: the column's `clock_timestamp()` (the moment the row is inserted). */
  at?: Date;
}

/** The longest a stored value may be, in characters (the brief: "truncated to 2,000 chars per value"). */
export const AUDIT_VALUE_MAX = 2000;

/**
 * Keys never stored, wherever they appear: tokens, secrets, key hashes,
 * passwords, encrypted values, OAuth verifiers, email bodies, raw payloads
 * and file bytes.
 */
const SECRET_KEY = /token|secret|hash|password|cipher|verifier|apikey|api_key|^key$|body|html|^raw|bytes$|^content$|storagekey|storage_key/i;

export function isSecretAuditKey(key: string): boolean {
  // `sizeBytes` is a file's size, not its bytes.
  if (/^sizebytes$/i.test(key)) return false;
  return SECRET_KEY.test(key);
}

function cut(text: string): string {
  return text.length > AUDIT_VALUE_MAX ? `${text.slice(0, AUDIT_VALUE_MAX - 1)}…` : text;
}

function scrub(value: unknown, depth: number): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return cut(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth > 4) return "…";
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => scrub(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretAuditKey(k) || typeof v === "function") continue;
      out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  return null;
}

/**
 * One value ready to store: secrets dropped by key name (at any depth), dates
 * as ISO strings, and no longer than 2,000 characters. A string longer than
 * that is cut with "…"; an object or list whose JSON is longer is stored as
 * its JSON text, cut the same way.
 */
export function cleanAuditValue(value: unknown): unknown {
  const clean = scrub(value, 0);
  if (clean !== null && typeof clean === "object") {
    const json = JSON.stringify(clean);
    if (json.length > AUDIT_VALUE_MAX) return cut(json);
  }
  return clean;
}

/** A record of values ready to store (each value cleaned on its own), or null when there is nothing left. */
export function cleanAuditRecord(record: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!record) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || isSecretAuditKey(key)) continue;
    out[key] = cleanAuditValue(value);
  }
  return Object.keys(out).length ? out : null;
}

/** A filter as a download's row keeps it: only the parts that are set (no nulls, empty text or lists, false, page 1). */
export function auditFilter(filter: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(filter).filter(
      ([key, value]) =>
        value !== null &&
        value !== undefined &&
        value !== "" &&
        value !== false &&
        !(Array.isArray(value) && value.length === 0) &&
        !(key === "page" && value === 1),
    ),
  );
}

function comparable(value: unknown): string {
  if (value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  return JSON.stringify(value ?? null);
}

/**
 * The fields that differ between `before` and `after` (only `keys`, when
 * given; otherwise every key of `after`), as `{ before, after }` holding
 * those fields only; null when nothing differs.
 */
export function auditDiff(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  keys?: readonly string[],
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const b = before ?? {};
  const a = after ?? {};
  const fields = keys ?? [...new Set([...Object.keys(a)])];
  const out = { before: {} as Record<string, unknown>, after: {} as Record<string, unknown> };
  for (const field of fields) {
    if (!(field in a)) continue;
    if (comparable(b[field]) === comparable(a[field])) continue;
    out.before[field] = b[field] ?? null;
    out.after[field] = a[field] ?? null;
  }
  return Object.keys(out.after).length ? out : null;
}

/** "Sehar Ali (sehar@properlypr.com)", or "system:n8n (Prospect research)". */
export function auditActorLabel(actor: AuditActor): string {
  if ("system" in actor) return actor.label ? `system:${actor.system} (${actor.label})` : `system:${actor.system}`;
  const name = actor.name?.trim();
  return name ? `${name} (${actor.email})` : actor.email;
}

/**
 * The request a bulk action runs in: every row written inside
 * `withAuditRequest(id, work)` carries `requestId = id` unless it names its
 * own, so the per-record rows of one bulk action are tied to its `bulk` row
 * without passing the id through every writer.
 */
const requestScope = new AsyncLocalStorage<string>();

export function withAuditRequest<T>(requestId: string, work: () => Promise<T>): Promise<T> {
  return requestScope.run(requestId, work);
}

/** An integration's label for the `system:<source> (label)` form: N8N's workflow, the mailbox's sender. */
export function auditActorOf(
  actor: { id: string; email: string; name: string | null } | { system: string; label?: string | null },
): AuditActor {
  if ("system" in actor) {
    return { system: actor.system, label: actor.system === "n8n" || actor.system === "mailbox" ? (actor.label ?? null) : null };
  }
  return { id: actor.id, email: actor.email, name: actor.name };
}

/** Where a system actor's change came from: a webhook, an API call, or the CRM's own jobs. */
export function auditSourceOf(actor: AuditActor): AuditSource {
  if (!("system" in actor)) return "app";
  if (actor.system === "justcall" || actor.system === "instantly") return "webhook";
  if (actor.system === "n8n") return "api";
  return "job";
}

function toRow(entry: AuditEntry): typeof auditLog.$inferInsert {
  const person = "system" in entry.actor ? null : entry.actor;
  return {
    ...(entry.at ? { at: entry.at } : {}),
    actorId: person?.id ?? null,
    actorLabel: cut(auditActorLabel(entry.actor)),
    action: entry.action,
    targetType: entry.target.type,
    targetId: entry.target.id ?? null,
    targetLabel: cut(entry.target.label?.trim() ?? ""),
    before: cleanAuditRecord(entry.before),
    after: cleanAuditRecord(entry.after),
    details: cleanAuditRecord(entry.details),
    source: entry.source ?? auditSourceOf(entry.actor),
    requestId: entry.requestId ?? requestScope.getStore() ?? null,
  };
}

/**
 * Writes one or more audit rows with `tx`, the transaction of the change
 * they record (or the database, for a download or a sign-in, which change
 * nothing else). Never throws for the content: values are cleaned and cut.
 */
export async function audit(tx: AuditExecutor, entry: AuditEntry | readonly AuditEntry[]): Promise<void> {
  const entries = Array.isArray(entry) ? (entry as readonly AuditEntry[]) : [entry as AuditEntry];
  if (!entries.length) return;
  // Big batches (a CSV import of thousands of rows) go in chunks, well under Postgres's parameter limit.
  for (let i = 0; i < entries.length; i += 500) {
    await tx.insert(auditLog).values(entries.slice(i, i + 500).map(toRow));
  }
}
