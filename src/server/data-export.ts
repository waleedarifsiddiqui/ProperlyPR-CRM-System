import { readFile } from "node:fs/promises";
import path from "node:path";
import { and, asc, desc, eq, gt, is, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { alias, getTableConfig, PgTable, type PgColumn } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import * as schema from "@/db/schema";
import { dataExports, leadFiles, leads, organizations, userEvents, users } from "@/db/schema";
import { csvCell } from "@/lib/csv";
import {
  EXPORT_HISTORY_LIMIT,
  EXPORT_KEEP_DAYS,
  isActiveExport,
  type DataExportStatus,
  type DataExportsOverview,
  type DataExportView,
} from "@/lib/data-export";
import { FILE_LINK_TTL_MS, formatFileSize } from "@/lib/files";
import { isUuid } from "@/lib/lead-query";
import { formatEastern } from "@/lib/tasks";
import { easternParts } from "@/lib/time";
import { audit } from "./audit";
import { requireAdmin, type CurrentUser } from "./auth";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors";
import { exportKeyFor, getExportStorage, type ExportStorage } from "./export-storage";
import { jobErrorText } from "./jobs";
import { makeFileToken } from "./lead-files";
import { ZipWriter } from "./zip-writer";

/**
 * The full export (unit 6.4; done rule platform.md 8, "Admins see all, kept
 * forever; export = every table as CSV in a zip"; docs/architecture.md "Full
 * export (unit 6.4)").
 *
 * - Starting (`startDataExport`, POST /api/exports): admins only; one row in
 *   `data_exports` with status `requested`. Refused while another export is
 *   requested or running (the partial unique index `data_exports_one_active`
 *   makes that hold even for two clicks at once).
 * - Building (`runExportBuildJob`, the `exports.build` job on the in-app
 *   timer, src/server/job-list.ts; the start route also runs the job once
 *   straight after answering, so it begins at once): claims the oldest
 *   requested row, then writes one CSV per table of the Drizzle schema (every
 *   `pgTable`, so tables added later are included without a change here),
 *   files.csv (the lead files with download links) and README.txt into a zip
 *   that streams to disk (src/server/zip-writer.ts, src/server/export-storage.ts).
 *   Tables are read in pages of BATCH rows by primary key (keyset, no
 *   OFFSET). After each page the row's progress and its lease
 *   (`locked_until`) are updated; a run whose lease ran out (the server
 *   stopped) is marked failed by the next run or the next look at the card.
 * - Columns never exported: any whose name contains token, secret, hash,
 *   refresh, access or password, the column `permission_evidence`, and any
 *   with `enc` as a word of its name (`refresh_token_enc`). Listed in the
 *   README and on docs/architecture.md.
 * - Downloading (`openExportDownload`, GET /api/exports/:id/download): any
 *   admin ("Admins see all"), for 7 days; then the `exports.purge` job
 *   deletes the zip and the row stays as history.
 * - Audit: one `user_events` row (`data_export`) when an export is made, and
 *   one each time a zip is downloaded, with the admin as actor and subject.
 */

/** Rows read per page of a table. */
export const EXPORT_BATCH = 1000;
/** A running export's lease; renewed after every page, so it only runs out when the server stopped. */
const LEASE_MS = 2 * 60_000;
/** The lease while the finished zip uploads to the bucket (one long step). */
const UPLOAD_LEASE_MS = 30 * 60_000;
/** A request the job never picked up (the timer off, the server stopped) is failed after this. */
const REQUEST_STALE_MS = 15 * 60_000;
/** Partial zips left by a stopped server are deleted by the purge after this. */
const PARTIAL_MAX_AGE_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const STOPPED_TEXT = "The export stopped before it finished (the server restarted). Start it again.";
const NEVER_STARTED_TEXT = "The export never started (the server's timer didn't pick it up). Start it again.";

// --- which tables and columns -------------------------------------------------------------

const EXCLUDED_SUBSTRINGS = ["token", "secret", "hash", "refresh", "access", "password"] as const;
const EXCLUDED_NAMES = ["key_hash", "permission_evidence"] as const;
/** Matched as a whole word of the snake_case name only: as a substring it is in "references" and "idempotency". */
const EXCLUDED_WORDS = ["enc"] as const;

/** True for a column that must never leave the CRM in an export (tokens, secrets, hashes, encrypted values). */
export function isExcludedColumn(name: string): boolean {
  const lower = name.toLowerCase();
  if ((EXCLUDED_NAMES as readonly string[]).includes(lower)) return true;
  if (EXCLUDED_SUBSTRINGS.some((word) => lower.includes(word))) return true;
  const words = lower.split(/[^a-z0-9]+/);
  return EXCLUDED_WORDS.some((word) => words.includes(word));
}

export interface ExportTable {
  name: string;
  included: PgColumn[];
  excluded: string[];
  /** The primary key's columns (in order), or empty: then rows are paged by `ctid`. */
  key: PgColumn[];
}

/** Every table of the Drizzle schema, A–Z, with the columns it exports and the ones it leaves out. */
export function exportTables(): ExportTable[] {
  const tables: ExportTable[] = [];
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const config = getTableConfig(value);
    const primary = config.columns.filter((column) => column.primary);
    // A composite key's columns come from the table's extra config; use the table's own column objects.
    const composite = (config.primaryKeys[0]?.columns ?? []).map((pk) => config.columns.find((column) => column.name === pk.name));
    const key = primary.length ? primary : composite.every(Boolean) ? (composite as PgColumn[]) : [];
    tables.push({
      name: config.name,
      included: config.columns.filter((column) => !isExcludedColumn(column.name)),
      excluded: config.columns.filter((column) => isExcludedColumn(column.name)).map((column) => column.name),
      key,
    });
  }
  return tables.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One column as CSV text, made by Postgres so every type reads the same:
 * timestamps as ISO 8601 in UTC ("2027-01-01T15:04:05.123456Z"), arrays and
 * JSON as JSON, booleans as true/false, everything else as Postgres' text.
 */
function columnText(column: PgColumn): SQL {
  const id = sql.identifier(column.name);
  const type = column.getSQLType();
  if (type.startsWith("timestamp") && type.includes("with time zone")) {
    return sql`to_char(${id} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  }
  if (type.startsWith("timestamp")) return sql`to_char(${id}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
  if (type.endsWith("[]")) return sql`to_jsonb(${id})::text`;
  return sql`${id}::text`;
}

function csvLine(values: readonly (string | number | null | undefined)[]): string {
  return `${values.map(csvCell).join(",")}\r\n`;
}

/**
 * The CSV of one table: the header, then every row in primary-key order, a
 * page at a time. `onPage` runs after each page with the rows so far (it
 * records progress and renews the lease).
 */
async function* tableCsv(
  db: Database,
  table: ExportTable,
  onPage: (rowsSoFar: number) => Promise<void>,
): AsyncGenerator<string> {
  yield csvLine(table.included.map((column) => column.name));
  const keyed = table.key.length > 0;
  const keyExprs = keyed ? table.key.map((column) => sql.identifier(column.name)) : [sql.raw("ctid")];
  const keyTypes = keyed ? table.key.map((column) => column.getSQLType()) : ["tid"];
  const selectList = sql.join(
    [
      ...table.included.map((column, i) => sql`${columnText(column)} AS ${sql.identifier(`c${i}`)}`),
      ...keyExprs.map((expr, i) => sql`${expr}::text AS ${sql.identifier(`k${i}`)}`),
    ],
    sql`, `,
  );
  const keyList = sql.join(keyExprs, sql`, `);
  let cursor: string[] | null = null;
  let total = 0;
  for (;;) {
    const after: SQL = cursor
      ? sql`WHERE (${keyList}) > (${sql.join(
          cursor.map((value, i) => sql`${value}::${sql.raw(keyTypes[i])}`),
          sql`, `,
        )})`
      : sql``;
    const result = await db.execute(
      sql`SELECT ${selectList} FROM ${sql.identifier(table.name)} ${after} ORDER BY ${keyList} LIMIT ${EXPORT_BATCH}`,
    );
    const rows = result.rows as Record<string, string | null>[];
    if (!rows.length) break;
    let page = "";
    for (const row of rows) page += csvLine(table.included.map((_, i) => row[`c${i}`]));
    total += rows.length;
    yield page;
    await onPage(total);
    if (rows.length < EXPORT_BATCH) break;
    const last = rows[rows.length - 1];
    cursor = keyExprs.map((_, i) => String(last[`k${i}`]));
  }
}

// --- files.csv ----------------------------------------------------------------------------

const FILE_COLUMNS = [
  "file_id",
  "name",
  "original_name",
  "size_bytes",
  "content_type",
  "organization_id",
  "organization",
  "lead_id",
  "lead_person",
  "uploaded_by",
  "uploaded_at_utc",
  "removed_at_utc",
  "removed_by",
  "purged_at_utc",
  "in_trash",
  "download_link",
  "link_expires_at_utc",
] as const;

function personLabel(name: string | null, email: string | null): string {
  if (!email) return "";
  return name?.trim() ? `${name.trim()} <${email}>` : email;
}

/**
 * files.csv (done rules platform.md 8 and files.md 3): every lead file with
 * its name, size, type, lead, who and when, and whether it was removed; for
 * each live file (not removed, lead and organization out of Trash) a download
 * link made with 3.6's link helper for the admin who asked for the export. The
 * files themselves are never in the zip.
 */
async function* filesCsv(
  db: Database,
  { requesterId, linkBase, onPage }: { requesterId: string | null; linkBase: string; onPage: (rows: number) => Promise<void> },
): AsyncGenerator<string> {
  yield csvLine(FILE_COLUMNS);
  const uploader = alias(users, "uploader");
  const remover = alias(users, "remover");
  let cursor: string | null = null;
  let total = 0;
  for (;;) {
    const rows = await db
      .select({
        id: leadFiles.id,
        name: leadFiles.displayName,
        originalName: leadFiles.originalName,
        size: leadFiles.sizeBytes,
        type: leadFiles.contentType,
        organizationId: leadFiles.organizationId,
        organization: organizations.name,
        organizationDeletedAt: organizations.deletedAt,
        leadId: leadFiles.leadId,
        person: leads.personName,
        leadDeletedAt: leads.deletedAt,
        uploaderName: uploader.name,
        uploaderEmail: uploader.email,
        createdAt: leadFiles.createdAt,
        deletedAt: leadFiles.deletedAt,
        removerName: remover.name,
        removerEmail: remover.email,
        purgedAt: leadFiles.purgedAt,
      })
      .from(leadFiles)
      .innerJoin(leads, eq(leads.id, leadFiles.leadId))
      .innerJoin(organizations, eq(organizations.id, leadFiles.organizationId))
      .leftJoin(uploader, eq(uploader.id, leadFiles.uploadedById))
      .leftJoin(remover, eq(remover.id, leadFiles.deletedById))
      .where(cursor ? gt(leadFiles.id, cursor) : undefined)
      .orderBy(asc(leadFiles.id))
      .limit(EXPORT_BATCH);
    if (!rows.length) break;
    // One expiry for the page: made now, so each link has its full 10 minutes from when the zip is written.
    const madeAt = Date.now();
    const expires = new Date(madeAt + FILE_LINK_TTL_MS).toISOString();
    let page = "";
    for (const row of rows) {
      const inTrash = Boolean(row.leadDeletedAt || row.organizationDeletedAt);
      const live = !row.deletedAt && !row.purgedAt && !inTrash;
      const link =
        live && requesterId ? `${linkBase}/api/files/${row.id}?t=${encodeURIComponent(makeFileToken(row.id, requesterId, "a", madeAt))}` : "";
      page += csvLine([
        row.id,
        row.name,
        row.originalName,
        row.size,
        row.type,
        row.organizationId,
        row.organization,
        row.leadId,
        row.person,
        personLabel(row.uploaderName, row.uploaderEmail),
        row.createdAt.toISOString(),
        row.deletedAt?.toISOString() ?? "",
        personLabel(row.removerName, row.removerEmail),
        row.purgedAt?.toISOString() ?? "",
        inTrash ? "true" : "false",
        link,
        link ? expires : "",
      ]);
    }
    total += rows.length;
    yield page;
    await onPage(total);
    if (rows.length < EXPORT_BATCH) break;
    cursor = rows[rows.length - 1].id;
  }
}

// --- README.txt ---------------------------------------------------------------------------

/** The CRM's version for the README: the deploy's commit (Railway sets it), else this checkout's, else unknown. */
async function crmVersion(): Promise<string> {
  const fromEnv = process.env.RAILWAY_GIT_COMMIT_SHA?.trim() || process.env.SOURCE_COMMIT?.trim();
  if (fromEnv && /^[0-9a-f]{7,40}$/i.test(fromEnv)) return `git ${fromEnv.slice(0, 12)}`;
  try {
    const gitDir = path.join(process.cwd(), ".git");
    const head = (await readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
    const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
    if (!ref) return /^[0-9a-f]{40}$/.test(head) ? `git ${head.slice(0, 12)}` : "unknown";
    const loose = await readFile(path.join(gitDir, ...ref.split("/")), "utf8").catch(() => null);
    const sha = loose?.trim() ?? (await readFile(path.join(gitDir, "packed-refs"), "utf8")).split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
    return sha && /^[0-9a-f]{40}$/.test(sha) ? `git ${sha.slice(0, 12)}` : "unknown";
  } catch {
    return "unknown";
  }
}

interface ReadmeInput {
  startedAt: Date;
  finishedAt: Date;
  requester: string;
  version: string;
  tables: { name: string; rows: number; excluded: string[] }[];
  files: number;
  linksMade: boolean;
  linkBase: string;
}

function readme(input: ReadmeInput): string {
  const lines: string[] = [];
  const totalRows = input.tables.reduce((sum, t) => sum + t.rows, 0);
  lines.push("ProperlyPR CRM: full export");
  lines.push("");
  lines.push(`Made:        ${input.finishedAt.toISOString()} (UTC), ${formatEastern(input.finishedAt)}`);
  lines.push(`Started:     ${input.startedAt.toISOString()} (UTC), ${formatEastern(input.startedAt)}`);
  lines.push(`Asked for:   ${input.requester}`);
  lines.push(`CRM version: ${input.version}`);
  lines.push(`Tables:      ${input.tables.length}, ${totalRows.toLocaleString("en-US")} rows in all`);
  lines.push("");
  lines.push("What is in this zip");
  lines.push("- One CSV per database table, named <table>.csv: a header row with the column names, then every row,");
  lines.push("  in primary-key order. Tables are read one after another while the CRM is in use, so a row written");
  lines.push("  during the export can be in one table and not another.");
  lines.push("- files.csv: every file on a lead (name, size, type, lead, who added it and when, removed or not).");
  lines.push("  The files themselves are NOT in this zip; they are listed, with a download link for each live one.");
  lines.push("- This README.");
  lines.push("");
  lines.push("How to read the CSVs");
  lines.push("- UTF-8, every field in double quotes, lines end with CRLF (RFC 4180).");
  lines.push("- Every timestamp is ISO 8601 in UTC, e.g. 2027-01-01T15:04:05.123456Z (the Z means UTC). The CRM shows");
  lines.push("  times in US Eastern; subtract 5 hours (4 in summer) from these to get Eastern time.");
  lines.push("- Dates without a time (due dates) are YYYY-MM-DD as stored. JSON and list columns are JSON text;");
  lines.push("  yes/no columns are true/false; an empty field is empty (null).");
  lines.push("- A field that starts with =, +, -, @, a tab or a carriage return (and is not a plain number) has an");
  lines.push("  apostrophe put in front, so spreadsheets show it as text instead of running it as a formula.");
  lines.push("- Do not call: leads.csv has the do_not_call column (and do_not_email); nothing is left out for it.");
  lines.push("");
  lines.push("File download links (files.csv, download_link)");
  if (input.linksMade) {
    lines.push(`- Each link works only for ${input.requester}, signed in to the CRM, and only until link_expires_at_utc`);
    lines.push(`  (${FILE_LINK_TTL_MS / 60_000} minutes after this zip was written: the CRM's download links are short-lived on`);
    lines.push("  purpose). After that, open the lead in the CRM and choose Download there; lead_id and organization_id");
    lines.push("  say which lead.");
    lines.push(`- Links start with ${input.linkBase || "/ (relative to the CRM's address)"}.`);
    lines.push("- Removed files and files on leads in Trash have no link.");
  } else {
    lines.push("- No links were made (the server has no AUTH_SECRET, or the admin's account is gone). Download files from");
    lines.push("  their lead in the CRM.");
  }
  lines.push("");
  lines.push("Columns never exported");
  lines.push("- Any column whose name contains token, secret, hash, refresh, access or password, the column");
  lines.push("  permission_evidence, and any with enc as a word of its name (encrypted values). Left out here:");
  const excluded = input.tables.flatMap((t) => t.excluded.map((column) => `${t.name}.${column}`));
  for (const column of excluded) lines.push(`    ${column}`);
  if (!excluded.length) lines.push("    (none)");
  lines.push("");
  lines.push("Rows per file");
  const width = Math.max(...input.tables.map((t) => t.name.length + 4), "files.csv".length);
  for (const t of input.tables) lines.push(`    ${`${t.name}.csv`.padEnd(width)}  ${t.rows.toLocaleString("en-US")}`);
  lines.push(`    ${"files.csv".padEnd(width)}  ${input.files.toLocaleString("en-US")}`);
  lines.push("");
  return lines.join("\r\n");
}

// --- the build ----------------------------------------------------------------------------

type ExportRow = typeof dataExports.$inferSelect;

/** Marks runs whose lease ran out (the server stopped) and requests nobody picked up as failed. */
async function failStaleExports(db: Database, now: Date): Promise<void> {
  await db
    .update(dataExports)
    .set({ status: "failed", error: STOPPED_TEXT, finishedAt: now, lockedUntil: null, currentTable: null, updatedAt: now })
    .where(and(eq(dataExports.status, "running"), or(isNull(dataExports.lockedUntil), lt(dataExports.lockedUntil, now))));
  await db
    .update(dataExports)
    .set({ status: "failed", error: NEVER_STARTED_TEXT, finishedAt: now, updatedAt: now })
    .where(and(eq(dataExports.status, "requested"), lt(dataExports.createdAt, new Date(now.getTime() - REQUEST_STALE_MS))));
}

class ExportStoppedError extends Error {
  constructor() {
    super("The export was stopped from elsewhere.");
    this.name = "ExportStoppedError";
  }
}

export interface ExportBuildResult extends Record<string, unknown> {
  summary: string;
  exportId?: string;
  tables?: number;
  rows?: number;
  bytes?: number;
}

/**
 * The `exports.build` job: fails stale runs, then claims the oldest requested
 * export, if any, and starts building it. The build runs on its own (not
 * awaited, unless `wait`), so a long export never holds up the timer's other
 * jobs (a tick runs its jobs one after another); it keeps its own lease on
 * the `data_exports` row and records its progress, result or error there,
 * which the Settings card shows.
 */
export async function runExportBuildJob(
  { db, now }: { db: Database; now: Date },
  { storage = getExportStorage(), wait = false }: { storage?: ExportStorage; wait?: boolean } = {},
): Promise<ExportBuildResult> {
  await failStaleExports(db, now);
  const [next] = await db
    .select({ id: dataExports.id })
    .from(dataExports)
    .where(eq(dataExports.status, "requested"))
    .orderBy(asc(dataExports.createdAt))
    .limit(1);
  if (!next) return { summary: "No export waiting." };
  const startedAt = new Date();
  const [row] = await db
    .update(dataExports)
    .set({ status: "running", startedAt, lockedUntil: new Date(startedAt.getTime() + LEASE_MS), updatedAt: startedAt })
    .where(and(eq(dataExports.id, next.id), eq(dataExports.status, "requested")))
    .returning();
  if (!row) return { summary: "No export waiting." };
  const build = buildExport(db, row, storage);
  if (wait) return build;
  build.catch((error: unknown) => {
    // Already recorded on the export's row (the card shows it); the log says only that it failed.
    console.warn("Full export failed; see Settings.", error instanceof Error ? error.name : "error");
  });
  return { summary: "Started a full export.", exportId: row.id };
}

async function buildExport(db: Database, row: ExportRow, storage: ExportStorage): Promise<ExportBuildResult> {
  const startedAt = row.startedAt ?? new Date();
  const mine = and(eq(dataExports.id, row.id), eq(dataExports.status, "running"));
  const key = exportKeyFor(row.id);
  let work: Awaited<ReturnType<ExportStorage["begin"]>> | null = null;
  let committed = false;
  try {
    const [requester] = row.requestedById
      ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, row.requestedById)).limit(1)
      : [];
    const requesterLabel = requester ? personLabel(requester.name, requester.email) : "a removed user";
    const tables = exportTables();
    const tableCount = tables.length + 1; // + files.csv
    await db.update(dataExports).set({ tableCount, storageKey: key, updatedAt: new Date() }).where(mine);

    work = await storage.begin(key);
    const zip = new ZipWriter(work.out, startedAt);
    let rowsDone = 0;
    const progress = async (set: Partial<typeof dataExports.$inferInsert>) => {
      const at = new Date();
      const updated = await db
        .update(dataExports)
        .set({ ...set, bytes: zip.bytesWritten, lockedUntil: new Date(at.getTime() + LEASE_MS), updatedAt: at })
        .where(mine)
        .returning({ id: dataExports.id });
      if (!updated.length) throw new ExportStoppedError();
    };

    const counts: { name: string; rows: number; excluded: string[] }[] = [];
    for (const [index, table] of tables.entries()) {
      await progress({ tablesDone: index, currentTable: table.name, rowCount: rowsDone });
      let tableRows = 0;
      await zip.addEntry(
        `${table.name}.csv`,
        tableCsv(db, table, async (soFar) => {
          tableRows = soFar;
          await progress({ rowCount: rowsDone + soFar });
        }),
      );
      rowsDone += tableRows;
      counts.push({ name: table.name, rows: tableRows, excluded: table.excluded });
    }

    await progress({ tablesDone: tables.length, currentTable: "files.csv", rowCount: rowsDone });
    const linkBase = row.publicUrl ?? "";
    const linksMade = Boolean(requester && process.env.AUTH_SECRET);
    let files = 0;
    await zip.addEntry(
      "files.csv",
      filesCsv(db, {
        requesterId: linksMade && requester ? requester.id : null,
        linkBase,
        onPage: async (soFar) => {
          files = soFar;
          await progress({});
        },
      }),
    );

    const finishedAt = new Date();
    await zip.addEntry("README.txt", [
      readme({ startedAt, finishedAt, requester: requesterLabel, version: await crmVersion(), tables: counts, files, linksMade, linkBase }),
    ]);
    await zip.finish(["README.txt", "files.csv"]);
    // The upload to the bucket is one long step: hold the lease for it.
    await db
      .update(dataExports)
      .set({ tablesDone: tableCount, currentTable: null, lockedUntil: new Date(Date.now() + UPLOAD_LEASE_MS), updatedAt: new Date() })
      .where(mine);
    const bytes = await work.commit();
    committed = true;

    const doneAt = new Date();
    const details = { exportId: row.id, step: "made", tables: tables.length, rows: rowsDone, files, bytes };
    const marked = await db.transaction(async (tx) => {
      const [done] = await tx
        .update(dataExports)
        .set({
          status: "done",
          finishedAt: doneAt,
          expiresAt: new Date(doneAt.getTime() + EXPORT_KEEP_DAYS * DAY_MS),
          lockedUntil: null,
          currentTable: null,
          tablesDone: tableCount,
          rowCount: rowsDone,
          bytes,
          updatedAt: doneAt,
        })
        .where(mine)
        .returning({ id: dataExports.id });
      if (!done) return false;
      if (requester) {
        await tx.insert(userEvents).values({
          actorId: requester.id,
          subjectId: requester.id,
          subjectEmail: requester.email,
          action: "data_export",
          details,
        });
      }
      // Unit 6.3 (done rule platform.md 7): the audit log's row, beside 6.4's `user_events` row (a different table;
      // the log has no other row for this). The requester is the actor; the build ran as a job.
      await audit(tx, {
        actor: requester ? { id: requester.id, email: requester.email, name: requester.name ?? null } : { system: "jobs" },
        action: "export.full_made",
        target: { type: "export", id: row.id, label: "Full export (zip)" },
        // `bytes` would be dropped as secret-looking (src/server/audit.ts); `sizeBytes` is the zip's size.
        details: { exportId: row.id, step: "made", tables: tables.length, rows: rowsDone, files, sizeBytes: bytes },
        source: "job",
      });
      return true;
    });
    if (!marked) throw new ExportStoppedError();
    return {
      summary: `Made a full export: ${tables.length} tables, ${rowsDone.toLocaleString("en-US")} rows, ${formatFileSize(bytes)}.`,
      exportId: row.id,
      tables: tables.length,
      rows: rowsDone,
      bytes,
    };
  } catch (error) {
    await work?.discard().catch(() => undefined);
    if (committed) await storage.delete(key).catch(() => undefined);
    const message = error instanceof ExportStoppedError ? STOPPED_TEXT : jobErrorText(error);
    const at = new Date();
    await db
      .update(dataExports)
      .set({ status: "failed", error: message, finishedAt: at, lockedUntil: null, currentTable: null, updatedAt: at })
      .where(mine)
      .catch(() => undefined);
    throw new Error(`The full export failed: ${message}`);
  }
}

// --- purge --------------------------------------------------------------------------------

export interface ExportPurgeResult extends Record<string, unknown> {
  summary: string;
  purged: number;
  failed: number;
  partials: number;
}

/**
 * The `exports.purge` job: deletes the zips of exports past their 7 days and
 * marks them purged (the rows stay as history), and partial zips a stopped
 * server left behind. One that can't be deleted is tried again next time;
 * the run then fails with a count so Settings shows it.
 */
export async function runExportPurgeJob(
  { db, now }: { db: Database; now: Date },
  { storage = getExportStorage() }: { storage?: ExportStorage } = {},
): Promise<ExportPurgeResult> {
  const rows = await db
    .select({ id: dataExports.id, storageKey: dataExports.storageKey })
    .from(dataExports)
    .where(and(eq(dataExports.status, "done"), isNull(dataExports.purgedAt), lte(dataExports.expiresAt, now)))
    .orderBy(asc(dataExports.expiresAt))
    .limit(500);
  let purged = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (row.storageKey) await storage.delete(row.storageKey);
      await db.transaction(async (tx) => {
        const gone = await tx
          .update(dataExports)
          .set({ purgedAt: now, updatedAt: now })
          .where(and(eq(dataExports.id, row.id), isNull(dataExports.purgedAt)))
          .returning({ id: dataExports.id });
        // Unit 6.3: the zip was deleted for good after its 7 days (the row stays as history).
        for (const g of gone) {
          await audit(tx, { actor: { system: "jobs" }, action: "export.full_purged", target: { type: "export", id: g.id, label: "Full export (zip)" }, after: { purgedAt: now } });
        }
      });
      purged++;
    } catch (error) {
      failed++;
      console.warn(`Exports: couldn't delete ${row.storageKey}`, error instanceof Error ? error.name : "error");
    }
  }
  const partials = await storage.sweepPartials(PARTIAL_MAX_AGE_MS, now).catch(() => 0);
  if (failed) {
    throw new Error(`Deleted ${purged} expired ${purged === 1 ? "export" : "exports"}; ${failed} couldn't be deleted and will be tried again.`);
  }
  return {
    summary: purged ? `Deleted ${purged} expired ${purged === 1 ? "export" : "exports"}.` : "No expired exports.",
    purged,
    failed,
    partials,
  };
}

// --- the card, starting, downloading ------------------------------------------------------

function toView(row: ExportRow, requester: { name: string | null; email: string | null }, now: Date): DataExportView {
  const status = row.status as DataExportStatus;
  const expired = status === "done" && Boolean(row.purgedAt || (row.expiresAt && row.expiresAt <= now));
  return {
    id: row.id,
    status,
    requestedByName: requester.email ? requester.name?.trim() || requester.email : "a removed user",
    requestedAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    tablesDone: row.tablesDone,
    tableCount: row.tableCount,
    currentTable: row.currentTable,
    rowCount: row.rowCount,
    bytes: row.bytes,
    error: row.error,
    downloadable: status === "done" && !expired && Boolean(row.storageKey),
    expired,
  };
}

async function loadOverview(db: Database, now = new Date()): Promise<DataExportsOverview> {
  await failStaleExports(db, now);
  const rows = await db
    .select({ row: dataExports, name: users.name, email: users.email })
    .from(dataExports)
    .leftJoin(users, eq(users.id, dataExports.requestedById))
    .orderBy(desc(dataExports.createdAt), desc(dataExports.id))
    .limit(EXPORT_HISTORY_LIMIT);
  const runs = rows.map((r) => toView(r.row, { name: r.name, email: r.email }, now));
  return { runs, active: runs.find((run) => isActiveExport(run.status)) ?? null };
}

/** Settings' "Full export" card (admins only). */
export async function listDataExports(): Promise<DataExportsOverview> {
  await requireAdmin();
  return loadOverview(await getDb());
}

/**
 * POST /api/exports: asks for a new export (admins only). Refused with a
 * ConflictError while one is requested or running. `publicUrl` is the CRM's
 * address for the links in files.csv (crmPublicUrl, read in the request).
 */
export async function startDataExport({ publicUrl }: { publicUrl: string | null }): Promise<DataExportsOverview> {
  const user = await requireAdmin();
  const db = await getDb();
  const now = new Date();
  await failStaleExports(db, now);
  const inserted = await db.transaction(async (tx) => {
    const rows = await tx
      .insert(dataExports)
      .values({ requestedById: user.id, status: "requested", publicUrl })
      .onConflictDoNothing()
      .returning({ id: dataExports.id });
    // Unit 6.3: who asked for a full export (6.4 writes its `user_events` row when the zip is made).
    for (const r of rows) {
      await audit(tx, { actor: user, action: "export.full_requested", target: { type: "export", id: r.id, label: "Full export (zip)" } });
    }
    return rows;
  });
  if (!inserted.length) throw new ConflictError("An export is already running. Wait for it to finish, then start another.");
  return loadOverview(db, now);
}

export interface ExportDownload {
  body: ReadableStream<Uint8Array>;
  size: number | null;
  fileName: string;
}

export class ExportExpiredError extends Error {
  constructor() {
    super(`This export has expired (zips are kept for ${EXPORT_KEEP_DAYS} days). Start a new one on Settings.`);
    this.name = "ExportExpiredError";
  }
}

const NOT_FOUND_EXPORT = "There is no such export.";

/**
 * GET /api/exports/:id/download: the zip, for any approved admin, while it
 * hasn't expired. Writes a `user_events` row (`data_export`, step
 * "downloaded") before the zip is sent.
 */
export async function openExportDownload(
  user: CurrentUser,
  exportId: string,
  { storage = getExportStorage() }: { storage?: ExportStorage } = {},
): Promise<ExportDownload> {
  if (user.role !== "admin" || user.status !== "approved") throw new ForbiddenError("Only admins can download the full export.");
  if (!isUuid(exportId)) throw new NotFoundError(NOT_FOUND_EXPORT);
  const db = await getDb();
  const [row] = await db.select().from(dataExports).where(eq(dataExports.id, exportId)).limit(1);
  if (!row) throw new NotFoundError(NOT_FOUND_EXPORT);
  if (row.status !== "done" || !row.storageKey) throw new ConflictError("This export isn't ready to download.");
  const now = new Date();
  if (row.purgedAt || (row.expiresAt && row.expiresAt <= now)) throw new ExportExpiredError();
  const object = await storage.get(row.storageKey);
  if (!object) throw new NotFoundError("This export's zip is missing from storage. Start a new one.");
  const downloaded = { exportId: row.id, step: "downloaded", madeAt: row.finishedAt?.toISOString() ?? null };
  await db.transaction(async (tx) => {
    await tx.insert(userEvents).values({
      actorId: user.id,
      subjectId: user.id,
      subjectEmail: user.email,
      action: "data_export",
      details: downloaded,
    });
    // Unit 6.3: the audit log's row for the download, with 6.4's `user_events` row.
    await audit(tx, { actor: user, action: "export.full_downloaded", target: { type: "export", id: row.id, label: "Full export (zip)" }, details: downloaded });
  });
  const made = row.finishedAt ?? row.createdAt;
  return { body: object.body, size: object.size, fileName: exportFileName(made) };
}

/** "properlypr-crm-export-2027-01-01-1504.zip" (US Eastern). */
export function exportFileName(at: Date): string {
  const p = easternParts(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `properlypr-crm-export-${p.year}-${two(p.month)}-${two(p.day)}-${two(p.hour)}${two(p.minute)}.zip`;
}
