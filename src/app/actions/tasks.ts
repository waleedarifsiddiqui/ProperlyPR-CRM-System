"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { NotificationSummary } from "@/lib/task-summary";
import type { RescheduleInput } from "@/lib/reschedule";
import type { TaskInput, TaskView } from "@/lib/tasks";
import { isExpectedError } from "@/server/errors";
import { markTasksSeen } from "@/server/task-summary";
import { completeTask, createTask, deleteTask, rescheduleTask, reopenTask, updateTask, type RescheduleResult } from "@/server/tasks";

/**
 * Server Actions for tasks on a lead (unit 3.1a). Thin wrappers like
 * src/app/actions/leads.ts: the server functions in src/server/tasks.ts run
 * `requireUser()` and every check (the lead's visibility, owner or admin,
 * do not call) themselves. Expected refusals come back as `{ ok: false,
 * error }`; `refresh()` re-renders the current page in the same response.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Task action failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function createTaskAction(leadId: string, input: TaskInput): Promise<ActionResult<TaskView>> {
  return run(() => createTask(leadId, input));
}

export async function updateTaskAction(taskId: string, input: TaskInput): Promise<ActionResult<TaskView>> {
  return run(() => updateTask(taskId, input));
}

export async function completeTaskAction(taskId: string): Promise<ActionResult<TaskView>> {
  return run(() => completeTask(taskId));
}

export async function reopenTaskAction(taskId: string): Promise<ActionResult<TaskView>> {
  return run(() => reopenTask(taskId));
}

/**
 * Unit 3.21: Reschedule an open task or follow-up step to a day and time in
 * US Eastern (`rescheduleTask` checks the person, the lead and the time).
 */
export async function rescheduleTaskAction(taskId: string, input: RescheduleInput): Promise<ActionResult<RescheduleResult>> {
  return run(() => rescheduleTask(taskId, input));
}

export async function deleteTaskAction(taskId: string): Promise<ActionResult<{ id: string; leadId: string }>> {
  return run(() => deleteTask(taskId));
}

/**
 * Unit 3.1b: the bell's panel opened and showed these new tasks; they are no
 * longer new. Returns the bell's new summary. No page refresh: nothing on the
 * page changes, and the person's other screens are told over the stream.
 */
export async function markTasksSeenAction(taskIds: string[]): Promise<ActionResult<NotificationSummary>> {
  try {
    return { ok: true, data: await markTasksSeen(taskIds) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Marking notifications seen failed", error);
    return { ok: false, error: "Couldn't mark the notifications as seen. Check your connection." };
  }
}
