import { connection } from "next/server";
import { isDatabaseReachable } from "@/server/health";

/** GET /api/health: 200 when the app and its database are up, 503 otherwise. */
export async function GET() {
  // Answer per request; never prerender this at build time.
  await connection();
  const ok = await isDatabaseReachable();
  return Response.json(
    { status: ok ? "ok" : "unavailable" },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
