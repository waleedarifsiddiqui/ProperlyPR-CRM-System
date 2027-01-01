"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { CloseDecisionInput, DecisionCounts, DecisionOwner, DecisionResult, RecoverStepInput, ScheduleDecisionInput } from "@/lib/decision-list";
import type { ActionResult } from "@/lib/lead-types";
import { closeDecision, getDecisionSummary, recoverStep, scheduleDecision } from "@/server/decision-list";
import { isExpectedError } from "@/server/errors";

/**
 * Unit 8.2 (rep-workflow-fixes.md section 2): Server Actions for "Leads
 * needing a decision". Thin wrappers like src/app/actions/tasks.ts: the
 * server functions in src/server/decision-list.ts run `requireUser()` and
 * every check (visibility, edit rights, the lead's current obligation under
 * its lock, the request key) themselves. Expected refusals come back as
 * `{ ok: false, error }` with what the lead owes now and whose it is, so the
 * list keeps the rep's draft and says why.
 */

async function run<T>(work: () => Promise<T>, { refreshPage = true }: { refreshPage?: boolean } = {}): Promise<ActionResult<T>> {
  try {
    const data = await work();
    if (refreshPage) refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Decision action failed", error);
    return { ok: false, error: "That decision wasn't saved. Check your connection and try again; your draft is kept." };
  }
}

export async function scheduleDecisionAction(leadId: string, input: ScheduleDecisionInput): Promise<ActionResult<DecisionResult>> {
  return run(() => scheduleDecision(leadId, input));
}

export async function closeDecisionAction(leadId: string, input: CloseDecisionInput): Promise<ActionResult<DecisionResult>> {
  return run(() => closeDecision(leadId, input));
}

export async function recoverStepAction(leadId: string, input: RecoverStepInput): Promise<ActionResult<DecisionResult>> {
  return run(() => recoverStep(leadId, input));
}

/** Today's "My leads needing a decision" (read only: nothing is refreshed). */
export async function decisionSummaryAction(everyone: boolean): Promise<ActionResult<{ owner: DecisionOwner; counts: DecisionCounts }>> {
  return run(() => getDecisionSummary({ everyone }), { refreshPage: false });
}
