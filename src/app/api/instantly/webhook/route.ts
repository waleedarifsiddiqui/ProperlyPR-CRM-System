import { after, connection } from "next/server";
import { handleInstantlyWebhook, INSTANTLY_WEBHOOK_MAX_BYTES } from "@/server/instantly";

/**
 * POST /api/instantly/webhook: Instantly.ai's email events (unit 2.7).
 * Machine to machine, so there is no session: a delivery is accepted only
 * with the secret the CRM gave its subscription (sent by Instantly as
 * `Authorization: Bearer <secret>`), and everything else is in
 * src/server/instantly.ts. The body is read only once the secret checks
 * out, and refused past INSTANTLY_WEBHOOK_MAX_BYTES (4 MB) without being
 * read further.
 *
 * Connect it from Settings → Instantly (admins); see docs/deployment.md,
 * "Instantly webhook".
 */

async function readLimited(request: Request): Promise<{ body: string | null; bytes: number }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > INSTANTLY_WEBHOOK_MAX_BYTES) return { body: null, bytes: declared };
  if (!request.body) return { body: "", bytes: 0 };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > INSTANTLY_WEBHOOK_MAX_BYTES) {
      await reader.cancel();
      return { body: null, bytes: size };
    }
    body += decoder.decode(value, { stream: true });
  }
  return { body: body + decoder.decode(), bytes: size };
}

export async function POST(request: Request) {
  await connection();
  // The body is read only after the secret has been checked (an unknown
  // caller gets 401 without the server reading what it sent).
  const declared = Number(request.headers.get("content-length") ?? "0");
  const result = await handleInstantlyWebhook({
    body: () => readLimited(request),
    headers: request.headers,
    bodyBytes: Number.isFinite(declared) ? declared : 0,
  });
  // Reading a reply's conversation (unit 2.9), then removing an unsubscribed
  // address from Instantly's campaigns, run after the answer, so Instantly
  // never waits on (or retries because of) them. Neither throws.
  const { fetchThread, followUp } = result;
  if (fetchThread || followUp) {
    after(async () => {
      if (fetchThread) await fetchThread();
      if (followUp) await followUp();
    });
  }
  return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
