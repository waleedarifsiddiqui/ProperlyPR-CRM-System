"use server";

import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { WorkflowRuleView, WorkflowRunView } from "@/lib/workflow-rules";
import { isExpectedError } from "@/server/errors";
import {
  createWorkflowRule,
  deleteWorkflowRule,
  listWorkflowRuleRuns,
  moveWorkflowRule,
  setWorkflowRuleEnabled,
  updateWorkflowRule,
} from "@/server/workflow-rules";

/**
 * Unit 6.1, workflow rules (done rules docs/done/platform.md 1-3). Thin
 * wrappers: every function behind them calls `requireAdmin()` first, so a
 * rep calling one directly is refused. Each returns the whole list again, so
 * the card shows what is saved.
 */

async function run<T>(what: string, work: () => Promise<T>, fallback: string): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await work() };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error(`${what} failed`, error instanceof Error ? error.message : error);
    return { ok: false, error: fallback };
  }
}

const NOT_SAVED = "The rule wasn't saved. Check your connection and try again.";

export async function createWorkflowRuleAction(input: unknown): Promise<ActionResult<WorkflowRuleView[]>> {
  return run("Creating a workflow rule", () => createWorkflowRule(input), NOT_SAVED);
}

export async function updateWorkflowRuleAction(ruleId: string, input: unknown): Promise<ActionResult<WorkflowRuleView[]>> {
  return run("Saving a workflow rule", () => updateWorkflowRule(ruleId, input), NOT_SAVED);
}

export async function setWorkflowRuleEnabledAction(ruleId: string, enabled: boolean): Promise<ActionResult<WorkflowRuleView[]>> {
  return run("Pausing a workflow rule", () => setWorkflowRuleEnabled(ruleId, enabled), NOT_SAVED);
}

export async function deleteWorkflowRuleAction(ruleId: string): Promise<ActionResult<WorkflowRuleView[]>> {
  return run("Deleting a workflow rule", () => deleteWorkflowRule(ruleId), "The rule wasn't deleted. Check your connection and try again.");
}

export async function moveWorkflowRuleAction(ruleId: string, direction: "up" | "down"): Promise<ActionResult<WorkflowRuleView[]>> {
  return run("Moving a workflow rule", () => moveWorkflowRule(ruleId, direction), "The rule wasn't moved. Check your connection and try again.");
}

export async function listWorkflowRuleRunsAction(ruleId: string): Promise<ActionResult<WorkflowRunView[]>> {
  return run("Listing a workflow rule's runs", () => listWorkflowRuleRuns(ruleId), "The runs couldn't be loaded. Check your connection and try again.");
}
