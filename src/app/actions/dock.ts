"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { DockCallResult, DockEmailResult } from "@/lib/dock";
import type { ComposeInfo } from "@/lib/email";
import type { ActionResult } from "@/lib/lead-types";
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
