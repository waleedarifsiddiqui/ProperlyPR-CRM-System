"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { CampaignImportResult } from "@/lib/campaign-import";
import type { ActionResult } from "@/lib/lead-types";
import { importDialerCampaign } from "@/server/campaign-import";
import { isExpectedError } from "@/server/errors";
import { JustCallApiError } from "@/server/justcall-api";

/**
 * "Import contacts" on Settings → JustCall (unit 2.17). A thin wrapper:
 * `importDialerCampaign` runs `requireAdmin()` and checks the campaign is an
 * active one in JustCall, so calling this directly can't get round either.
 * `startPage` continues a run that stopped early.
 */
export async function importDialerCampaignAction(campaignId: string, startPage = 0): Promise<ActionResult<CampaignImportResult>> {
  try {
    const data = await importDialerCampaign(campaignId, { startPage });
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof JustCallApiError) return { ok: false, error: error.message };
    console.error("Importing a Sales Dialer campaign failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The import didn't run. Check your connection and try again." };
  }
}
