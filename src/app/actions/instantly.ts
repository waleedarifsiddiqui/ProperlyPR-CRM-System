"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { CampaignAssignmentView, CampaignChoices, InstantlyAddResult } from "@/lib/instantly-campaigns";
import type { InstantlyConnectionView } from "@/lib/instantly-types";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import { clearDoNotEmail } from "@/server/do-not-email";
import { isExpectedError } from "@/server/errors";
import { InstantlyApiError } from "@/server/instantly-api";
import { addLeadsToInstantlyCampaign, getCampaignChoices, setCampaignReps } from "@/server/instantly-campaigns";
import { connectInstantlyWebhooks, removeInstantlyWebhook } from "@/server/instantly-settings";
import { crmPublicUrl } from "@/server/public-url";

/**
 * Server Actions for Instantly (unit 2.7). Thin wrappers: each server
 * function checks the role itself (`requireAdmin()`, or the admin check in
 * `clearDoNotEmail`), so a rep calling one directly is refused. Refusals and
 * Instantly's own errors (their messages never carry the key) come back as
 * `{ ok: false, error }` for the page to show.
 */

async function run<T>(what: string, work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof InstantlyApiError) return { ok: false, error: error.message };
    console.error(`${what} failed`, error instanceof Error ? error.message : error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function connectInstantlyAction(): Promise<ActionResult<InstantlyConnectionView>> {
  return run("Connecting Instantly webhooks", () => connectInstantlyWebhooks());
}

export async function removeInstantlyWebhookAction(connectionId: string): Promise<ActionResult<null>> {
  return run("Removing the Instantly webhook", async () => {
    await removeInstantlyWebhook(connectionId);
    return null;
  });
}

/** "Clear do not email" on a lead (admins only; a reason is required). */
export async function clearDoNotEmailAction(leadId: string, reason: string): Promise<ActionResult<LeadSummary>> {
  return run("Clearing do not email", () => clearDoNotEmail(leadId, reason));
}

/**
 * Unit 2.8: the campaigns this person may add leads to (admins every
 * campaign; a rep the ones assigned to them). Reads only; no refresh.
 */
export async function instantlyCampaignChoicesAction(): Promise<ActionResult<CampaignChoices>> {
  try {
    return { ok: true, data: await getCampaignChoices() };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof InstantlyApiError) return { ok: false, error: error.message };
    console.error("Listing Instantly campaigns failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The campaigns didn't load. Check your connection and try again." };
  }
}

/**
 * Unit 2.8: "Add to Instantly campaign" from the record, the slide-over and
 * the bulk bar. A thin wrapper: the server function runs `requireUser()`, the
 * campaign check (a rep only to their campaigns), the visibility check and,
 * under each lead's lock, the email guard and the address check (do-not-call,
 * paused, do-not-email, Email allowed = No and unsubscribed addresses are
 * never sent), so calling this directly can't get round them.
 */
export async function addToInstantlyCampaignAction(
  leadIds: string[],
  campaignId: string,
): Promise<ActionResult<InstantlyAddResult>> {
  try {
    const data = await addLeadsToInstantlyCampaign(leadIds, campaignId, { baseUrl: await crmPublicUrl() });
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof InstantlyApiError) return { ok: false, error: error.message };
    console.error("Add to Instantly campaign failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "Nothing was added. Check your connection and try again." };
  }
}

/** Unit 2.8: Settings → Instantly, the reps a campaign is assigned to (admins only). */
export async function setInstantlyCampaignRepsAction(
  campaignId: string,
  userIds: string[],
): Promise<ActionResult<CampaignAssignmentView>> {
  return run("Assigning an Instantly campaign", () => setCampaignReps(campaignId, userIds));
}
