import { groupOpenTasks, type TaskGroups, type TodayTask } from "./task-summary";
import type { TodayWork, TodayWorkRow } from "./today-work";

/**
 * Phase 8, section 1 (done rules rep-workflow-fixes.md 1, "A rep must see
 * every overdue obligation"): Today's two overdue counts, from one rule that
 * the page's header, its drill-down rows, the sidebar's Today badge and the
 * unit tests all use. Pure and safe in the browser.
 *
 * - **Overdue follow-ups**: Today's sales rows past their time (missed agreed
 *   callbacks and meetings, late emails and invites, late follow-up calls),
 *   exactly `arrangeTodayWork`'s `overdue`, which is also the Overview's
 *   "overdue steps" (`overdueByOwner`, src/server/today-work.ts). Each lead's
 *   current obligation is one row (src/server/obligation.ts).
 * - **Overdue tasks**: the open tasks in the same scope that are past their
 *   due time and are not already one of those rows. A task is identified by
 *   its id: a follow-up step that is both a task and a Today row counts once,
 *   as a follow-up; a separate task on the same lead (a manual task a person
 *   added) is an independent obligation and counts on its own.
 *
 * "Nothing overdue" only when both are zero. Callbacks and meetings are
 * counted apart (`TodayWork.agreed`), not in these.
 */

export interface TodayTaskQueue {
  /** Open tasks past their due time that aren't a Today row, longest overdue first (the "Overdue tasks" rows). */
  overdue: TodayTask[];
  /** The other open tasks that aren't a Today row (due later today, later, paused), grouped as before. */
  rest: TaskGroups<TodayTask>;
}

/** The task ids Today's sales rows already show (in any section), so no task is rendered or counted twice. */
export function rowTaskIds(rows: readonly Pick<TodayWorkRow, "taskId">[]): Set<string> {
  return new Set(rows.flatMap((r) => (r.taskId ? [r.taskId] : [])));
}

/**
 * Splits the open tasks into the overdue ones and the rest, as of `now`,
 * leaving out the ones Today's sales rows already show (`shownAbove`) and
 * any task listed twice (one rendering per task id).
 */
export function todayTaskQueue(tasks: readonly TodayTask[], shownAbove: ReadonlySet<string>, now: Date): TodayTaskQueue {
  const byId = new Map<string, TodayTask>();
  for (const item of tasks) if (!shownAbove.has(item.task.id) && !byId.has(item.task.id)) byId.set(item.task.id, item);
  const groups = groupOpenTasks([...byId.values()], now);
  return { overdue: groups.overdue, rest: { ...groups, overdue: [] } };
}

export interface TodayOverdueCounts {
  followUps: number;
  tasks: number;
}

/** The header's two counts (and the sidebar badge's total, their sum). */
export function todayOverdueCounts(work: Pick<TodayWork, "overdue">, queue: Pick<TodayTaskQueue, "overdue">): TodayOverdueCounts {
  return { followUps: work.overdue, tasks: queue.overdue.length };
}

/** The header's drill-down (`?overdue=`): only the overdue follow-ups, or only the overdue tasks. */
export type TodayOverdueView = "follow-ups" | "tasks";

export function isTodayOverdueView(value: unknown): value is TodayOverdueView {
  return value === "follow-ups" || value === "tasks";
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "0 overdue follow-ups", "1 overdue follow-up". */
export const followUpCountText = (n: number) => plural(n, "overdue follow-up", "overdue follow-ups");
/** "1 overdue task", "2 overdue tasks". */
export const taskCountText = (n: number) => plural(n, "overdue task", "overdue tasks");

/** The header's words: "Nothing overdue" only when both are zero, else both counts, labelled. */
export function overdueSummaryText({ followUps, tasks }: TodayOverdueCounts): string {
  if (followUps === 0 && tasks === 0) return "Nothing overdue";
  return `${followUpCountText(followUps)} · ${taskCountText(tasks)}`;
}
