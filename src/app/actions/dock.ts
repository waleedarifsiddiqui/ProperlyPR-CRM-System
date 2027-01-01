"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { DockCallResult, DockEmailResult } from "@/lib/dock";
import type { ComposeInfo } from "@/lib/email";
import type { ActionResult } from "@/lib/lead-types";
import { pickInboundLead, type InboundPick } from "@/server/caller-lookup";
import { getDockComposeInfo, sendDockEmail, startDockCall } from "@/server/dock";
import { isExpectedError } from "@/server/errors";
import { GmailNotConnectedError, GmailReconnectError } from "@/server/gmail-connect";
import { GoogleApiError } from "@/server/google-api";

/**
 * Server Actions for the always-on dock (unit 2.14). Thin wrappers: the
 * server functions (src/server/dock.ts) run `requireUser()`, look the typed
 * number or address up across every lead and refuse do-not-call, paused,
 * Trash, do-not-email and unsubscribed ones, and other reps' leads, before
 * JustCall or Google is involved; calling these directly can't get round that.
 */

/**
 * The dock's Call. No `refresh()` here, as for the record's Call: a phone
 * only lets the page open the JustCall app shortly after the tap; the dock
 * refreshes the page itself afterwards.
 */
export async function startDockCallAction(input: { number: string; leadId?: string | null }): Promise<ActionResult<DockCallResult>> {
  try {
    return { ok: true, data: await startDockCall(input) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Dock call failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The call didn't start. Check your connection and try again." };
  }
}

/**
 * Unit 3.9: the caller card's "This call is about this lead" when several
 * leads have the caller's number. `pickInboundLead` (src/server/caller-lookup.ts)
 * runs `requireUser()` and accepts only a lead with the number that the
 * person may open, and attaches the call at once if JustCall already put it
 * on Review. No `refresh()`: the attach publishes its own live updates.
 */
export async function pickInboundLeadAction(input: {
  phone: string;
  leadId: string;
  /** The dialer's call id and the card's lookup time: which stored call to attach if JustCall already reported it. */
  callSid?: string;
  since?: string;
}): Promise<ActionResult<InboundPick>> {
  try {
    return { ok: true, data: await pickInboundLead(input?.phone, input?.leadId, { callSid: input?.callSid, since: input?.since }) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Picking the lead for an incoming call failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}

/** What the compose panel shows for a new email from the dock. Reads only. */
export async function dockComposeInfoAction(): Promise<ActionResult<ComposeInfo>> {
  try {
    return { ok: true, data: await getDockComposeInfo() };
  } catch (error) {
    unstable_rethrow(error);
    console.error("Opening a new email failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The email couldn't be started. Check your connection and try again." };
  }
}

/** The dock's Send: one email to a typed address, from the shared mailbox (hunza.k@properlypr.com). */
export async function sendDockEmailAction(input: {
  to: string;
  leadId?: string | null;
  subject: string;
  body: string;
}): Promise<DockEmailResult> {
  try {
    const data = await sendDockEmail(input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof GmailNotConnectedError) return { ok: false, error: error.message, refusal: "connect" };
    if (error instanceof GmailReconnectError) return { ok: false, error: error.message, refusal: "reconnect" };
    if (isExpectedError(error) || error instanceof GoogleApiError) return { ok: false, error: error.message, refusal: "error" };
    // Only the error's name: a database error's message carries the query's parameters.
    console.error("Sending an email from the dock failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The email wasn't sent. Check your connection and try again.", refusal: "error" };
  }
}
