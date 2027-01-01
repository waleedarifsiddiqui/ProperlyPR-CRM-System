import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { resolveStorageConfig, S3FileStorage, type StoredObject } from "./file-storage";

/**
 * Where full-export zips live (unit 6.4; docs/architecture.md "Full export
 * (unit 6.4)"). The same choice as files (unit 3.6, `resolveStorageConfig`
 * in src/server/file-storage.ts, done rules files.md 1 and 7): the 3.6
 * bucket when the S3 variables are set (objects under `exports/`), otherwise
 * local disk under `.data/exports/` (development and tests only). Tests
 * never touch a real bucket, by the same guard.
 *
 * A zip is first written to a file on this machine as it is built (never
 * held in memory): under `.data/exports/` for the local driver (then renamed
 * into place), or the system temp folder for the bucket (then uploaded with
 * its length, and the temp file deleted).
 *
 * Keys are made here only: `exports/<uuid>.zip`. Nothing else is accepted,
 * so no key can reach another folder or a lead's file.
 */

const KEY_PATTERN = /^exports\/([0-9a-f-]{36})\.zip$/;

export function exportKeyFor(exportId: string): string {
  const key = `exports/${exportId}.zip`;
  if (!KEY_PATTERN.test(key)) throw new Error("An export key must be made of an id.");
  return key;
}

export interface ExportWork {
  /** The stream the zip is written to. */
  out: WriteStream;
  /** Moves the finished file to its key (local rename, or bucket upload). Returns the stored size. */
  commit(): Promise<number>;
  /** Deletes the partial file (after a failure). Safe to call twice. */
  discard(): Promise<void>;
}

export interface ExportStorage {
  readonly kind: "s3" | "local";
  /** Opens a new file to build the export `key` into. */
  begin(key: string): Promise<ExportWork>;
  get(key: string): Promise<StoredObject | null>;
  delete(key: string): Promise<void>;
  /** Deletes partial files older than `olderThanMs` left by a server that stopped mid-export. */
  sweepPartials(olderThanMs: number, now?: Date): Promise<number>;
}

const PARTIAL_SUFFIX = ".zip.part";

async function openPartial(folder: string, id: string): Promise<{ file: string; out: WriteStream }> {
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, `${id}-${randomUUID()}${PARTIAL_SUFFIX}`);
  const out = createWriteStream(file, { flags: "wx" });
  await new Promise<void>((resolve, reject) => {
    out.once("open", () => resolve());
    out.once("error", reject);
  });
  return { file, out };
}

async function closeStream(out: WriteStream): Promise<void> {
  if (out.closed) return;
  await new Promise<void>((resolve, reject) => {
    out.once("error", reject);
    out.end(() => resolve());
  });
}

async function sweep(folder: string, olderThanMs: number, now: Date): Promise<number> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(PARTIAL_SUFFIX)) continue;
    const file = path.join(folder, name);
    try {
      if (now.getTime() - (await stat(file)).mtimeMs > olderThanMs) {
        await rm(file, { force: true });
        removed++;
      }
    } catch {
      // Gone already, or in use; the next sweep tries again.
    }
  }
  return removed;
}

function idOf(key: string): string {
  const match = KEY_PATTERN.exec(key);
  if (!match) throw new Error("Not an export key.");
  return match[1];
}

export class LocalExportStorage implements ExportStorage {
  readonly kind = "local" as const;
  constructor(private readonly root: string) {}

  private pathOf(key: string): string {
    return path.join(this.root, `${idOf(key)}.zip`);
  }

  async begin(key: string): Promise<ExportWork> {
    const target = this.pathOf(key);
    const { file, out } = await openPartial(this.root, idOf(key));
    return {
      out,
      commit: async () => {
        await closeStream(out);
        await rename(file, target);
        return (await stat(target)).size;
      },
      discard: async () => {
        out.destroy();
        await rm(file, { force: true });
      },
    };
  }

  async get(key: string): Promise<StoredObject | null> {
    const file = this.pathOf(key);
    try {
      const info = await stat(file);
      if (!info.isFile()) return null;
      return { body: Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, size: info.size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true });
  }

  sweepPartials(olderThanMs: number, now = new Date()): Promise<number> {
    return sweep(this.root, olderThanMs, now);
  }
}

export class BucketExportStorage implements ExportStorage {
  readonly kind = "s3" as const;
  private readonly temp = path.join(tmpdir(), "properlypr-exports");
  constructor(private readonly bucket: S3FileStorage) {}

  async begin(key: string): Promise<ExportWork> {
    idOf(key);
    const { file, out } = await openPartial(this.temp, idOf(key));
    return {
      out,
      commit: async () => {
        try {
          await closeStream(out);
          // The temp folder is outside the project: tell Turbopack not to trace it (it would trace everything).
          const size = (await stat(/*turbopackIgnore: true*/ file)).size;
          await this.bucket.put(key, createReadStream(/*turbopackIgnore: true*/ file), size, "application/zip");
          return size;
        } finally {
          await rm(file, { force: true });
        }
      },
      discard: async () => {
        out.destroy();
        await rm(file, { force: true });
      },
    };
  }

  get(key: string): Promise<StoredObject | null> {
    idOf(key);
    return this.bucket.get(key);
  }

  delete(key: string): Promise<void> {
    idOf(key);
    return this.bucket.delete(key);
  }

  sweepPartials(olderThanMs: number, now = new Date()): Promise<number> {
    return sweep(this.temp, olderThanMs, now);
  }
}

const globalForExports = globalThis as typeof globalThis & { __properlyprExportStorage?: ExportStorage };

/** The export store this server uses, chosen once per process like the files driver. */
export function getExportStorage(): ExportStorage {
  if (globalForExports.__properlyprExportStorage) return globalForExports.__properlyprExportStorage;
  const config = resolveStorageConfig();
  const storage =
    config.kind === "s3"
      ? new BucketExportStorage(new S3FileStorage(config))
      : new LocalExportStorage(path.join(process.cwd(), ".data", "exports"));
  globalForExports.__properlyprExportStorage = storage;
  return storage;
}
