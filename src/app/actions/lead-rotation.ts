"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { AssignBatchResult, AssignPreview, RotationView } from "@/lib/lead-rotation";
import { isExpectedError } from "@/server/errors";
import { assignUnassignedBatch, previewAssignUnassigned, setRotationMembership } from "@/server/lead-rotation";

/**
 * Unit 3.3, lead assignment rules (done rules docs/done/lead-assignment.md 1
 * and 2). Thin wrappers: every server function behind them calls
 * `requireAdmin()` first, so a rep calling one directly is refused.
 */

/** Settings → "Lead rotation": put someone in the rotation or take them out ("on leave"). */
export async function setRotationMembershipAction(userId: string, inRotation: boolean): Promise<ActionResult<RotationView>> {
  try {
    const data = await setRotationMembership(userId, inRotation);
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Changing the lead rotation failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The rotation wasn't changed. Check your connection and try again." };
  }
}

/** "Assign unassigned leads": the question first ("Assign 143 unassigned leads to 4 reps?"). */
export async function previewAssignUnassignedAction(): Promise<ActionResult<AssignPreview>> {
  try {
    return { ok: true, data: await previewAssignUnassigned() };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Counting unassigned leads failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The unassigned leads couldn't be counted. Check your connection and try again." };
  }
}

/**
 * "Assign unassigned leads": one batch (the screen calls it again with
 * `next` until it is null). The last one refreshes the page, so the list
 * shows the reps; the batches before it are published live lead by lead.
 */
export async function assignUnassignedBatchAction(after: string | null): Promise<ActionResult<AssignBatchResult>> {
  try {
    const data = await assignUnassignedBatch(after);
    if (data.next === null) refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Assigning unassigned leads failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The assignment stopped. What was assigned before is saved; press the button again for the rest." };
  }
}
