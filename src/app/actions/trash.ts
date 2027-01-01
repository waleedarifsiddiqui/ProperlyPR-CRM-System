"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { TrashChange } from "@/lib/record-sections";
import { isExpectedError } from "@/server/errors";
import { restoreOrganization, trashOrganization } from "@/server/trash";

/**
 * Trash (unit 1.7): Move to Trash and Restore. Thin wrappers: the server
 * functions in src/server/trash.ts run `requireUser()` and every permission
 * check (reps delete one organization they can edit and restore what they
 * deleted; bulk is admins only), so calling these directly can't get round
 * the rules. Nothing here deletes anything for good. Several at once (the
 * bulk bar's Move to Trash and its Undo) go through `POST /api/leads/bulk`
 * since unit 3.17, to the same `trashOrganizations` / `restoreOrganizations`.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Trash action failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function trashOrganizationAction(organizationId: string): Promise<ActionResult<TrashChange>> {
  return run(() => trashOrganization(organizationId));
}

export async function restoreOrganizationAction(organizationId: string): Promise<ActionResult<TrashChange>> {
  return run(() => restoreOrganization(organizationId));
}
