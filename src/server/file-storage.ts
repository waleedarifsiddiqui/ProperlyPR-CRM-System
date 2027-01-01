import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { areTestRoutesEnabled } from "./test-routes";

/**
 * Where the bytes of lead files live (unit 3.6; done rules files.md 1 and 7;
 * docs/architecture.md "Files and attachments (unit 3.6)").
 *
 * One interface, two drivers, chosen once per server process from the
 * environment:
 *
 * - `s3` when `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and
 *   `S3_SECRET_ACCESS_KEY` are all set (`S3_REGION` optional, default
 *   `auto`): the private Railway Storage Bucket in production, or any other
 *   S3-compatible store (a variables change, rule 1). Path-style addressing;
 *   objects are written without any ACL, so the bucket's own private policy
 *   applies; the bucket's URL never leaves the server (downloads stream
 *   through /api/files/<id>, src/server/lead-files.ts).
 * - `local` otherwise: files under `.data/files/` (git-ignored), for
 *   development and tests only (rule 7). Settings says which is in use.
 *
 * Tests never touch a real bucket (rule 7): wherever the test routes are on
 * or NODE_ENV is "test", the `s3` driver is used only when `S3_ENDPOINT` is
 * the in-process fake (`http://localhost:<port>/api/test/s3`,
 * src/app/api/test/s3/[...path]/route.ts); any other endpoint falls back to
 * `local`.
 *
 * Keys are made by the server only (`leads/<leadId>/<fileId>`, both uuids);
 * the local driver refuses anything else, so no key can leave its folder.
 */

export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  size: number | null;
}

export interface FileStorage {
  readonly kind: "s3" | "local";
  /** Writes `body` (exactly `size` bytes) under `key`. Throws if the body fails or is a different length. */
  put(key: string, body: Readable, size: number, contentType: string): Promise<void>;
  /** The object as a stream, or null when it isn't there. */
  get(key: string): Promise<StoredObject | null>;
  /** Deletes the object; deleting one that isn't there is not an error. */
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

type Env = Partial<Record<string, string | undefined>>;

export type StorageConfig =
  | {
      kind: "s3";
      endpoint: string;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      region: string;
    }
  | { kind: "local"; root: string; reason: "not_configured" | "incomplete" | "test_guard" };

const S3_NAMES = ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const;

const KEY_PATTERN = /^leads\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

/** The object key of a file: no user-supplied text, ever. */
export function storageKeyFor(leadId: string, fileId: string): string {
  const key = `leads/${leadId}/${fileId}`;
  if (!KEY_PATTERN.test(key)) throw new Error("A file key must be made of two ids.");
  return key;
}

function isFakeEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return (
      (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
      (url.pathname === "/api/test/s3" || url.pathname.startsWith("/api/test/s3/"))
    );
  } catch {
    return false;
  }
}

/** Which driver these variables choose (exported for the Settings notice and the docs' checks). */
export function resolveStorageConfig(env: Env = process.env, cwd = process.cwd()): StorageConfig {
  const root = path.join(cwd, ".data", "files");
  const values = S3_NAMES.map((name) => env[name]?.trim() ?? "");
  const set = values.filter(Boolean).length;
  if (set === 0) return { kind: "local", root, reason: "not_configured" };
  if (set < S3_NAMES.length) return { kind: "local", root, reason: "incomplete" };
  const [endpoint, bucket, accessKeyId, secretAccessKey] = values;
  const testing = env.NODE_ENV === "test" || areTestRoutesEnabled(env);
  if (testing && !isFakeEndpoint(endpoint)) return { kind: "local", root, reason: "test_guard" };
  return { kind: "s3", endpoint, bucket, accessKeyId, secretAccessKey, region: env.S3_REGION?.trim() || "auto" };
}

// --- local disk ---------------------------------------------------------------------------

export class LocalFileStorage implements FileStorage {
  readonly kind = "local" as const;
  constructor(private readonly root: string) {}

  private pathOf(key: string): string {
    if (!KEY_PATTERN.test(key)) throw new Error("Not a file key.");
    return path.join(this.root, ...key.split("/"));
  }

  async put(key: string, body: Readable, size: number): Promise<void> {
    const target = this.pathOf(key);
    await mkdir(path.dirname(target), { recursive: true });
    // Written under a temporary name and renamed, so a failed upload leaves nothing under the key.
    const partial = `${target}.part-${randomUUID()}`;
    try {
      await pipeline(body, createWriteStream(partial, { flags: "wx" }));
      const written = (await stat(partial)).size;
      if (written !== size) throw new Error("The upload was cut short.");
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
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

  async exists(key: string): Promise<boolean> {
    try {
      return (await stat(this.pathOf(key))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}

// --- S3-compatible bucket -----------------------------------------------------------------

function isMissing(error: unknown): boolean {
  if (error instanceof S3ServiceException) {
    return error.name === "NoSuchKey" || error.name === "NotFound" || error.$metadata?.httpStatusCode === 404;
  }
  return false;
}

export class S3FileStorage implements FileStorage {
  readonly kind = "s3" as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: Extract<StorageConfig, { kind: "s3" }>) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      // S3-compatible stores (Railway's Tigris, R2) don't all take the SDK's newer default
      // checksums on every request; send and check them only where the API requires them.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  async put(key: string, body: Readable, size: number, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: size, ContentType: contentType }),
    );
  }

  async get(key: string): Promise<StoredObject | null> {
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!out.Body) return null;
      return { body: out.Body.transformToWebStream() as ReadableStream<Uint8Array>, size: out.ContentLength ?? null };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
}

// --- the process's driver -----------------------------------------------------------------

const globalForStorage = globalThis as typeof globalThis & { __properlyprFileStorage?: FileStorage };

/** The driver this server uses, chosen on first use from the environment (once per process). */
export function getFileStorage(): FileStorage {
  if (globalForStorage.__properlyprFileStorage) return globalForStorage.__properlyprFileStorage;
  const config = resolveStorageConfig();
  if (config.kind === "local" && config.reason === "incomplete") {
    const missing = S3_NAMES.filter((name) => !process.env[name]?.trim());
    console.warn(`Files: some S3 variables are set but not ${missing.join(", ")}; storing files on local disk.`);
  } else if (config.kind === "local" && config.reason === "test_guard") {
    console.warn("Files: test mode keeps files off real buckets; storing files on local disk.");
  }
  const storage = config.kind === "s3" ? new S3FileStorage(config) : new LocalFileStorage(config.root);
  globalForStorage.__properlyprFileStorage = storage;
  return storage;
}

/** Rule 7: what Settings says about where files are kept. */
export interface StorageNotice {
  kind: "s3" | "local";
  text: string;
  /** Set when some S3 variables are set but not all (or test mode overrode them). */
  warning: string | null;
}

export function describeFileStorage(env: Env = process.env): StorageNotice {
  const config = resolveStorageConfig(env);
  if (config.kind === "s3") return { kind: "s3", text: "Files are stored in the Railway bucket.", warning: null };
  const text = "Files are stored on this machine under .data/files (development only).";
  if (config.reason === "incomplete") {
    const missing = S3_NAMES.filter((name) => !env[name]?.trim());
    return { kind: "local", text, warning: `Some storage variables are set, but ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing.` };
  }
  if (config.reason === "test_guard") return { kind: "local", text, warning: "Test mode: the bucket variables are ignored." };
  return { kind: "local", text, warning: null };
}
