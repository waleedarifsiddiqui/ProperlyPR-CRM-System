"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { OrganizationField } from "@/lib/organization-record";
import type { CreateOrganizationBrowserResult } from "@/lib/record-sections";
import { isExpectedError } from "@/server/errors";
import { updateLeadSource } from "@/server/lead-source";
import {
  createOrganization,
  addWorkingEmail,
  createdForBrowser,
  promoteEmailCandidate,
  updateOrganizationDetails,
  type NewOrganizationInput,
} from "@/server/organizations";

/**
 * "Add organization" (unit 1.7). `createOrganization` runs `requireUser()`,
 * checks the rep choice (a rep without "Can assign reps" adds for themselves
 * only) and validates every field; a possible duplicate comes back as
 * `{ state: "duplicates" }` without creating anything.
 */
export async function createOrganizationAction(
  input: NewOrganizationInput,
): Promise<ActionResult<CreateOrganizationBrowserResult>> {
  try {
    const data = await createOrganization(input);
    if (data.state === "created") refresh();
    // Unit 3.3: a lead the rules gave to a rep this person can't see doesn't come back to them.
    return { ok: true, data: createdForBrowser(data) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Adding an organization failed", error);
    return { ok: false, error: "The organization wasn't added. Check your connection and try again." };
  }
}

/**
 * "Use as working email" on the record and the slide-over (unit 2.13). A
 * thin wrapper: `promoteEmailCandidate` runs `requireUser()`, the edit
 * permission and every check Edit runs, under the lead's lock. `expected` is
 * the address the person confirmed.
 */
export async function promoteEmailCandidateAction(
  leadId: string,
  expected: string,
): Promise<ActionResult<{ lead: LeadSummary; email: string }>> {
  try {
    const data = await promoteEmailCandidate(leadId, expected);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Using the published email failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The working email wasn't set. Check your connection and try again." };
  }
}

/**
 * "Add email" (Run 3: sales-small-fixes.md 2, R05), wherever the Email button
 * is hidden for lack of an address. A thin wrapper: `addWorkingEmail` runs
 * `requireUser()`, the edit permission and Edit's checks under the lead's lock.
 */
export async function addWorkingEmailAction(leadId: string, email: string): Promise<ActionResult<{ lead: LeadSummary; email: string }>> {
  try {
    const data = await addWorkingEmail(leadId, email);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Adding the working email failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The working email wasn't saved. Check your connection and try again." };
  }
}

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

/**
 * Unit 4.3b (done rule lead-source.md 4): an admin corrects where a lead came
 * from, in Edit details on the record. A thin wrapper: `updateLeadSource`
 * runs `requireUser()` and refuses anyone but an admin, so calling this
 * directly can't get round the rule.
 */
export async function updateLeadSourceAction(
  leadId: string,
  input: { source: string; detail: string },
): Promise<ActionResult<{ changed: boolean; lead: LeadSummary | null }>> {
  try {
    const data = await updateLeadSource(leadId, input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Changing a lead's source failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The source wasn't changed. Check your connection and try again." };
  }
}
