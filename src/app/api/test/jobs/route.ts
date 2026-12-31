import { eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { notificationSettings } from "@/db/schema";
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
 *
 * Unit 3.2b: `trigger: "manual"` runs it as Run now would (the admin digest
 * then doesn't wait for its time of day), and `resetDigestDay: true` forgets
 * which day's digest has gone first, so each test's run sends today's digest
 * for the people it set up (the digest goes once a day otherwise).
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const job = scheduledJob(body.name);
  if (!job) return Response.json({ error: "unknown job" }, { status: 404 });
  const db = await getDb();
  if (body.resetDigestDay === true) {
    await db.update(notificationSettings).set({ lastDigestDay: null }).where(eq(notificationSettings.id, "default"));
  }
  const trigger = body.trigger === "manual" ? "manual" : "timer";
  const until = Date.now() + 10_000;
  for (;;) {
    const outcome = await runJob(db, job, { trigger, force: true });
    if (outcome.ran || Date.now() > until) return Response.json(outcome, { headers: { "Cache-Control": "no-store" } });
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
