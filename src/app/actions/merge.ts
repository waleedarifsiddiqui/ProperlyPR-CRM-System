"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { MergePreview, MergeResult } from "@/lib/merge";
import { ConflictError, isExpectedError, NotFoundError } from "@/server/errors";
import { getMergePreview, mergeDuplicatePair } from "@/server/merge";

/**
 * Merge of a possible-duplicate pair (unit 3.4b). Thin wrappers: the server
 * functions in src/server/merge.ts run `requireUser()` and refuse anyone who
 * isn't an admin, so calling these directly can't get round the rule.
 */

/** The merge view's side-by-side data (admins). Reads only: no refresh. */
export async function mergePreviewAction(itemId: string): Promise<ActionResult<MergePreview>> {
  try {
    return { ok: true, data: await getMergePreview(itemId) };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof NotFoundError) refresh();
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Loading a merge view failed", error);
    return { ok: false, error: "The two records couldn't be loaded. Check your connection and try again." };
  }
}

/** Merges the pair, keeping `survivorId` (admins). An item someone else settled first refreshes the page. */
export async function mergeDuplicatePairAction(itemId: string, survivorId: string): Promise<ActionResult<MergeResult>> {
  try {
    const data = await mergeDuplicatePair(itemId, survivorId);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof NotFoundError || error instanceof ConflictError) refresh();
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Merging a pair failed", error);
    return { ok: false, error: "Nothing was merged. Check your connection and try again." };
  }
}
