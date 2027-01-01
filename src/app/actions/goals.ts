"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { GoalsSettingsView } from "@/lib/goals";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { endRamp, setCelebrations, setGoal, setLeaderboardMetric, setRamp } from "@/server/goals";

/**
 * Unit 4.5a: Settings → "Goals and quotas" (admins). Thin wrappers: the
 * server functions run `requireAdmin()` themselves, so a rep calling these
 * directly is refused. Each save adds a `goals` row (or changes the
 * leaderboard's default metric) and nothing else.
 */

export async function setGoalAction(input: {
  scope: string;
  userId: string | null;
  metric: string;
  target: string;
}): Promise<ActionResult<GoalsSettingsView>> {
  try {
    const data = await setGoal(input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving a goal failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The goal wasn't saved. Check your connection and try again." };
  }
}

export async function setLeaderboardMetricAction(metric: string): Promise<ActionResult<GoalsSettingsView>> {
  try {
    const data = await setLeaderboardMetric(metric);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the leaderboard metric failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The leaderboard's default wasn't saved. Check your connection and try again." };
  }
}

/**
 * Unit 4.5b: the same card's ramp goals and the celebrations switch (admins;
 * the server functions run `requireAdmin()`). A ramp writes `goal_ramps`
 * rows; the switch writes the `goal_settings` row; nothing else changes.
 */
async function run(work: () => Promise<GoalsSettingsView>, failure: string, label: string): Promise<ActionResult<GoalsSettingsView>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error(label, error instanceof Error ? error.name : "error");
    return { ok: false, error: failure };
  }
}

export async function setRampAction(input: {
  userId: string;
  startsOn: string;
  weeks: string;
  targets: Record<string, string>;
}): Promise<ActionResult<GoalsSettingsView>> {
  return run(() => setRamp(input), "The ramp wasn't saved. Check your connection and try again.", "Saving a ramp failed");
}

export async function endRampAction(userId: string): Promise<ActionResult<GoalsSettingsView>> {
  return run(() => endRamp({ userId }), "The ramp wasn't ended. Check your connection and try again.", "Ending a ramp failed");
}

export async function setCelebrationsAction(on: boolean): Promise<ActionResult<GoalsSettingsView>> {
  return run(() => setCelebrations(on), "The setting wasn't saved. Check your connection and try again.", "Saving celebrations failed");
}
