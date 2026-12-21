"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { queueRemovalsForBlockedLeads, retryOutreachRemoval, type BackfillCounts } from "@/server/outreach-removals";

/**
 * Server Actions for "Leaving outreach automatically" (unit 2.12): Retry on
 * a failed removal (the record, the slide-over, Settings → Leaving outreach)
 * and the back-fill button. Thin wrappers: each server function runs
 * `requireAdmin()` itself, so a rep calling one directly is refused.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Leaving outreach action failed", error);
    return { ok: false, error: "That didn't go through. Check your connection and try again." };
  }
}

export async function retryOutreachRemovalAction(removalId: string): Promise<ActionResult<null>> {
  return run(async () => {
    await retryOutreachRemoval(removalId);
    return null;
  });
}

export async function queueBlockedRemovalsAction(): Promise<ActionResult<BackfillCounts>> {
  return run(() => queueRemovalsForBlockedLeads());
}
