import { connection } from "next/server";
import { getDb } from "@/db/client";
import { seedDatabase, type SeedSummary } from "@/db/seed-data";
import { readSeedScenario, runSeedScenario } from "@/server/seed-scenarios";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * POST /api/test/seed: end-to-end tests only (see src/server/test-routes.ts).
 * Loads the mock data into the test server's in-memory database. Idempotent;
 * concurrent calls share one run.
 */
const globalForSeed = globalThis as typeof globalThis & { __properlyprE2eSeed?: Promise<SeedSummary> };

export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  // Unit 8.7: a named scenario (`{ "scenario": … }`, src/server/seed-scenarios.ts) instead of the mock data.
  const scenario = await readSeedScenario(request);
  if (scenario) return runSeedScenario(await getDb(), scenario);
  globalForSeed.__properlyprE2eSeed ??= (async () => seedDatabase(await getDb()))();
  try {
    return Response.json(await globalForSeed.__properlyprE2eSeed);
  } catch (error) {
    globalForSeed.__properlyprE2eSeed = undefined;
    throw error;
  }
}
