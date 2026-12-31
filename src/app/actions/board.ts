"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { LeadStatus } from "@/lib/status-values";
import { resetMyBoardPins, saveMyBoardPins } from "@/server/board-pins";
import { isExpectedError } from "@/server/errors";

/**
 * The board's Columns control (unit 1.2c, docs/done/board-layout.md rule 5).
 * Thin wrappers: the server functions run `requireUser()` themselves and only
 * change the caller's own pins. `refresh()` re-renders the open board with
 * the saved pins, so a later back/forward visit doesn't show the old ones.
 */

export async function saveBoardPinsAction(pins: unknown): Promise<ActionResult<LeadStatus[]>> {
  try {
    const data = await saveMyBoardPins(pins);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving board columns failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "Your columns weren't saved. Check your connection and try again." };
  }
}

export async function resetBoardPinsAction(): Promise<ActionResult<LeadStatus[]>> {
  try {
    const data = await resetMyBoardPins();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Resetting board columns failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "Your columns weren't reset. Check your connection and try again." };
  }
}
