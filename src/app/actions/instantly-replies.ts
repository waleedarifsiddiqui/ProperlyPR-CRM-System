"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { InstantlyReplyInfo, InstantlyReplySentView } from "@/lib/instantly-replies";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError, RateLimitedError } from "@/server/errors";
import { InstantlyApiError } from "@/server/instantly-api";
import { getInstantlyReplyInfo, refreshLeadConversation, sendInstantlyReply } from "@/server/instantly-replies";

/**
 * Server Actions for replies from Instantly campaigns (unit 2.9). Thin
 * wrappers: the server functions run `requireUser()`, the lead's and the
 * campaign's rules and, for sending, the email guard under the lead's lock
 * (do-not-call, paused, Trash, do-not-email, Email allowed = No and
 * unsubscribed addresses are refused before Instantly is asked anything), so
 * calling these directly can't get round them.
 */

/** What the reply composer shows when it opens. Reads only. */
export async function instantlyReplyInfoAction(messageId: string): Promise<ActionResult<InstantlyReplyInfo>> {
  try {
    return { ok: true, data: await getInstantlyReplyInfo(messageId) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Opening an Instantly reply failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The reply couldn't be started. Check your connection and try again." };
  }
}

/** Sends one reply in a campaign conversation through Instantly. `sendKey` is the reply box's key for this draft. */
export async function sendInstantlyReplyAction(
  messageId: string,
  draft: { subject: string; body: string },
  sendKey: string,
): Promise<ActionResult<InstantlyReplySentView>> {
  try {
    const data = await sendInstantlyReply(messageId, draft, sendKey);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof InstantlyApiError) return { ok: false, error: error.message };
    // Only the error's name: a database error's message carries the query's parameters.
    console.error("Sending an Instantly reply failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The CRM couldn't record the reply. Check the conversation in Instantly's Unibox before sending it again." };
  }
}

/** What "Check Instantly" answers: a refusal by the cooldown (unit 2.13) also says why and how long to wait. */
export type RefreshConversationResult =
  | ActionResult<{ messages: number; added: number }>
  | { ok: false; error: string; reason: string; retryAfterSeconds: number };

/**
 * "Check Instantly": reads the lead's campaign conversations from Instantly
 * now. The server's cooldown (unit 2.13, `refreshLeadConversation`) refuses
 * a check too soon after the last one, with the wait in seconds.
 */
export async function refreshConversationAction(leadId: string): Promise<RefreshConversationResult> {
  try {
    return { ok: true, data: await refreshLeadConversation(leadId) };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof RateLimitedError) {
      return { ok: false, error: error.message, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds };
    }
    if (isExpectedError(error)) return { ok: false, error: error.message };
    if (error instanceof InstantlyApiError) return { ok: false, error: `Instantly couldn't be read: ${error.message}` };
    console.error("Reading a conversation from Instantly failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "Instantly couldn't be read. Try again in a minute." };
  }
}
