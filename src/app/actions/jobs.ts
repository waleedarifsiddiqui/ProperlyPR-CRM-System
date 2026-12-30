"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { RunNowResult } from "@/lib/jobs";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { runJobNow } from "@/server/job-admin";

/**
 * "Run now" on Settings → Scheduled jobs (unit 5.4). Thin wrapper:
 * `runJobNow` runs `requireAdmin()` itself, so a rep calling this directly is
 * refused.
 */
export async function runJobNowAction(name: string): Promise<ActionResult<RunNowResult>> {
  try {
    const data = await runJobNow(name);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Running a job failed", error);
    return { ok: false, error: "That didn't run. Check your connection and try again." };
  }
}
