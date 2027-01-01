"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ContestsSettingsView } from "@/lib/contests";
import type { ActionResult } from "@/lib/lead-types";
import { cancelContest, createContest, updateContest } from "@/server/contests";
import { isExpectedError } from "@/server/errors";

/**
 * Unit 4.5b: Settings → "Contests" (admins). Thin wrappers: the server
 * functions run `requireAdmin()` themselves, so a rep calling these directly
 * is refused. Each writes `contests` and `contest_participants` rows only.
 */

interface ContestForm {
  name: string;
  metric: string;
  startsOn: string;
  endsOn: string;
  participantIds: string[];
}

async function run(work: () => Promise<ContestsSettingsView>, failure: string, label: string): Promise<ActionResult<ContestsSettingsView>> {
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

export async function createContestAction(input: ContestForm): Promise<ActionResult<ContestsSettingsView>> {
  return run(() => createContest(input), "The contest wasn't saved. Check your connection and try again.", "Creating a contest failed");
}

export async function updateContestAction(input: ContestForm & { id: string }): Promise<ActionResult<ContestsSettingsView>> {
  return run(() => updateContest(input), "The contest wasn't saved. Check your connection and try again.", "Editing a contest failed");
}

export async function cancelContestAction(id: string): Promise<ActionResult<ContestsSettingsView>> {
  return run(() => cancelContest({ id }), "The contest wasn't cancelled. Check your connection and try again.", "Cancelling a contest failed");
}
