import type { Database } from "@/db/client";
import {
  cleanScenarioToken,
  RETURN_TO_RESULTS_SCENARIO,
  ScenarioTokenUsedError,
  seedReturnToResults,
} from "@/server/scenarios/return-to-results";

/**
 * Named seed scenarios for the end-to-end tests: POST /api/test/seed with a
 * JSON body `{ "scenario": "<name>", ... }` loads that scenario's fixture on
 * top of whatever is there, instead of the default mock data (a POST with no
 * body still loads the mock data, as every other spec expects). Served only
 * where the test routes are on (src/server/test-routes.ts); the seed route
 * checks that before calling this.
 *
 * Scenarios:
 *  - "return-to-results" (unit 8.7, rep-workflow-fixes.md 7A–7C): `{ token }`,
 *    4 to 24 letters, new to this database (400 otherwise, 409 when used
 *    already); see src/server/scenarios/return-to-results.ts.
 */

/** The scenario asked for, or null for the default mock data (no body, or a body without `scenario`). */
export async function readSeedScenario(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text.trim()) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { scenario: "" };
  }
  if (!body || typeof body !== "object" || !("scenario" in body)) return null;
  return body as Record<string, unknown>;
}

export async function runSeedScenario(db: Database, body: Record<string, unknown>): Promise<Response> {
  if (body.scenario === RETURN_TO_RESULTS_SCENARIO) {
    const token = cleanScenarioToken(body.token);
    if (!token) return Response.json({ error: "token: 4 to 24 letters" }, { status: 400 });
    try {
      return Response.json(await seedReturnToResults(db, { token }));
    } catch (error) {
      if (error instanceof ScenarioTokenUsedError) return Response.json({ error: error.message }, { status: 409 });
      throw error;
    }
  }
  return Response.json({ error: `Unknown scenario ${JSON.stringify(body.scenario ?? null)}` }, { status: 400 });
}
