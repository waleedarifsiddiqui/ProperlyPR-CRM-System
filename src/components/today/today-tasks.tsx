"use client";

import Link from "next/link";
import { startTransition, useMemo, useOptimistic, useState, useSyncExternalStore } from "react";
import {
  groupByOwner,
  groupOpenTasks,
  overdueFor,
  TODAY_LATER_DAYS,
  TODAY_TASK_LIMIT,
  type TaskGroups,
  type TodayTask,
  type TodayTasks,
} from "@/lib/task-summary";
import { completesBySending, formatEastern, isCallStep, isTaskOverdue, taskOutreachBlock } from "@/lib/tasks";
import { FollowUpChip, OverdueChip, TASK_SECONDARY_BUTTON, TaskOutreach, useTaskActions } from "@/components/leads/lead-tasks";
import { CallStepChoices } from "@/components/leads/call-step-choices";
import { PausedStepChip } from "@/components/leads/follow-up-paused";
import { RescheduleTask } from "@/components/leads/reschedule-task";
import { EasternDueTime, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * Today's Tasks (unit 3.1b; done rule tasks.md 2, "A rep's open tasks show on
 * Today, overdue ones first and marked as such"): the viewer's open tasks,
 * overdue first (red, "Overdue · 2 h"), then due today (US Eastern day), then
 * the next seven days, with the rest behind "Show all (n)". Admins can switch
 * to everyone's open tasks, grouped by owner (`?tasks=everyone`).
 *
 * Each row: the organization (opens the slide-over), the task, its due time in
 * US Eastern and the lead's time (`EasternDueTime`, eastern-times.md 1 and lead-time 5), and the
 * record's own Complete, Call and Email (lead-tasks.tsx). Unit 3.26: a follow-up call step offers
 * "No answer" and "They answered → log outcome" instead of Complete (`CallStepChoices`). Tasks on a
 * do-not-call, paused or trashed lead say why there is no Call or Email
 * (rule 4). Completing takes the row away at once; the page's server data and
 * the bell follow over the live stream.
 *
 * Grouping needs "now". The server's render and the hydrating render use the
 * server's clock (`data.now`), so the HTML matches; the browser's clock takes
 * over right after and ticks every 15 seconds, so a task turns overdue, and
 * the Eastern day turns, without a refresh.
 *
 * Today streams in its own Suspense boundary and can hydrate after the shell
 * (hydration.spec.ts). Until it has, its buttons have no click handlers and a
 * tap would be lost without a word, so the section's own controls (Mine /
 * Everyone's tasks, the organization, Call, Email, Complete, Show all) are
 * unavailable until then, as the shell's Search is.
 */
export function TodayTasksSection({
  data,
  viewerId,
  shownAbove = null,
}: {
  data: TodayTasks;
  viewerId: string;
  /**
   * Run 4, R09: the tasks Today's sections above already list (emails to
   * send, follow-up calls, agreed times). Given, this section lists only the
   * rest (later tasks and the ones that are neither a call nor an email),
   * under "Later and other tasks", without its own Mine / Everyone switch
   * (the page's header has it).
   */
  shownAbove?: ReadonlySet<string> | null;
}) {
  const hydrated = useHydrated();
  const clock = useNow();
  const now = useMemo(() => new Date(clock ?? data.now), [clock, data.now]);
  const [showAll, setShowAll] = useState(false);
  const everyone = data.scope === "everyone";
  const actions = useTaskActions();
  const rest = useMemo(
    () => (shownAbove ? data.tasks.filter((t) => !shownAbove.has(t.task.id)) : data.tasks),
    [data.tasks, shownAbove],
  );
  // A completed task leaves the list at once; the action's refresh brings the
  // server's list in the same response, and a refusal puts the row back.
  const [visible, removeTask] = useOptimistic(rest, (list: TodayTask[], id: string) => list.filter((t) => t.task.id !== id));
  const all = useMemo(() => groupOpenTasks(visible, now), [visible, now]);
  const owners = useMemo(() => (everyone ? groupByOwner(visible, viewerId) : []), [everyone, visible, viewerId]);

  const complete = (item: TodayTask) =>
    startTransition(async () => {
      removeTask(item.task.id);
      await actions.complete(item.task);
    });

  const summary = [
    all.overdue.length ? `${all.overdue.length} overdue` : null,
    all.today.length ? `${all.today.length} due today` : null,
    all.later.length + all.beyond.length ? `${all.later.length + all.beyond.length} later` : null,
    all.paused.length ? `${all.paused.length} paused after a reply` : null,
  ].filter(Boolean);

  return (
    <section aria-labelledby="today-tasks-title" className="mt-6 rounded-panel bg-sheet p-4 sm:p-5" data-today-tasks={data.scope} data-tour="today-tasks">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id="today-tasks-title" className="text-lg font-bold wrap-break-word" data-today-tasks-owner={data.owner?.id}>
            {/* Unit 3.2b: filtered to one person (the admin digest opens this). */}
            {shownAbove
              ? `Later and other tasks${data.owner ? `: ${data.owner.name}` : everyone ? ": everyone" : ""} (${visible.length})`
              : data.owner
                ? `${data.owner.name}'s tasks`
                : everyone
                  ? "Everyone's tasks"
                  : "Your tasks"}
          </h2>
          <p className="text-sm text-copy" data-today-tasks-summary>
            {visible.length === 0
              ? "Nothing open."
              : `${summary.join(", ")}. Due times in US Eastern time (ET), with the lead's time under each.`}
          </p>
        </div>
        {data.canSeeEveryone && !shownAbove ? <ScopeSwitch everyone={everyone} filtered={Boolean(data.owner)} hydrated={hydrated} /> : null}
      </div>

      {visible.length === 0 ? (
        <p className="mt-3 text-[0.9375rem]" data-no-open-tasks>
          <span className="font-semibold">No open tasks.</span>{" "}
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
            <TaskGroupLists
              groups={groupOpenTasks(owner.items, now)}
              now={now}
              showAll={showAll}
              hydrated={hydrated}
              onComplete={complete}
            />
          </section>
        ))
      ) : (
        <TaskGroupLists groups={all} now={now} showAll={showAll} hydrated={hydrated} onComplete={complete} />
      )}

      {all.beyond.length && !showAll ? (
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
          Showing the first {TODAY_TASK_LIMIT} open tasks, soonest first. Complete some to see the rest.
        </p>
      ) : null}
    </section>
  );
}

/**
 * "Mine" and "Everyone's tasks" for admins: links, so the choice is in the URL (`?tasks=everyone`).
 * Unit 3.2b: filtered to one person (`filtered`), neither is the current one; "Everyone's tasks" clears the filter.
 */
function ScopeSwitch({ everyone, filtered, hydrated }: { everyone: boolean; filtered: boolean; hydrated: boolean }) {
  const mine = !everyone;
  const all = everyone && !filtered;
  const base = `inline-flex min-h-10 items-center rounded-chip px-3 text-sm font-semibold ${hydrated ? "" : "opacity-60"}`;
  // Unavailable (aria-disabled, no tab stop) until hydrated; see TodayTasksSection.
  const waiting = hydrated ? {} : { "aria-disabled": true, tabIndex: -1 };
  return (
    <nav aria-label="Whose tasks" className="flex shrink-0 gap-1 rounded-chip border border-ruling p-0.5">
      <Link
        href="/today"
        scroll={false}
        aria-current={mine ? "page" : undefined}
        {...waiting}
        className={`${base} ${mine ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
      >
        Mine
      </Link>
      <Link
        href="/today?tasks=everyone"
        scroll={false}
        aria-current={all ? "page" : undefined}
        {...waiting}
        className={`${base} ${all ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
      >
        Everyone&apos;s tasks
      </Link>
    </nav>
  );
}

const GROUP_LABELS: Record<keyof TaskGroups<TodayTask>, string> = {
  // Unit 5.5a (cadences.md 2): follow-up steps paused because the lead replied; not due until resumed.
  paused: "Paused after a reply",
  overdue: "Overdue",
  today: "Due today",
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
  const keys = (["overdue", "today", "later", "beyond", "paused"] as const).filter((k) => groups[k].length && (k !== "beyond" || showAll));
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
          <h4 className={`text-sm font-bold ${key === "overdue" ? "text-stop" : "text-copy"}`}>
            {GROUP_LABELS[key]} ({groups[key].length})
          </h4>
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
}: {
  item: TodayTask;
  now: Date;
  hydrated: boolean;
  onComplete: (item: TodayTask) => void;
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
              {/* Gone from the list at once (useOptimistic above); back if the server refuses. */}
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
