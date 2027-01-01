"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { LiveSheetView, SheetsConnectionView } from "@/lib/google-sheets";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { disconnectLiveSheet, disconnectMySheets, getLiveSheetCard, getMySheetsConnection } from "@/server/sheets-connect";

/**
 * Server Actions for the two Google Sheets cards on Settings (unit 6.5).
 * Thin wrappers: every server function runs `requireUser()` and its own
 * checks (the live Sheet's card: admins and the person who signs in as
 * social@properlypr.com). Neither disconnect revokes anything at Google.
 */

async function run<T>(work: () => Promise<T>, failed: string, { refreshPage = true } = {}): Promise<ActionResult<T>> {
  try {
    const data = await work();
    if (refreshPage) refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Sheets action failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: failed };
  }
}

export async function mySheetsConnectionAction(): Promise<ActionResult<SheetsConnectionView>> {
  return run(() => getMySheetsConnection(), "Your Google Sheets connection couldn't be read.", { refreshPage: false });
}

export async function disconnectMySheetsAction(): Promise<ActionResult<{ wasConnected: boolean }>> {
  return run(() => disconnectMySheets(), "Google Sheets wasn't disconnected. Try again in a moment.");
}

export async function liveSheetCardAction(): Promise<ActionResult<LiveSheetView>> {
  return run(() => getLiveSheetCard(), "The live Sheet's connection couldn't be read.", { refreshPage: false });
}

export async function disconnectLiveSheetAction(): Promise<ActionResult<{ wasConnected: boolean }>> {
  return run(() => disconnectLiveSheet(), "The live Sheet wasn't disconnected. Try again in a moment.");
}
