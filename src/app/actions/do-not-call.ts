"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import { clearDoNotCall } from "@/server/do-not-call";
import { isExpectedError } from "@/server/errors";

/**
 * "Clear do not call" on the Do Not Call section (unit 1.7). Admins only:
 * `clearDoNotCall` runs `requireUser()` and refuses anyone else with
 * ForbiddenError, so a rep calling this directly gets "Only admins can clear
 * do not call." A reason is required.
 */
export async function clearDoNotCallAction(leadId: string, reason: string): Promise<ActionResult<LeadSummary>> {
  try {
    const data = await clearDoNotCall(leadId, reason);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Clearing do not call failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}
