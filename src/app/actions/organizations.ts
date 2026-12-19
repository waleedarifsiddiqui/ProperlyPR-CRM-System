"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { OrganizationField } from "@/lib/organization-record";
import { isExpectedError } from "@/server/errors";
import { updateOrganizationDetails } from "@/server/organizations";

/**
 * "Save" on the organization record (/organizations/[id], unit 1.5). A thin
 * wrapper: `updateOrganizationDetails` runs `requireUser()` and checks that
 * the caller is an admin or the organization's rep, so calling this directly
 * can't get round the rule. `refresh()` re-renders the page with what was saved.
 */
export async function updateOrganizationAction(
  organizationId: string,
  changes: Partial<Record<OrganizationField, string>>,
): Promise<ActionResult<{ changed: OrganizationField[]; lead: LeadSummary | null }>> {
  try {
    const data = await updateOrganizationDetails(organizationId, changes);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving an organization failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}
