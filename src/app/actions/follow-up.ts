"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { FollowUpTimes } from "@/lib/follow-up";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { saveFollowUpTimes } from "@/server/follow-up";
import { resumeFollowUp } from "@/server/track-pause";

/**
 * Settings → "Follow-up times" (unit 3.7a-1, done rule follow-up.md 2). Thin
 * wrapper: `saveFollowUpTimes` runs `requireAdmin()` itself, so a rep calling
 * this directly is refused.
 */
export async function saveFollowUpTimesAction(input: { first: string; second: string }): Promise<ActionResult<FollowUpTimes>> {
  try {
    const data = await saveFollowUpTimes(input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the follow-up times failed", error);
    return { ok: false, error: "The times weren't saved. Check your connection and try again." };
  }
}

/**
 * Unit 5.5a (done rule cadences.md 2): Resume on a follow-up paused after the
 * lead replied. Thin wrapper: `resumeFollowUp` checks the session, that the
 * person may change the lead (`canEditLead`) and that the track is paused.
 */
export async function resumeFollowUpAction(leadId: string): Promise<ActionResult<{ leadId: string }>> {
  try {
    const data = await resumeFollowUp(leadId);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Resuming the follow-up failed", error);
    return { ok: false, error: "The follow-up wasn't resumed. Check your connection and try again." };
  }
}
