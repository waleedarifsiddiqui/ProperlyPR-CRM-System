import { connection } from "next/server";
import { setTestNow, testNowOverride } from "@/lib/clock";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * End-to-end tests only (see src/server/test-routes.ts).
 *
 * POST /api/test/clock { now: ISO instant | null } freezes the server's
 * "now" (`now()` in src/lib/clock.ts) at that instant, or clears it (null) so
 * the real time is used again. GET answers { now } (the override, or null).
 * tests/e2e/helpers/clock.ts sets the browser's clock to the same instant.
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as { now?: unknown };
  let instant: Date | null = null;
  if (body.now !== null && body.now !== undefined) {
    instant = typeof body.now === "string" ? new Date(body.now) : new Date(NaN);
    if (Number.isNaN(instant.getTime())) return Response.json({ error: "now must be an ISO instant or null" }, { status: 400 });
  }
  setTestNow(instant);
  return Response.json({ now: testNowOverride()?.toISOString() ?? null });
}

export async function GET() {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  return Response.json({ now: testNowOverride()?.toISOString() ?? null });
}
