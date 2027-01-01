import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { and, asc, desc, eq, isNotNull, isNull, lt } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadFiles, leads, organizations, users } from "@/db/schema";
import {
  FILE_KINDS,
  FILE_LINK_TTL_MS,
  FILE_PURGE_AFTER_DAYS,
  FILE_RULE,
  formatFileSize,
  isPreviewableType,
  MAX_FILE_BYTES,
  sanitizeFileName,
  type FileKind,
  type LeadFilesData,
  type LeadFileView,
  type UploadAnswer,
} from "@/lib/files";
import { isUuid } from "@/lib/lead-query";
import { requireUser, type CurrentUser } from "./auth";
import { audit, type AuditActor } from "./audit";
import { ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError } from "./errors";
import { FileSniffer, HEAD_BYTES, sniffHead } from "./file-sniff";
import { getFileStorage, storageKeyFor, type FileStorage } from "./file-storage";
import { mentionAccess } from "./comment-reads";
import { canEditLead, canViewLead } from "./lead-access";
import { displayName } from "./lead-summary";
import { writeLeadChange, type Tx } from "./leads";

/**
 * Files on a lead (unit 3.6; done rules `docs/done/files.md`;
 * docs/architecture.md "Files and attachments (unit 3.6)").
 *
 * - Listing (rule 3): anyone who can see the lead (`canViewLead`, or unit
 *   3.5's `mentionAccess`: a rep mentioned in a live comment, read-only), while the
 *   lead and its organization are out of Trash. Trashing a lead hides its
 *   files; restoring brings them back (the rows are untouched either way).
 * - Uploading (rule 2): anyone who can edit the lead (`canEditLead`), never a
 *   trashed one. The body streams from the route handler to the storage
 *   driver (src/server/file-storage.ts) as it arrives; the declared length
 *   must be at most 25 MB and reading stops at it. The type is checked by
 *   content (src/server/file-sniff.ts): most files are refused from their
 *   first bytes before anything is stored; Office and text files are checked
 *   as they stream and deleted from storage if they fail. Then one
 *   transaction (`writeLeadChange`, under the lead's row lock) writes the
 *   `lead_files` row and a `file_added` timeline row, bumps the lead's version
 *   and publishes `lead.changed` after the commit (rules 4 and 5, live).
 * - Downloading (rule 3): `createFileLink` makes a link on request,
 *   `/api/files/<id>?t=<token>`, valid 10 minutes, for this person only (the
 *   token is an HMAC over the file id, the person's id, the expiry and
 *   whether it is a preview, keyed from AUTH_SECRET). The link is not stored
 *   anywhere. `openFileDownload` checks the token, the expiry, that the file
 *   isn't removed, and that the person may still see the lead, then streams
 *   the object. Only images are served inline; everything else is an
 *   attachment.
 * - Removing (rule 4): the uploader and admins (and only while they can see
 *   the lead). Soft: `deletedAt`/`deletedById`, a `file_removed` timeline
 *   row, `lead.changed`. `runFilePurgeJob` (the `files.purge` job) deletes
 *   objects 30 days later; `purgeLeadFiles` deletes every object of a lead at
 *   once, for a lead purged from Trash.
 */

/** Rows listed per lead (the newest first). */
const LIST_LIMIT = 200;
/** Rows the purge job handles per run; the rest wait for the next run. */
const PURGE_BATCH = 500;

const NOT_FOUND_FILE = "That file was removed or isn't yours to see.";

/** A lead the person can't see makes its file "not found" too (with the file's wording); other errors pass. */
function asFileNotFound(error: unknown): never {
  if (error instanceof NotFoundError) throw new NotFoundError(NOT_FOUND_FILE);
  throw error;
}

// --- listing --------------------------------------------------------------------------------

interface LeadAccessRow {
  id: string;
  organizationId: string;
  assignedRepId: string | null;
  /** Unit 3.5: seen only through a mention in a live comment (read-only: list and download, never add or remove). */
  viaMention: boolean;
}

/**
 * The lead if it is out of Trash and this person may see it; NotFoundError
 * otherwise. `read`: listing and downloading, where (files.md rule 3, "anyone
 * who can see the lead") a rep who sees the lead only through a mention
 * (unit 3.5, `mentionAccess`) counts too; adding and removing never do.
 */
async function visibleLead(db: Database, user: CurrentUser, leadId: string, { read = false }: { read?: boolean } = {}): Promise<LeadAccessRow> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [row] = await db
    .select({ id: leads.id, organizationId: leads.organizationId, assignedRepId: leads.assignedRepId })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (!row) throw new NotFoundError();
  if (canViewLead(user, row.assignedRepId)) return { ...row, viaMention: false };
  if (read && (await mentionAccess(db, user, row.id))) return { ...row, viaMention: true };
  throw new NotFoundError();
}

function typeLabelOf(contentType: string): string {
  const kind = Object.values(FILE_KINDS).find((k) => k.mime === contentType);
  return kind?.label ?? "File";
}

function canRemoveFile(user: CurrentUser, uploadedById: string | null): boolean {
  return user.role === "admin" || (uploadedById !== null && uploadedById === user.id);
}

function toView(
  user: CurrentUser,
  row: {
    id: string;
    displayName: string;
    sizeBytes: number;
    contentType: string;
    createdAt: Date;
    uploadedById: string | null;
    uploaderName: string | null;
    uploaderEmail: string | null;
  },
): LeadFileView {
  return {
    id: row.id,
    name: row.displayName,
    sizeBytes: row.sizeBytes,
    contentType: row.contentType,
    typeLabel: typeLabelOf(row.contentType),
    uploadedByName: row.uploaderEmail ? displayName({ name: row.uploaderName, email: row.uploaderEmail }) : null,
    uploadedAt: row.createdAt.toISOString(),
    canRemove: canRemoveFile(user, row.uploadedById),
    canPreview: isPreviewableType(row.contentType),
  };
}

const fileColumns = {
  id: leadFiles.id,
  displayName: leadFiles.displayName,
  sizeBytes: leadFiles.sizeBytes,
  contentType: leadFiles.contentType,
  createdAt: leadFiles.createdAt,
  uploadedById: leadFiles.uploadedById,
  uploaderName: users.name,
  uploaderEmail: users.email,
};

export async function loadLeadFiles(db: Database, user: CurrentUser, leadId: string): Promise<LeadFilesData> {
  const lead = await visibleLead(db, user, leadId, { read: true });
  const rows = await db
    .select(fileColumns)
    .from(leadFiles)
    .leftJoin(users, eq(leadFiles.uploadedById, users.id))
    .where(and(eq(leadFiles.leadId, lead.id), isNull(leadFiles.deletedAt), isNull(leadFiles.purgedAt)))
    .orderBy(desc(leadFiles.createdAt), desc(leadFiles.id))
    .limit(LIST_LIMIT);
  return {
    leadId: lead.id,
    // Unit 3.5: a reader through a mention gets no Remove (the server refuses it: `removeLeadFile`).
    files: rows.map((r) => ({ ...toView(user, r), ...(lead.viaMention ? { canRemove: false } : {}) })),
    canUpload: !lead.viaMention && canEditLead(user, lead.assignedRepId),
  };
}

/** GET /api/leads/:id/files (rule 3). */
export async function listLeadFiles(leadId: string): Promise<LeadFilesData> {
  const user = await requireUser();
  return loadLeadFiles(await getDb(), user, leadId);
}

// --- uploading ------------------------------------------------------------------------------

export interface UploadInput {
  leadId: string;
  /** The file's name as the browser sent it. */
  name: string;
  /** The request's Content-Length (or the browser's X-File-Size): the body must be exactly this long. */
  declaredSize: number;
  body: ReadableStream<Uint8Array> | null;
}

/** An upload the person's request can't be (too big, the wrong type, empty): the reason, with a status. */
export class UploadRefusedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "UploadRefusedError";
  }
}

const NAME_MAX = 1000;

/** The original name as stored (rule 6: as given; Postgres text can't hold NUL, and a bound on the length). */
function storedOriginalName(name: string): string {
  const cleaned = name.replace(/\u0000/g, "\ufffd");
  return cleaned.length > NAME_MAX ? cleaned.slice(0, NAME_MAX) : cleaned;
}

/** Reads until at least `min` bytes (or the end) have arrived. */
async function readHead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  min: number,
  limit: number,
): Promise<{ chunks: Uint8Array[]; length: number; done: boolean }> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (length < min) {
    const { done, value } = await reader.read();
    if (done) return { chunks, length, done: true };
    chunks.push(value);
    length += value.byteLength;
    if (length > limit) break;
  }
  return { chunks, length, done: false };
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads and discards the rest of a refused body (at most `limit` bytes), so the browser gets the answer cleanly. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>, already: number, limit: number): Promise<void> {
  let total = already;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.byteLength;
      if (total > limit) break;
    }
    await reader.cancel();
  } catch {
    // The browser went away; nothing to answer.
  }
}

/**
 * POST /api/leads/:id/files (rule 2): stores one file on the lead, or says
 * why not. Refusals the person can act on come back as `{ ok: false }`;
 * NotFoundError (no such lead, in Trash, or not theirs to see) and
 * ForbiddenError (they may see it but not change it) are thrown.
 */
export async function uploadLeadFile(input: UploadInput, { storage = getFileStorage() }: { storage?: FileStorage } = {}): Promise<UploadAnswer> {
  const user = await requireUser();
  const db = await getDb();
  const lead = await visibleLead(db, user, input.leadId);
  if (!canEditLead(user, lead.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can add files to it.");
  }

  const size = input.declaredSize;
  if (!Number.isSafeInteger(size) || size < 0) throw new UploadRefusedError("The file's size wasn't sent. Try again.", 411);
  if (size > MAX_FILE_BYTES) {
    throw new UploadRefusedError(`${FILE_RULE}. This file is ${formatFileSize(size)}.`, 413);
  }
  if (size === 0 || !input.body) return { ok: false, error: "This file is empty." };

  const originalName = storedOriginalName(input.name.trim() || "file");
  const shownName = sanitizeFileName(originalName);

  const reader = input.body.getReader();
  const head = await readHead(reader, Math.min(HEAD_BYTES, size), size);
  if (head.length > size) {
    await drain(reader, head.length, MAX_FILE_BYTES);
    return { ok: false, error: "The file was longer than its stated size. Try again." };
  }
  const headBytes = concat(head.chunks, head.length);
  const sniffed = sniffHead(headBytes.subarray(0, HEAD_BYTES), shownName);
  if (!sniffed.ok) {
    if (!head.done) await drain(reader, head.length, size);
    return { ok: false, error: sniffed.reason };
  }
  const kind: FileKind = sniffed.kind;
  const sniffer = new FileSniffer(kind);

  // Every byte goes through here on its way to storage: counted (never past the
  // stated size, and so never past 25 MB) and shown to the sniffer.
  let received = 0;
  // Why the stream stopped, when it was the body's fault (the storage driver may wrap the error).
  let refusal: string | null = null;
  const stop = (message: string) => {
    refusal = message;
    return new UploadRefusedError(message, 400);
  };
  async function* bytes(): AsyncGenerator<Uint8Array> {
    const take = (chunk: Uint8Array) => {
      received += chunk.byteLength;
      if (received > size) throw stop("The file was longer than its stated size. Try again.");
      sniffer.push(chunk);
      return chunk;
    };
    for (const chunk of head.chunks) yield take(chunk);
    if (!head.done) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        yield take(value);
      }
    }
    if (received !== size) throw stop("The upload was cut short. Try again.");
  }

  const fileId = randomUUID();
  const key = storageKeyFor(lead.id, fileId);
  const mime = FILE_KINDS[kind].mime;
  try {
    await storage.put(key, Readable.from(bytes(), { objectMode: false }), size, mime);
  } catch (error) {
    await reader.cancel().catch(() => {});
    await storage.delete(key).catch(logDeleteFailure(key));
    if (refusal) return { ok: false, error: refusal };
    throw error;
  }
  if (received !== size) {
    await storage.delete(key).catch(() => {});
    return { ok: false, error: "The upload was cut short. Try again." };
  }
  const verdict = sniffed.needsFullCheck ? sniffer.finish() : { ok: true as const, kind };
  if (!verdict.ok) {
    await storage.delete(key).catch(logDeleteFailure(key));
    return { ok: false, error: verdict.reason };
  }

  let createdAt = new Date();
  try {
    await writeLeadChange(
      db,
      user,
      lead.id,
      (current) => ({
        set: {},
        history: { kind: "file_added", fromStatus: current.status, toStatus: current.status, note: shownName, source: "manual" },
      }),
      {
        inTx: async (tx) => {
          const [row] = await tx
            .insert(leadFiles)
            .values({
              id: fileId,
              leadId: lead.id,
              organizationId: lead.organizationId,
              uploadedById: user.id,
              originalName,
              displayName: shownName,
              sizeBytes: size,
              contentType: mime,
              storageKey: key,
            })
            .returning({ createdAt: leadFiles.createdAt });
          createdAt = row.createdAt;
          // Unit 6.3: the file's metadata, never its bytes or storage key.
          await auditFileInTx(tx, user, "file.uploaded", { id: fileId, leadId: lead.id, displayName: shownName }, {
            after: { name: shownName, originalName, sizeBytes: size, contentType: mime },
          });
        },
      },
    );
  } catch (error) {
    // The lead went to Trash or to another rep while the bytes were arriving: nothing is kept.
    await storage.delete(key).catch(logDeleteFailure(key));
    throw error;
  }

  return {
    ok: true,
    file: toView(user, {
      id: fileId,
      displayName: shownName,
      sizeBytes: size,
      contentType: mime,
      createdAt,
      uploadedById: user.id,
      uploaderName: user.name,
      uploaderEmail: user.email,
    }),
  };
}

function logDeleteFailure(key: string) {
  return (error: unknown) => {
    // Never the file's name; the key is two ids.
    console.warn(`Files: couldn't delete ${key} after a refused upload`, error instanceof Error ? error.name : "error");
  };
}

// --- audit ----------------------------------------------------------------------------------

/**
 * Unit 6.3 (done rule platform.md 7): a file's audit row, in the transaction
 * of its change. The record is "<file name> (<organization>)"; only
 * metadata is kept (name, size, type), never the bytes or the storage key.
 */
async function auditFileInTx(
  tx: Tx,
  actor: AuditActor,
  action: "file.uploaded" | "file.removed" | "file.purged",
  file: { id: string; leadId: string; displayName: string },
  change: { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null },
): Promise<void> {
  const [lead] = await tx
    .select({ organizationId: leads.organizationId, name: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, file.leadId))
    .limit(1);
  await audit(tx, {
    actor,
    action,
    target: { type: "file", id: file.id, label: lead ? `${file.displayName} (${lead.name})` : file.displayName },
    before: change.before ?? null,
    after: change.after ?? null,
    details: { leadId: file.leadId, ...(lead ? { organizationId: lead.organizationId } : {}) },
  });
}

// --- removing -------------------------------------------------------------------------------

/** DELETE /api/files/:id (rule 4): the uploader or an admin removes a file (soft). */
export async function removeLeadFile(fileId: string): Promise<{ leadId: string }> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(fileId)) throw new NotFoundError(NOT_FOUND_FILE);
  const [file] = await db
    .select({ id: leadFiles.id, leadId: leadFiles.leadId, uploadedById: leadFiles.uploadedById, displayName: leadFiles.displayName })
    .from(leadFiles)
    .where(and(eq(leadFiles.id, fileId), isNull(leadFiles.deletedAt)))
    .limit(1);
  if (!file) throw new NotFoundError(NOT_FOUND_FILE);
  await visibleLead(db, user, file.leadId).catch(asFileNotFound);
  if (!canRemoveFile(user, file.uploadedById)) {
    throw new ForbiddenError("Only the person who added this file, or an admin, can remove it.");
  }
  const now = new Date();
  await writeLeadChange(
    db,
    user,
    file.leadId,
    (current) => ({
      set: {},
      history: { kind: "file_removed", fromStatus: current.status, toStatus: current.status, note: file.displayName, source: "manual" },
    }),
    {
      inTx: async (tx) => {
        const removed = await tx
          .update(leadFiles)
          .set({ deletedAt: now, deletedById: user.id })
          .where(and(eq(leadFiles.id, file.id), isNull(leadFiles.deletedAt)))
          .returning({ id: leadFiles.id });
        // Someone else removed it a moment ago: this removal writes nothing (the timeline row rolls back).
        if (!removed.length) throw new NotFoundError("That file was already removed.");
        await auditFileInTx(tx, user, "file.removed", file, { before: { deletedAt: null }, after: { deletedAt: now } });
      },
    },
  );
  return { leadId: file.leadId };
}

// --- download links -------------------------------------------------------------------------

type Disposition = "a" | "i";

function linkKey(): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new NotConfiguredError("Downloads need AUTH_SECRET to be set on the server.");
  // A key of its own, derived from the session secret, so a download token can't be confused with anything else.
  return createHmac("sha256", secret).update("properlypr-crm/lead-file-link/v1").digest();
}

function signLink(fileId: string, userId: string, expires: number, disposition: Disposition): string {
  return createHmac("sha256", linkKey()).update(`${fileId}.${userId}.${expires}.${disposition}`).digest("base64url");
}

/** Makes a token (exported for the route's checks by hand; nothing stores it). */
export function makeFileToken(fileId: string, userId: string, disposition: Disposition, now = Date.now()): string {
  const expires = now + FILE_LINK_TTL_MS;
  return `${expires}.${disposition}.${signLink(fileId, userId, expires, disposition)}`;
}

/** The token's disposition when it is genuine, for this file and person, and not expired; null otherwise. */
export function checkFileToken(token: string | null, fileId: string, userId: string, now = Date.now()): Disposition | null {
  if (!token) return null;
  const match = /^(\d{10,16})\.([ai])\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const expires = Number(match[1]);
  const disposition = match[2] as Disposition;
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + FILE_LINK_TTL_MS + 60_000) return null;
  const expected = Buffer.from(signLink(fileId, userId, expires, disposition), "base64url");
  const given = Buffer.from(match[3], "base64url");
  return expected.length === given.length && timingSafeEqual(expected, given) ? disposition : null;
}

async function readableFile(db: Database, user: CurrentUser, fileId: string) {
  if (!isUuid(fileId)) throw new NotFoundError(NOT_FOUND_FILE);
  const [file] = await db
    .select({
      id: leadFiles.id,
      leadId: leadFiles.leadId,
      displayName: leadFiles.displayName,
      contentType: leadFiles.contentType,
      sizeBytes: leadFiles.sizeBytes,
      storageKey: leadFiles.storageKey,
    })
    .from(leadFiles)
    .where(and(eq(leadFiles.id, fileId), isNull(leadFiles.deletedAt), isNull(leadFiles.purgedAt)))
    .limit(1);
  if (!file) throw new NotFoundError(NOT_FOUND_FILE);
  await visibleLead(db, user, file.leadId, { read: true }).catch(asFileNotFound);
  return file;
}

/**
 * POST /api/files/:id/link (rule 3): a download link for this person, valid
 * 10 minutes. `preview` asks for an inline image; anything that isn't an
 * image gets an attachment link whatever was asked.
 */
export async function createFileLink(fileId: string, { preview = false }: { preview?: boolean } = {}): Promise<{ url: string }> {
  const user = await requireUser();
  const file = await readableFile(await getDb(), user, fileId);
  const disposition: Disposition = preview && isPreviewableType(file.contentType) ? "i" : "a";
  return { url: `/api/files/${file.id}?t=${encodeURIComponent(makeFileToken(file.id, user.id, disposition))}` };
}

/** A link that failed its checks (expired, forged, another person's). */
export class FileLinkError extends Error {
  constructor(message = "This download link has expired or isn't valid. Go back to the lead and choose Download again.") {
    super(message);
    this.name = "FileLinkError";
  }
}

export interface FileDownload {
  body: ReadableStream<Uint8Array>;
  size: number;
  contentType: string;
  name: string;
  inline: boolean;
}

/** GET /api/files/:id?t=… (rule 3): the file for the signed-in person, after every check. */
export async function openFileDownload(
  user: CurrentUser,
  fileId: string,
  token: string | null,
  { storage = getFileStorage() }: { storage?: FileStorage } = {},
): Promise<FileDownload> {
  if (!isUuid(fileId)) throw new NotFoundError(NOT_FOUND_FILE);
  const disposition = checkFileToken(token, fileId, user.id);
  if (!disposition) throw new FileLinkError();
  const file = await readableFile(await getDb(), user, fileId);
  const object = await storage.get(file.storageKey);
  if (!object) throw new NotFoundError("This file's content is missing from storage. Tell an admin.");
  return {
    body: object.body,
    size: object.size ?? file.sizeBytes,
    contentType: file.contentType,
    name: file.displayName,
    inline: disposition === "i" && isPreviewableType(file.contentType),
  };
}

// --- purging --------------------------------------------------------------------------------

export interface PurgeResult extends Record<string, unknown> {
  purged: number;
  failed: number;
}

async function purgeRows(
  db: Database,
  storage: FileStorage,
  rows: { id: string; storageKey: string; deletedAt: Date | null }[],
  now: Date,
): Promise<PurgeResult> {
  let purged = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await storage.delete(row.storageKey);
      await db.transaction(async (tx) => {
        const done = await tx
          .update(leadFiles)
          .set({ purgedAt: now, ...(row.deletedAt ? {} : { deletedAt: now }) })
          .where(and(eq(leadFiles.id, row.id), isNull(leadFiles.purgedAt)))
          .returning({ id: leadFiles.id, leadId: leadFiles.leadId, displayName: leadFiles.displayName, sizeBytes: leadFiles.sizeBytes });
        // Unit 6.3: the bytes are gone for good; the row (metadata) stays, and the log says when.
        for (const file of done) {
          await auditFileInTx(tx, { system: "jobs", label: null }, "file.purged", file, {
            before: { purgedAt: null },
            after: { purgedAt: now },
          });
        }
      });
      purged++;
    } catch (error) {
      // One failure doesn't stop the rest; the row stays unpurged, so the next run tries it again.
      failed++;
      console.warn(`Files: couldn't purge ${row.storageKey}`, error instanceof Error ? error.name : "error");
    }
  }
  return { purged, failed };
}

/**
 * The `files.purge` job (rule 4): deletes the objects of files removed more
 * than 30 days ago and marks their rows purged. Safe to repeat (deleting a
 * missing object is not an error). Throws after the whole batch if any
 * object couldn't be deleted, so Settings shows the failure; those rows are
 * tried again on the next run.
 */
export async function runFilePurgeJob(
  { db, now }: { db: Database; now: Date },
  { storage = getFileStorage() }: { storage?: FileStorage } = {},
): Promise<PurgeResult> {
  const cutoff = new Date(now.getTime() - FILE_PURGE_AFTER_DAYS * 24 * 60 * 60_000);
  const rows = await db
    .select({ id: leadFiles.id, storageKey: leadFiles.storageKey, deletedAt: leadFiles.deletedAt })
    .from(leadFiles)
    .where(and(isNotNull(leadFiles.deletedAt), lt(leadFiles.deletedAt, cutoff), isNull(leadFiles.purgedAt)))
    .orderBy(asc(leadFiles.deletedAt))
    .limit(PURGE_BATCH);
  const result = await purgeRows(db, storage, rows, now);
  if (result.failed) {
    throw new Error(`Deleted ${result.purged} removed ${result.purged === 1 ? "file" : "files"}; ${result.failed} couldn't be deleted from storage and will be tried again.`);
  }
  return result;
}

/**
 * Rule 4, "a lead purged from Trash purges its files": deletes every object
 * of the lead at once (removed or not) and marks the rows purged. Nothing
 * calls it yet: Trash has restore but no permanent delete (open question
 * 351); the permanent delete must call this before it deletes the lead row.
 */
export async function purgeLeadFiles(
  db: Database,
  leadId: string,
  { now = new Date(), storage = getFileStorage() }: { now?: Date; storage?: FileStorage } = {},
): Promise<PurgeResult> {
  if (!isUuid(leadId)) throw new InvalidInputError("Not a lead id.");
  const rows = await db
    .select({ id: leadFiles.id, storageKey: leadFiles.storageKey, deletedAt: leadFiles.deletedAt })
    .from(leadFiles)
    .where(and(eq(leadFiles.leadId, leadId), isNull(leadFiles.purgedAt)));
  return purgeRows(db, storage, rows, now);
}
