"use server";

import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { TourSettings } from "@/lib/tours";
import { isExpectedError } from "@/server/errors";
import { markTourSeen, restartTours, setToursEnabled } from "@/server/tours";

/**
 * First-run tours (unit 3.35). Thin wrappers: the server functions run
 * `requireUser()` themselves and only change the caller's own row. None of
 * them refreshes the page: a tour closing, or the Tours switch, changes
 * nothing the page shows.
 */

/** Skip, Esc, Done, the Help link or leaving the screen: this screen's tour is seen. */
export async function markTourSeenAction(screen: string): Promise<ActionResult<TourSettings>> {
  try {
    const data = await markTourSeen(screen);
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Marking a tour seen failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The CRM couldn't save that you've seen this tour. It may show again next time." };
  }
}

/** The Tours switch on Settings, and "Turn off tours" on a step (with the screen it was pressed on). */
export async function setToursEnabledAction(enabled: boolean, screen?: string): Promise<ActionResult<TourSettings>> {
  try {
    const data = await setToursEnabled(enabled, screen);
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Changing the tours switch failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: enabled ? "Tours weren't turned on. Try again." : "Tours weren't turned off. Try again." };
  }
}

/** "Restart tours" on Settings. */
export async function restartToursAction(): Promise<ActionResult<TourSettings>> {
  try {
    const data = await restartTours();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Restarting tours failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "Tours weren't restarted. Try again." };
  }
}
