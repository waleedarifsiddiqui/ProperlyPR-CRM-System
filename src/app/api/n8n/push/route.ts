import { connection } from "next/server";
import { handleN8nPush, N8N_MAX_BODY_BYTES } from "@/server/n8n";

/**
 * POST /api/n8n/push: research pushed by N8N workflows (unit 2.5). Machine to
 * machine, so there is no session: every request needs
 * `Authorization: Bearer <key>` with a key an admin created in Settings → N8N.
 * Everything else is in src/server/n8n.ts; this only reads the body, refusing
 * it past N8N_MAX_BODY_BYTES (64 KB) without reading further. How to set up a
 * workflow: docs/n8n.md.
 */

async function readLimited(request: Request): Promise<{ body: string | null; bytes: number }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > N8N_MAX_BODY_BYTES) return { body: null, bytes: declared };
  if (!request.body) return { body: "", bytes: 0 };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > N8N_MAX_BODY_BYTES) {
      await reader.cancel();
      return { body: null, bytes };
    }
    body += decoder.decode(value, { stream: true });
  }
  return { body: body + decoder.decode(), bytes };
}

/**
 * The caller's address as the hosting proxy reports it. x-real-ip first: both
 * Railway's edge and Vercel set it from the connection, while what a proxy
 * does with a caller's own x-forwarded-for (replace or append) isn't
 * documented everywhere. The first x-forwarded-for entry only when there is
 * no x-real-ip (running without such a proxy, where it could be forged).
 */
function clientIp(request: Request): string | null {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim() || null;
  return null;
}

export async function POST(request: Request) {
  await connection();
  const { body, bytes } = await readLimited(request);
  const result = await handleN8nPush({ headers: request.headers, body, bodyBytes: bytes, ip: clientIp(request) });
  return Response.json(result.body, {
    status: result.status,
    headers: { "Cache-Control": "no-store", ...(result.headers ?? {}) },
  });
}
