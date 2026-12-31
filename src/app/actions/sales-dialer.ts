"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { DialerAddResult, DialerCampaignChoices } from "@/lib/sales-dialer";
import { isExpectedError } from "@/server/errors";
import { JustCallApiError } from "@/server/justcall-api";
import { crmPublicUrl } from "@/server/public-url";
import { addLeadsToDialerCampaign, createDialerCampaignAndAdd, getDialerCampaignChoices } from "@/server/sales-dialer";

/**
 * "Add to Sales Dialer" (unit 2.16), from the record, the slide-over and the
 * bulk bar. Thin wrappers: the server functions run `requireUser()`, the
 * campaign check (a rep only to the campaigns JustCall assigns them), the
 * visibility check and, under each lead's lock, the outreach guard
 * (do-not-call, paused, Trash and no-phone leads are never added), so calling
 * these directly can't get round them.
 */

/** The Sales Dialer campaigns this person may add leads to. Reads only; no refresh. */
export async function dialerCampaignChoicesAction(): Promise<ActionResult<DialerCampaignChoices>> {
  try {
    return { ok: true, data: await getDialerCampaignChoices() };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof JustCallApiError) return { ok: false, error: error.message };
    console.error("Listing Sales Dialer campaigns failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The campaigns didn't load. Check your connection and try again." };
  }
}

export async function addToSalesDialerAction(leadIds: string[], campaignId: string): Promise<ActionResult<DialerAddResult>> {
  try {
    const data = await addLeadsToDialerCampaign(leadIds, campaignId, { baseUrl: await crmPublicUrl() });
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof JustCallApiError) return { ok: false, error: error.message };
    console.error("Add to Sales Dialer failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "Nothing was added. Check your connection and try again." };
  }
}

/**
 * Unit 3.24, "New campaign" in the bulk bar's Add to Sales Dialer: creates the
 * campaign in JustCall, records it, then adds the leads exactly as above (the
 * server function checks everything again).
 */
export async function createDialerCampaignAction(leadIds: string[], name: string): Promise<ActionResult<DialerAddResult>> {
  try {
    const data = await createDialerCampaignAndAdd(leadIds, name, { baseUrl: await crmPublicUrl() });
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof JustCallApiError) return { ok: false, error: error.message };
    console.error("New Sales Dialer campaign failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The campaign may not have been created. Check JustCall's Sales Dialer before trying again." };
  }
}
