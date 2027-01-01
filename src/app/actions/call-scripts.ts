"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { CallScriptView } from "@/lib/call-scripts";
import type { ActionResult } from "@/lib/lead-types";
import {
  createCallScript,
  deleteCallScript,
  moveCallScript,
  saveScriptTicks,
  updateCallScript,
  type SaveTicksInput,
  type SavedTicks,
} from "@/server/call-scripts";
import { isExpectedError } from "@/server/errors";

/**
 * Call scripts (unit 3.11). Thin wrappers: src/server/call-scripts.ts checks
 * the person (`requireAdmin()` for the scripts themselves; `requireUser()`
 * and `canEditLead` for a call's ticks).
 */

async function run<T>(what: string, work: () => Promise<T>, { refreshPage = true } = {}): Promise<ActionResult<T>> {
  try {
    const data = await work();
    if (refreshPage) refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error(`${what} failed`, error instanceof Error ? error.name : "error");
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}

export async function createCallScriptAction(input: unknown): Promise<ActionResult<CallScriptView>> {
  return run("Creating a call script", () => createCallScript(input), { refreshPage: false });
}

export async function updateCallScriptAction(scriptId: string, input: unknown): Promise<ActionResult<CallScriptView>> {
  return run("Saving a call script", () => updateCallScript(scriptId, input), { refreshPage: false });
}

export async function deleteCallScriptAction(scriptId: string): Promise<ActionResult<{ id: string }>> {
  return run("Deleting a call script", () => deleteCallScript(scriptId), { refreshPage: false });
}

export async function moveCallScriptAction(scriptId: string, direction: "up" | "down"): Promise<ActionResult<CallScriptView[]>> {
  return run("Reordering call scripts", () => moveCallScript(scriptId, direction), { refreshPage: false });
}

/**
 * The ticks on a call's script, saved as they are made (the dock and the
 * record debounce them). No `refresh()`: nothing else on the page changes,
 * and a re-render on every tick would fight the rep's clicks.
 */
export async function saveScriptTicksAction(input: SaveTicksInput): Promise<ActionResult<SavedTicks>> {
  return run("Saving call script ticks", () => saveScriptTicks(input), { refreshPage: false });
}
