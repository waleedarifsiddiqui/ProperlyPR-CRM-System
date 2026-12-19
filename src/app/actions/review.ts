"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { resolveReviewItem } from "@/server/review";

/**
 * "Mark resolved" on Review. `resolveReviewItem` checks the person itself
 * (an admin, or the rep the lead is assigned to).
 */
export async function resolveReviewItemAction(itemId: string): Promise<ActionResult<{ id: string }>> {
  try {
    const data = await resolveReviewItem(itemId);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Resolving a review item failed", error);
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}
