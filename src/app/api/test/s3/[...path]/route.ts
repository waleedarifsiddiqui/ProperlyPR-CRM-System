import { createHash } from "node:crypto";
import { connection } from "next/server";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * A fake S3-compatible bucket for the end-to-end tests and checks by hand
 * only (unit 3.6; see src/server/test-routes.ts: a production build compiles
 * this to "not found"). Point the CRM at it with
 * `S3_ENDPOINT=http://localhost:3100/api/test/s3` and any bucket name, key id
 * and secret; src/server/file-storage.ts then uses its `s3` driver, the one
 * production uses with the Railway bucket. It is the only S3 endpoint that
 * driver accepts while the test routes are on (done rule files.md 7).
 *
 * In memory, per server process. The SigV4 headers the SDK sends are
 * accepted without being checked. Path-style, as the driver asks:
 *
 * - PUT    /api/test/s3/<bucket>/<key>   stores the body → 200 with an ETag
 * - GET    /api/test/s3/<bucket>/<key>   the object, or 404 `NoSuchKey`
 * - HEAD   /api/test/s3/<bucket>/<key>   its headers, or 404
 * - DELETE /api/test/s3/<bucket>/<key>   204, whether it was there or not
 *
 * For checks: GET /api/test/s3/_fake/objects lists `{ bucket, key, size, contentType }`.
 */

interface FakeObject {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
  lastModified: Date;
}

const store = globalThis as unknown as { __fakeS3?: Map<string, FakeObject> };

function objects(): Map<string, FakeObject> {
  store.__fakeS3 ??= new Map();
  return store.__fakeS3;
}

function xmlError(code: string, message: string, status: number): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${message}</Message></Error>`, {
    status,
    headers: { "Content-Type": "application/xml" },
  });
}

function headersOf(object: FakeObject): Record<string, string> {
  return {
    "Content-Type": object.contentType,
    "Content-Length": String(object.bytes.byteLength),
    ETag: object.etag,
    "Last-Modified": object.lastModified.toUTCString(),
  };
}

async function handle(request: Request, path: string[], method: string): Promise<Response> {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();

  if (method === "GET" && path.join("/") === "_fake/objects") {
    const list = [...objects().entries()].map(([id, o]) => {
      const [bucket, ...key] = id.split("/");
      return { bucket, key: key.join("/"), size: o.bytes.byteLength, contentType: o.contentType };
    });
    return Response.json(list, { headers: { "Cache-Control": "no-store" } });
  }

  const [bucket, ...rest] = path;
  const key = rest.join("/");
  if (!bucket || !key) return xmlError("InvalidRequest", "This fake answers object requests only.", 400);
  const id = `${bucket}/${key}`;

  if (method === "PUT") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const etag = `"${createHash("md5").update(bytes).digest("hex")}"`;
    objects().set(id, {
      bytes,
      contentType: request.headers.get("content-type") ?? "application/octet-stream",
      etag,
      lastModified: new Date(),
    });
    return new Response(null, { status: 200, headers: { ETag: etag } });
  }
  if (method === "DELETE") {
    objects().delete(id);
    return new Response(null, { status: 204 });
  }
  const object = objects().get(id);
  if (method === "HEAD") return new Response(null, { status: object ? 200 : 404, headers: object ? headersOf(object) : {} });
  if (method === "GET") {
    if (!object) return xmlError("NoSuchKey", "The specified key does not exist.", 404);
    return new Response(object.bytes.slice(), { status: 200, headers: headersOf(object) });
  }
  return xmlError("MethodNotAllowed", "Not supported by this fake.", 405);
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: Request, context: Context) {
  return handle(request, (await context.params).path, "GET");
}

export async function HEAD(request: Request, context: Context) {
  return handle(request, (await context.params).path, "HEAD");
}

export async function PUT(request: Request, context: Context) {
  return handle(request, (await context.params).path, "PUT");
}

export async function DELETE(request: Request, context: Context) {
  return handle(request, (await context.params).path, "DELETE");
}
