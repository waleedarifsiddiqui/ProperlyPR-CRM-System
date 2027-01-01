"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { DealEditInput, ProbabilityCardView } from "@/lib/deal";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import { saveStatusProbabilities, updateLeadDeal } from "@/server/deal";
import { isExpectedError } from "@/server/errors";

/**
 * Unit 4.1 (done rules reporting.md 1 and 2). Thin wrappers: `updateLeadDeal`
 * runs `requireUser()` and `canEditLead` (through `writeLeadChange`), and
 * `saveStatusProbabilities` runs `requireAdmin()`, so calling these directly
 * is refused the same way as from the screens.
 */

/** The record's and the slide-over's Deal block: value and expected close date ("" clears). */
export async function updateLeadDealAction(leadId: string, input: DealEditInput): Promise<ActionResult<{ changed: boolean; lead: LeadSummary }>> {
  try {
    const data = await updateLeadDeal(leadId, input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the deal failed", error);
    return { ok: false, error: "The deal wasn't saved. Check your connection and try again." };
  }
}

/** Settings → "Probability by status" (admins). */
export async function saveStatusProbabilitiesAction(
  input: Record<string, string>,
): Promise<ActionResult<{ view: ProbabilityCardView; changed: string[] }>> {
  try {
    const data = await saveStatusProbabilities(input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the probabilities failed", error);
    return { ok: false, error: "The probabilities weren't saved. Check your connection and try again." };
  }
}
