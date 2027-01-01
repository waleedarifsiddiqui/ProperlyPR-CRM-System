"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ComposeInfo, SendEmailResult, SharedMailboxView } from "@/lib/email";
import type { ActionResult } from "@/lib/lead-types";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { isExpectedError } from "@/server/errors";
import { disconnectSharedMailbox, getSharedMailbox, GmailNotConnectedError, GmailReconnectError } from "@/server/gmail-connect";
import { GoogleApiError } from "@/server/google-api";

/**
 * Server Actions for email from the CRM (units 2.10 and 2.15). Thin wrappers:
 * the server functions run `requireUser()`, the visibility check and, for
 * sending, the email guard under the lead's lock (do-not-call, paused, Trash,
 * do-not-email, Email allowed = No and unsubscribed addresses are refused
 * before Gmail is asked anything; docs/done/email.md rule 3), so calling
 * these directly can't get round them. Refusals come back with their
 * message; "connect" and "reconnect" tell the compose panel that the shared
 * mailbox (hunza.k@properlypr.com) is not connected.
 */

/**
 * What the compose panel shows when it opens. Reads only. `replyTo` (unit 5.4): the received email it
 * answers. `stepTaskId` (unit 3.7a-2): the follow-up step it was opened from, whose template fills it.
 */
export async function emailComposeInfoAction(
  leadId: string,
  replyTo?: string | null,
  stepTaskId?: string | null,
  /** Unit 3.10: the contact picked in To (default: the primary). */
  contactId?: string | null,
): Promise<ActionResult<ComposeInfo>> {
  try {
    return { ok: true, data: await getEmailComposeInfo(leadId, replyTo ?? null, stepTaskId ?? null, contactId ?? null) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Opening the email compose panel failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The email couldn't be started. Check your connection and try again." };
  }
}

/**
 * Sends one email to the lead from the shared mailbox; with `replyTo` (unit 5.4), as a reply in that
 * email's thread; with `step` (unit 3.7a-2), from that follow-up step, which it marks done when `complete`.
 */
export async function sendLeadEmailAction(
  leadId: string,
  /** Unit 3.10: `contactId`, the contact picked in To (default: the primary). */
  draft: { subject: string; body: string; contactId?: string | null },
  replyTo?: string | null,
  step?: { taskId: string; complete: boolean } | null,
): Promise<SendEmailResult> {
  try {
    const data = await sendLeadEmail(leadId, draft, {
      ...(replyTo ? { replyTo } : {}),
      ...(step ? { step: { taskId: step.taskId, complete: step.complete === true } } : {}),
    });
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof GmailNotConnectedError) return { ok: false, error: error.message, refusal: "connect" };
    if (error instanceof GmailReconnectError) return { ok: false, error: error.message, refusal: "reconnect" };
    if (isExpectedError(error) || error instanceof GoogleApiError) return { ok: false, error: error.message, refusal: "error" };
    // Only the error's name: a database error's message carries the query's parameters (encrypted tokens included).
    console.error("Sending an email failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The email wasn't sent. Check your connection and try again.", refusal: "error" };
  }
}

/** The shared mailbox's state (Settings; everyone may read it). */
export async function sharedMailboxAction(): Promise<ActionResult<SharedMailboxView>> {
  try {
    return { ok: true, data: await getSharedMailbox() };
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, error: "The CRM's mailbox couldn't be read. Try again." };
  }
}

/** Disconnect (hunza.k only): the CRM forgets the shared permission and revokes it at Google. */
export async function disconnectSharedMailboxAction(): Promise<ActionResult<{ revoked: boolean }>> {
  try {
    const { revoked } = await disconnectSharedMailbox();
    refresh();
    return { ok: true, data: { revoked } };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Disconnecting the shared mailbox failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The mailbox wasn't disconnected. Check your connection and try again." };
  }
}
