"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { InstantlyConnectionView } from "@/lib/instantly-types";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import { clearDoNotEmail } from "@/server/do-not-email";
import { isExpectedError } from "@/server/errors";
import { InstantlyApiError } from "@/server/instantly-api";
import { connectInstantlyWebhooks, removeInstantlyWebhook } from "@/server/instantly-settings";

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
