import { connection } from "next/server";
import { getDb } from "@/db/client";
import { scheduledJob } from "@/server/job-list";
import { runJob } from "@/server/jobs";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * End-to-end tests only (see src/server/test-routes.ts; unit 5.4).
 *
 * POST /api/test/jobs `{ name }` runs one scheduled job now, as the timer
 * would (the e2e server starts with DISABLE_SCHEDULED_JOBS=1, so runs happen
 * only when a test asks). Answers the run's outcome. When a run holds the
 * job it waits for it (up to 10 s) and runs again, so a test always sees a
 * run that started after its request.
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const job = scheduledJob(body.name);
  if (!job) return Response.json({ error: "unknown job" }, { status: 404 });
  const db = await getDb();
  const until = Date.now() + 10_000;
  for (;;) {
    const outcome = await runJob(db, job, { trigger: "timer", force: true });
    if (outcome.ran || Date.now() > until) return Response.json(outcome, { headers: { "Cache-Control": "no-store" } });
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
