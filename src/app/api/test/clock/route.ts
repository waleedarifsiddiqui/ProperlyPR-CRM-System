import { connection } from "next/server";
import { clockOverride, setClockOverride } from "@/lib/clock";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * End-to-end tests only (see src/server/test-routes.ts).
 *
 * POST /api/test/clock `{ "now": "<ISO instant>" }` freezes the server's
 * clock (src/lib/clock.ts) at that instant; `{ "now": null }` goes back to
 * the real time. Answers `{ now }`, the override now in force (null: real time).
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const value = body.now;
  if (value !== null && typeof value !== "string") return Response.json({ error: "now must be an ISO instant or null" }, { status: 400 });
  if (!setClockOverride(value)) return Response.json({ error: "now must be an ISO instant or null" }, { status: 400 });
  return Response.json({ now: clockOverride() });
}
