"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import { attachCallToLead, markCallWrongNumber, type AttachCallResult } from "@/server/call-review";
import { attachEmailToLead, type AttachEmailResult } from "@/server/email-replies";
import { dismissDuplicate } from "@/server/duplicates";
import { ConflictError, isExpectedError, NotFoundError } from "@/server/errors";
import { createLeadFromCall, type LeadFromCallResult } from "@/server/lead-from-call";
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
    // Already resolved (by someone else, say) or gone: refresh so the row leaves the list.
    if (error instanceof NotFoundError) refresh();
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Resolving a review item failed", error);
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}

/**
 * Sorting out a call on Review (unit 2.2). Thin wrappers: the server
 * functions in src/server/call-review.ts run `requireUser()` and check that
 * the person is an admin or the rep who made or took the call, so calling
 * these directly can't get round the rule. When someone else sorted the call
 * out first, the page is refreshed as well, so the item leaves the list.
 */
export async function attachCallAction(itemId: string, leadId: string): Promise<ActionResult<AttachCallResult>> {
  return run("Attaching a call", () => attachCallToLead(itemId, leadId));
}

export async function wrongNumberCallAction(itemId: string): Promise<ActionResult<{ itemId: string }>> {
  return run("Marking a call as a wrong number", () => markCallWrongNumber(itemId));
}

/**
 * "Create lead from this call" (unit 2.17). `createLeadFromCall`
 * (src/server/lead-from-call.ts) checks the person is an admin or the rep who
 * made or took the call, on the server.
 */
export async function createLeadFromCallAction(itemId: string): Promise<ActionResult<LeadFromCallResult>> {
  return run("Creating a lead from a call", () => createLeadFromCall(itemId));
}

/**
 * Attaching an email that matched no lead to a lead (unit 5.4). Admins only:
 * `attachEmailToLead` (src/server/email-replies.ts) checks.
 */
export async function attachEmailAction(itemId: string, leadId: string): Promise<ActionResult<AttachEmailResult>> {
  return run("Attaching an email", () => attachEmailToLead(itemId, leadId));
}

/**
 * "Not a duplicate" on a possible-duplicate pair (unit 3.4a). `dismissDuplicate`
 * (src/server/duplicates.ts) checks the person on the server: an admin, or the
 * rep the item's lead is assigned to when they can see both organizations.
 * An item someone else already resolved refreshes the page, so it leaves the list.
 */
export async function dismissDuplicateAction(itemId: string): Promise<ActionResult<{ id: string }>> {
  try {
    const data = await dismissDuplicate(itemId);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof NotFoundError) refresh();
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Marking a pair not a duplicate failed", error);
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}

async function run<T>(what: string, work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ConflictError) refresh();
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error(`${what} failed`, error);
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}
