import { connection } from "next/server";
import { handleJustCallWebhook, WEBHOOK_MAX_BYTES } from "@/server/justcall";

/**
 * POST /api/justcall/webhook: JustCall's call events (unit 2.1). Machine to
 * machine, so there is no session: a delivery is accepted only with a valid
 * JustCall signature (`JUSTCALL_WEBHOOK_SECRET`), and everything else is in
 * src/server/justcall.ts. The body is read raw (and refused past
 * WEBHOOK_MAX_BYTES, 4 MB, room for an AI report's transcript) because the
 * signature check needs the exact delivery.
 *
 * Register it in JustCall (APIs and Webhooks → Webhook Settings) for "Call
 * completed", "Call updated" and "Call AI report generated" (and the Sales
 * Dialer ones); see docs/deployment.md, "JustCall webhook".
 */

async function readLimited(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > WEBHOOK_MAX_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > WEBHOOK_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

export async function POST(request: Request) {
  await connection();
  const body = await readLimited(request);
  if (body === null) {
    return Response.json({ error: `The body is larger than ${WEBHOOK_MAX_BYTES / 1_000_000} MB.` }, { status: 413 });
  }
  const result = await handleJustCallWebhook({ body, headers: request.headers });
  return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
