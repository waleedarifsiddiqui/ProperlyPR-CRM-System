"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { TrashChange } from "@/lib/record-sections";
import { isExpectedError } from "@/server/errors";
import { restoreOrganization, restoreOrganizations, trashOrganization, trashOrganizations } from "@/server/trash";

/**
 * Trash (unit 1.7): Move to Trash and Restore. Thin wrappers: the server
 * functions in src/server/trash.ts run `requireUser()` and every permission
 * check (reps delete one organization they can edit and restore what they
 * deleted; bulk is admins only), so calling these directly can't get round
 * the rules. Nothing here deletes anything for good.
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

/**
 * Unit 3.22: `confirmation` is what the person typed in the box; for more than
 * one organization the server refuses anything but exactly "DELETE".
 */
export async function trashOrganizationsAction(
  organizationIds: string[],
  confirmation: string,
): Promise<ActionResult<{ trashed: TrashChange[]; refused: { organizationId: string; reason: string }[] }>> {
  return run(() => trashOrganizations(organizationIds, confirmation));
}

export async function restoreOrganizationsAction(
  organizationIds: string[],
): Promise<ActionResult<{ restored: TrashChange[]; refused: { organizationId: string; reason: string }[] }>> {
  return run(() => restoreOrganizations(organizationIds));
}
