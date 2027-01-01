import { connection } from "next/server";
import { getDb } from "@/db/client";
import { seedDecisionScenario, seedFirstCallsScenario } from "@/server/decision-scenario";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * End-to-end tests only (see src/server/test-routes.ts).
 *
 * POST /api/test/scenario seeds one named scenario into the test server's
 * database, beside the default mock data (never replacing it):
 *  - `{ name: "decision-list", key, extraAttempted? }`: unit 8.2's 49 leads
 *    without a next step plus 13 controls, with rep A, rep B and a manager
 *    of their own (src/server/decision-scenario.ts). Answers the ids.
 *  - `{ name: "first-calls", key, control? }`: check 2F's 46 New leads.
 * The same key always gives the same ids; each test uses its own key.
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const key = typeof body.key === "string" && body.key.trim() ? body.key.trim().slice(0, 60) : null;
  if (!key) return Response.json({ error: "key is required" }, { status: 400 });
  const db = await getDb();
  if (body.name === "decision-list") {
    const extra = typeof body.extraAttempted === "number" && body.extraAttempted > 0 ? Math.min(200, Math.floor(body.extraAttempted)) : 0;
    return Response.json(await seedDecisionScenario(db, { key, extraAttempted: extra }));
  }
  if (body.name === "first-calls") {
    return Response.json(await seedFirstCallsScenario(db, { key, control: body.control === true }));
  }
  return Response.json({ error: "unknown scenario" }, { status: 404 });
}
