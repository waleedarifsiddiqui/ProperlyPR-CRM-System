"use client";

import Link from "next/link";
import { useMemo, useState, useSyncExternalStore } from "react";
import {
  groupByOwner,
  overdueFor,
  TODAY_DUE_TASK_LIMIT,
  TODAY_LATER_DAYS,
  TODAY_TASK_LIMIT,
  type TaskGroups,
  type TodayTask,
  type TodayTasks,
} from "@/lib/task-summary";
import { completesBySending, formatEastern, isCallStep, isTaskOverdue, taskOutreachBlock } from "@/lib/tasks";
import { FollowUpChip, OverdueChip, TASK_SECONDARY_BUTTON, TaskOutreach } from "@/components/leads/lead-tasks";
import { CallStepChoices } from "@/components/leads/call-step-choices";
import { PausedStepChip } from "@/components/leads/follow-up-paused";
import { RescheduleTask } from "@/components/leads/reschedule-task";
import { EasternDueTime, useLeadZone } from "@/components/time/two-zone";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * Today's tasks (unit 3.1b; done rule tasks.md 2, "A rep's open tasks show on
 * Today, overdue ones first and marked as such"), in two places since Phase 8
 * (rep-workflow-fixes.md 1, "Show overdue manual tasks before future work"):
 *
 * - `OverdueTasksSection`: every open task in the page's scope that is past
 *   its due time and isn't already one of Today's sales rows (emails, calls,
 *   agreed times), high on the page, right after missed agreed times. Its
 *   count is the header's "n overdue tasks".
 * - `LaterTasksSection` ("Later and other tasks"): the rest of those tasks
 *   (due later today, the next seven days, then the rest behind "Show all",
 *   and steps paused after a reply), under the work list.
 *
 * TodayView owns the list (src/components/today/today-view.tsx): it takes out
 * the tasks its sales rows show (by task id, so no task is rendered twice),
 * removes a completed task at once (useOptimistic; the action's refresh
 * brings the server's list) and splits the rest with one clock, so the header's
 * count and these rows always change together.
 *
 * Each row: the organization (opens the slide-over), the task, its due time in
 * US Eastern and the lead's time (`EasternDueTime`, eastern-times.md 1 and
 * lead-time 5), and the record's own Complete, Call and Email (lead-tasks.tsx).
 * Unit 3.26: a follow-up call step offers "No answer" and "They answered → log
 * outcome" instead of Complete (`CallStepChoices`). Tasks on a do-not-call,
 * paused or trashed lead say why there is no Call or Email (rule 4).
 *
 * Today streams in its own Suspense boundary and can hydrate after the shell
 * (hydration.spec.ts). Until it has, its buttons have no click handlers and a
 * tap would be lost without a word, so the controls are unavailable until then.
 */

/** The overdue tasks, right after missed agreed times (Phase 8). */
export function OverdueTasksSection({
  items,
  now,
  everyone,
  hydrated,
  onComplete,
  dueTruncated = false,
}: {
  items: TodayTask[];
  now: Date;
  everyone: boolean;
  hydrated: boolean;
  onComplete: (item: TodayTask) => void;
  /** More tasks are due by the end of today than were loaded (`TODAY_DUE_TASK_LIMIT`). */
  dueTruncated?: boolean;
}) {
  const count = items.length;
  return (
    <section
      id="today-overdue-tasks"
      aria-labelledby="today-overdue-tasks-title"
      tabIndex={-1}
      className="rounded-panel bg-sheet p-4 outline-none sm:p-5"
      data-today-section="overdue_tasks"
    >
      <h2 id="today-overdue-tasks-title" data-today-heading tabIndex={-1} className={`text-lg font-bold outline-none ${count ? "text-stop" : ""}`}>
        Overdue tasks <span data-today-count={count}>({count})</span>
      </h2>
      {count === 0 ? (
        <p className="mt-2 text-sm text-copy">No overdue tasks.</p>
      ) : (
        <>
          <p className="mt-1 text-sm text-copy">
            {everyone ? "Tasks people added or were given, past their due time." : "Tasks you added or were given, past their due time."} Longest
            overdue first.
          </p>
          <ul aria-label="Overdue tasks" className="mt-2 divide-y divide-ruling">
            {items.map((item) => (
              <TodayTaskRow key={item.task.id} item={item} now={now} hydrated={hydrated} onComplete={onComplete} showOwner={everyone} />
            ))}
          </ul>
        </>
      )}
      {dueTruncated ? (
        <p className="mt-2 text-sm text-copy" data-today-tasks-truncated>
          More than {TODAY_DUE_TASK_LIMIT} tasks are due by today; the oldest {TODAY_DUE_TASK_LIMIT} are counted and listed here.
        </p>
      ) : null}
    </section>
  );
}

/** "Later and other tasks": the open tasks that are neither overdue nor one of Today's sales rows. */
export function LaterTasksSection({
  data,
  groups,
  viewerId,
  now,
  hydrated,
  onComplete,
}: {
  data: TodayTasks;
  /** The tasks Today's rows don't show, split at the page's "now"; `overdue` is empty (those are above). */
  groups: TaskGroups<TodayTask>;
  viewerId: string;
  now: Date;
  hydrated: boolean;
  onComplete: (item: TodayTask) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const everyone = data.scope === "everyone";
  const visible = useMemo(() => [...groups.today, ...groups.later, ...groups.beyond, ...groups.paused], [groups]);
  const owners = useMemo(() => (everyone ? groupByOwner(visible, viewerId) : []), [everyone, visible, viewerId]);

  const summary = [
    groups.today.length ? `${groups.today.length} due later today` : null,
    groups.later.length + groups.beyond.length ? `${groups.later.length + groups.beyond.length} later` : null,
    groups.paused.length ? `${groups.paused.length} paused after a reply` : null,
  ].filter(Boolean);

  return (
    <section aria-labelledby="today-tasks-title" className="mt-6 rounded-panel bg-sheet p-4 sm:p-5" data-today-tasks={data.scope} data-tour="today-tasks">
      <div className="min-w-0">
        <h2 id="today-tasks-title" className="text-lg font-bold wrap-break-word" data-today-tasks-owner={data.owner?.id}>
          {/* Unit 3.2b: filtered to one person (the admin digest opens this). */}
          {`Later and other tasks${data.owner ? `: ${data.owner.name}` : everyone ? ": everyone" : ""} (${visible.length})`}
        </h2>
        <p className="text-sm text-copy" data-today-tasks-summary>
          {visible.length === 0
            ? "Nothing else open. Overdue tasks are listed above."
            : `${summary.join(", ")}. Overdue tasks are listed above. Due times in US Eastern time (ET), with the lead's time under each.`}
        </p>
      </div>

      {visible.length === 0 ? (
        <p className="mt-3 text-[0.9375rem]" data-no-open-tasks>
          <span className="font-semibold">No other open tasks.</span>{" "}
          <span className="text-copy">
            Add one from a lead&apos;s Tasks section, or with &ldquo;Also add a task&rdquo; when you add a note.
          </span>
        </p>
      ) : everyone ? (
        owners.map((owner) => (
          <section
            key={owner.ownerId ?? "nobody"}
            aria-label={`Tasks for ${owner.you ? "you" : (owner.ownerName ?? "nobody (account removed)")}`}
            className="mt-4 border-t border-ruling pt-3"
            data-owner-group={owner.ownerId ?? "nobody"}
          >
            <h3 className="text-base font-bold">
              {owner.you ? `${owner.ownerName ?? "You"} (you)` : (owner.ownerName ?? "Nobody (account removed)")}
            </h3>
            <TaskGroupLists groups={splitLike(groups, new Set(owner.items.map((i) => i.task.id)))} now={now} showAll={showAll} hydrated={hydrated} onComplete={onComplete} />
          </section>
        ))
      ) : (
        <TaskGroupLists groups={groups} now={now} showAll={showAll} hydrated={hydrated} onComplete={onComplete} />
      )}

      {groups.beyond.length && !showAll ? (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          disabled={!hydrated}
          className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold underline-offset-2 hover:underline disabled:opacity-60"
          data-show-all-tasks
        >
          Show all ({visible.length})
        </button>
      ) : null}
      {data.truncated ? (
        <p className="mt-2 text-sm text-copy">
          Showing the first {TODAY_TASK_LIMIT} tasks due after today, soonest first. Complete some to see the rest.
        </p>
      ) : null}
    </section>
  );
}

/** The groups narrowed to some task ids (one owner's, in the Everyone view), keeping each group's order. */
function splitLike(groups: TaskGroups<TodayTask>, ids: ReadonlySet<string>): TaskGroups<TodayTask> {
  const keep = (list: TodayTask[]) => list.filter((i) => ids.has(i.task.id));
  return { overdue: [], today: keep(groups.today), later: keep(groups.later), beyond: keep(groups.beyond), paused: keep(groups.paused) };
}

const GROUP_LABELS: Record<Exclude<keyof TaskGroups<TodayTask>, "overdue">, string> = {
  // Unit 5.5a (cadences.md 2): follow-up steps paused because the lead replied; not due until resumed.
  paused: "Paused after a reply",
  today: "Due later today",
  later: `Next ${TODAY_LATER_DAYS} days`,
  beyond: "Later",
};

function TaskGroupLists({
  groups,
  now,
  showAll,
  hydrated,
  onComplete,
}: {
  groups: TaskGroups<TodayTask>;
  now: Date;
  showAll: boolean;
  hydrated: boolean;
  onComplete: (item: TodayTask) => void;
}) {
  const keys = (["today", "later", "beyond", "paused"] as const).filter((k) => groups[k].length && (k !== "beyond" || showAll));
  if (!keys.length) {
    return (
      <p className="mt-2 text-sm text-copy">
        Nothing due in the next {TODAY_LATER_DAYS} days. {groups.beyond.length} later.
      </p>
    );
  }
  return (
    <>
      {keys.map((key) => (
        <div key={key} className="mt-3" data-task-group={key}>
          <h3 className="text-sm font-bold text-copy">
            {GROUP_LABELS[key]} ({groups[key].length})
          </h3>
          <ul aria-label={`${GROUP_LABELS[key]} tasks`} className="mt-1 divide-y divide-ruling border-y border-ruling">
            {groups[key].map((item) => (
              <TodayTaskRow key={item.task.id} item={item} now={now} hydrated={hydrated} onComplete={onComplete} />
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}

function TodayTaskRow({
  item,
  now,
  hydrated,
  onComplete,
  showOwner = false,
}: {
  item: TodayTask;
  now: Date;
  hydrated: boolean;
  onComplete: (item: TodayTask) => void;
  /** The Everyone view: name whose task it is. */
  showOwner?: boolean;
}) {
  const { task, lead } = item;
  const { openLead } = useWorkspace();
  const zone = useLeadZone(lead);
  const overdue = isTaskOverdue(task, now);
  // Rule 4: do not call, paused or in Trash: no call or email from it. A lead
  // since given to another rep can't be called by this person either.
  const blocked =
    taskOutreachBlock({ outreachBlock: lead.outreachBlock, doNotCall: lead.doNotCall, inTrash: lead.inTrash }) ??
    (lead.canOpen ? null : "Now another rep's lead: no call or email from this task.");

  return (
    <li className="py-3" data-task-id={task.id} data-overdue={overdue ? "true" : undefined}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {lead.canOpen ? (
          <button
            type="button"
            onClick={() => openLead(lead.id)}
            disabled={!hydrated}
            className="min-w-0 text-left font-semibold wrap-break-word underline-offset-2 hover:underline disabled:opacity-60"
            data-task-lead
          >
            {lead.organizationName}
          </button>
        ) : (
          <span className="min-w-0 font-semibold wrap-break-word" data-task-lead>
            {lead.organizationName}
          </span>
        )}
        {lead.inTrash ? (
          <span className="rounded-chip border border-ruling px-2 py-0.5 text-xs font-semibold text-copy" data-task-in-trash>
            In Trash
          </span>
        ) : null}
      </div>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.9375rem]">
        <span data-task-title className="wrap-break-word">
          {task.title}
        </span>
        {/* Unit 3.7a-2 (done rule follow-up.md 5): a follow-up step, named for its track and step. */}
        {task.followUp ? <FollowUpChip /> : null}
        {overdue ? <OverdueChip>{` · ${overdueFor(task.dueAt, now)}`}</OverdueChip> : null}
        {/* Unit 5.5a (cadences.md 2): paused after the lead replied, with a link to the record; not due. */}
        {task.paused ? <PausedStepChip by={task.paused.by} /> : null}
      </p>
      {task.paused ? (
        <p className="mt-1 text-sm text-copy" data-task-paused-note>
          Was due {formatEastern(task.dueAt)}.{" "}
          {lead.canOpen ? (
            <Link href={`/organizations/${lead.organizationId}`} className="font-semibold text-carbon underline underline-offset-2">
              Open the record to resume or end the follow-up
            </Link>
          ) : null}
        </p>
      ) : (
        <EasternDueTime
          instant={task.dueAt}
          zone={zone}
          className="mt-1 text-[0.9375rem]"
          timeClassName={overdue ? "font-semibold text-stop" : ""}
        />
      )}
      {showOwner ? (
        <p className="mt-0.5 text-sm text-copy" data-task-owner>
          Owner: {task.ownerName ?? "Nobody"}
        </p>
      ) : null}
      {task.canManage ? (
        <div className="flex flex-wrap items-start gap-x-2">
          {/* Call and Email too: inert until hydrated, like the row's other controls. */}
          <div inert={!hydrated} className="contents">
            <TaskOutreach lead={lead} blocked={blocked} task={task} />
          </div>
          {/* R05 (Run 3): a step done only by sending (an email, the invite) has no Complete. Unit 3.26
              (sales-small-fixes.md 1): a call step asks whether they answered ("No answer" logs the outcome,
              "They answered" opens the outcome buttons under the row); other tasks keep Complete. */}
          {completesBySending(task) ? null : isCallStep(task) && lead.status && lead.canOpen ? (
            <CallStepChoices
              lead={{ ...lead, status: lead.status, canEdit: lead.canOpen }}
              answered="inline"
              disabled={!hydrated}
              className="mt-2"
            />
          ) : (
            <div className="mt-2">
              {/* Gone from the list at once (useOptimistic in TodayView); back if the server refuses. */}
              <button type="button" onClick={() => onComplete(item)} disabled={!hydrated} className={TASK_SECONDARY_BUTTON}>
                Complete
              </button>
            </div>
          )}
          {/* Unit 3.21 (reschedule-step.md 1): on a lead the person can still open (not in Trash, not another rep's). */}
          {lead.canOpen && !lead.inTrash && !task.paused ? (
            <RescheduleTask task={task} zone={zone} disabled={!hydrated} buttonClassName="mt-2" />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
