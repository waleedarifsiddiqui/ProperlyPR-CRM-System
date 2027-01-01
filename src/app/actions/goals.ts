"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { GoalsSettingsView } from "@/lib/goals";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { setGoal, setLeaderboardMetric } from "@/server/goals";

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
