import { connection } from "next/server";
import { clockOverride, setClockOverride } from "@/lib/clock";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * End-to-end tests only (see src/server/test-routes.ts; Phase 8's fixed
 * clock, src/lib/clock.ts).
 *
 * POST /api/test/clock `{ "now": "<ISO instant>" }` fixes the server's "now"
 * (every read of `now()` from src/lib/clock.ts: the server's queries and the
 * scheduler); `{ "now": null }` puts the real time back. Answers the clock
 * in force. GET answers it without changing it.
 *
 * The override is one value for the whole test server, so a spec that sets
 * it should reset it when it finishes (tests/e2e/helpers/clock.ts).
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => null)) as { now?: unknown } | null;
  if (!body || !("now" in body)) return Response.json({ error: 'send { "now": "<ISO>" } or { "now": null }' }, { status: 400 });
  if (body.now === null) {
    setClockOverride(null);
  } else {
    const at = typeof body.now === "string" ? new Date(body.now) : null;
    if (!at || Number.isNaN(at.getTime())) return Response.json({ error: "now must be an ISO instant or null" }, { status: 400 });
    setClockOverride(at);
  }
  return Response.json(answer(), { headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  return Response.json(answer(), { headers: { "Cache-Control": "no-store" } });
}

function answer() {
  const override = clockOverride();
  return { now: override ? override.toISOString() : null, fixed: override !== null };
}
