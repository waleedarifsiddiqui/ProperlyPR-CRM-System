import { getDb } from "@/db/client";
import type { JobView, RunNowResult } from "@/lib/jobs";
import { requireAdmin } from "./auth";
import { NotFoundError } from "./errors";
import { scheduledJob, SCHEDULED_JOBS } from "./job-list";
import { loadJobViews, runJob } from "./jobs";

/**
 * Settings' "Scheduled jobs" card (unit 5.4): each job's last run, its last
 * error, and "Run now". Admins only; `requireAdmin()` checks, so calling the
 * actions directly can't get round it.
 */

export async function listScheduledJobs(): Promise<JobView[]> {
  await requireAdmin();
  return loadJobViews(await getDb(), SCHEDULED_JOBS);
}

/** "Run now": runs the job at once, unless a run holds it already. */
export async function runJobNow(name: unknown): Promise<RunNowResult> {
  const user = await requireAdmin();
  const job = scheduledJob(name);
  if (!job) throw new NotFoundError("There is no such job.");
  const outcome = await runJob(await getDb(), job, { trigger: "manual", force: true, userId: user.id });
  if (!outcome.ran) return { ran: false, reason: "busy" };
  if (!outcome.ok) return { ran: true, ok: false, error: outcome.error };
  return { ran: true, ok: true, summary: typeof outcome.result.summary === "string" ? outcome.result.summary : "Done." };
}
