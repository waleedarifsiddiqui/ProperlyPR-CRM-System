"use client";

import { startTransition, useEffect, useId, useRef, useState } from "react";
import {
  completeTaskAction,
  createTaskAction,
  deleteTaskAction,
  reopenTaskAction,
  updateTaskAction,
} from "@/app/actions/tasks";
import type { LeadSummary, TimelineEntry } from "@/lib/lead-types";
import type { LeadZone } from "@/lib/lead-zone";
import { stepNoteText } from "@/lib/step-note";
import { BLOCKED_NOTE_ENDING, blockedStepNote, noteNamesSendControl } from "@/lib/email-blockers";
import {
  cancelledTaskLine,
  DO_NOT_CALL_TASK_MESSAGE,
  formatEastern,
  isCallStep,
  isOutreachTaskType,
  isTaskOverdue,
  newTaskValues,
  parseEasternInput,
  parseTaskInput,
  QUICK_DUE_LABELS,
  quickDueValue,
  TASK_NOTE_MAX,
  TASK_TITLE_MAX,
  TASK_TYPE_LABELS,
  TASK_TYPES,
  completesBySending,
  isInviteTask,
  taskCanDelete,
  taskFormValues,
  taskInputFromValues,
  taskOutreachBlock,
  type QuickDue,
  type TaskField,
  type TaskFormValues,
  type TaskOwnerChoice,
  type TaskView,
} from "@/lib/tasks";
import { EmailButton } from "@/components/email/email-button";
import { EmailBlockNotice } from "@/components/email/email-block-notice";
import { useTaskEmailBlock } from "./task-email-block";
import { EasternDueTime, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import { useToast } from "@/components/workspace/toasts";
import { CallStepChoices } from "./call-step-choices";
import { CallButton } from "./click-to-call";
import { FollowUpChip } from "./follow-up-chip";
import { PausedStepChip } from "./follow-up-paused";
import { RescheduleTask } from "./reschedule-task";

export { FollowUpChip };

/**
 * Tasks on the lead record and the slide-over (unit 3.1a; done rules
 * `docs/done/tasks.md`): open tasks soonest first, overdue ones marked red,
 * then done and cancelled ones under "Show completed (n)". Due times show in
 * US Eastern first, then the lead's own (`EasternDueTime`; unit 3.15,
 * eastern-times.md 1, and lead-time 5).
 *
 * Complete, Edit, Delete (and Reopen) are for the task's owner and admins
 * (rule 1; the server checks again). Unit 3.21: so is Reschedule
 * (reschedule-task.tsx), and a follow-up step's Delete is for admins only. Call and Email on an open task use the
 * record's own buttons (click-to-call, the compose panel), which the server
 * guards; on a do-not-call, paused or trashed lead they are left out and the
 * task says why (rule 4).
 */

/** The outlined buttons of unit 2.13 (the same classes as lead-record-parts.tsx). */
export const TASK_SECONDARY_BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const TASK_DANGER_BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";
const PRIMARY_BUTTON = "min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60";
const CANCEL_BUTTON =
  "min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60";

/** What the task screens need of the lead. */
export type TaskLead = Pick<
  LeadSummary,
  | "id"
  | "organizationName"
  | "personName"
  | "phone"
  | "workingEmail"
  | "emailAllowed"
  | "doNotEmail"
  | "doNotCall"
  | "outreachBlock"
  | "mailingAddress"
> &
  // Unit 3.26: a call step's "They answered" opens the outcome buttons under it (the record has these).
  Partial<Pick<LeadSummary, "obligation" | "status" | "version" | "publishedEmailCandidate">> & {
  canEdit?: boolean;
  canAddTask?: boolean;
  tasks?: TaskView[];
  taskOwnerChoices?: TaskOwnerChoice[];
};

type FieldError = { field: TaskField | null; message: string } | null;

/** "New task" in the record's header (unit 3.1a), styled like unit 2.13's buttons. */
export function NewTaskButton({ lead, onClick }: { lead: Pick<TaskLead, "canAddTask">; onClick: () => void }) {
  if (!lead.canAddTask) return null;
  return (
    <button type="button" onClick={onClick} data-new-task className={TASK_SECONDARY_BUTTON}>
      New task
    </button>
  );
}

/**
 * The Tasks section. `formOpen` (with `onFormOpenChange`) is held by the
 * record, whose header has the "New task" button.
 */
export function LeadTasks({
  lead,
  heading,
  formOpen,
  onFormOpenChange,
  onChanged,
}: {
  lead: TaskLead;
  heading: React.ReactNode;
  formOpen: boolean;
  onFormOpenChange: (open: boolean) => void;
  onChanged?: () => void;
}) {
  const zone = useLeadZone(lead);
  const tasks = lead.tasks ?? [];
  const open = tasks.filter((t) => t.status === "open");
  const closed = tasks.filter((t) => t.status !== "open");
  const formRef = useRef<HTMLDivElement>(null);

  // The header's "New task" opens the form here: bring it into view and focus its first field.
  useEffect(() => {
    if (!formOpen) return;
    formRef.current?.scrollIntoView({ block: "nearest" });
    formRef.current?.querySelector<HTMLElement>("select, input, textarea")?.focus();
  }, [formOpen]);

  return (
    <div data-lead-tasks>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1">{heading}</div>
      {formOpen ? (
        <div ref={formRef}>
          <NewTaskForm
            lead={lead}
            zone={zone}
            onDone={(saved) => {
              onFormOpenChange(false);
              if (saved) onChanged?.();
            }}
          />
        </div>
      ) : null}
      {open.length === 0 ? (
        <p className="mt-2 text-sm text-copy" data-no-open-tasks>
          No open tasks.
        </p>
      ) : (
        <ul aria-label="Open tasks" className="mt-2 divide-y divide-ruling border-y border-ruling">
          {open.map((task) => (
            <OpenTask key={task.id} task={task} lead={lead} zone={zone} onChanged={onChanged} />
          ))}
        </ul>
      )}
      {closed.length ? (
        <details className="mt-3" data-completed-tasks>
          <summary className="inline-flex min-h-10 cursor-pointer items-center text-sm font-semibold underline-offset-2 hover:underline">
            Show completed ({closed.length})
          </summary>
          <ul aria-label="Completed and cancelled tasks" className="mt-2 divide-y divide-ruling border-y border-ruling">
            {closed.map((task) => (
              <ClosedTask key={task.id} task={task} zone={zone} onChanged={onChanged} />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** Complete, reopen and delete with a toast (shared with Today's Tasks, unit 3.1b). Each resolves to whether it worked. */
export function useTaskActions(onChanged?: () => void) {
  const toast = useToast();
  async function run<T>(work: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>, message: string) {
    const result = await work();
    if (!result.ok) {
      toast({ message: result.error, tone: "error" });
      return false;
    }
    toast({ message });
    onChanged?.();
    return true;
  }
  type TaskRef = Pick<TaskView, "id" | "title">;
  return {
    complete: (task: TaskRef) => run(() => completeTaskAction(task.id), `Completed: ${task.title}.`),
    reopen: (task: TaskRef) => run(() => reopenTaskAction(task.id), `Reopened: ${task.title}.`),
    remove: (task: TaskRef) => run(() => deleteTaskAction(task.id), `Deleted the task ${task.title}.`),
  };
}

function OpenTask({
  task,
  lead,
  zone,
  onChanged,
}: {
  task: TaskView;
  lead: TaskLead;
  zone: LeadZone | null;
  onChanged?: () => void;
}) {
  const now = useNow();
  const overdue = now !== null && isTaskOverdue(task, new Date(now));
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [busy, setBusy] = useState(false);
  const actions = useTaskActions(onChanged);
  const blocked = taskOutreachBlock(lead);
  // --- Unit 8.3 (rep-workflow-fixes.md 3): a blocked send step's note doesn't point at a control that isn't there. ---
  const emailBlock = useTaskEmailBlock(task, lead);

  if (mode === "edit") {
    return (
      <li className="py-3" data-task-id={task.id}>
        <EditTaskForm
          task={task}
          lead={lead}
          zone={zone}
          onDone={(saved) => {
            setMode("view");
            if (saved) onChanged?.();
          }}
        />
      </li>
    );
  }

  return (
    <li className="py-3" data-task-id={task.id} data-task-status="open" data-overdue={overdue ? "true" : undefined}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-semibold break-words">
        <span data-task-title>{task.title}</span>
        {task.followUp ? <FollowUpChip /> : null}
        {/* Run 2 (the shared rule): the task that is the lead's current obligation, as Today and the lists show it. */}
        {lead.obligation?.taskId === task.id ? <NextStepChip /> : null}
        {overdue ? <OverdueChip /> : null}
        {/* Unit 5.5a (cadences.md 2): a step paused after the lead replied isn't due. */}
        {task.paused ? <PausedStepChip by={task.paused.by} /> : null}
      </p>
      <EasternDueTime
        instant={task.dueAt}
        zone={zone}
        className="mt-1 text-[0.9375rem]"
        timeClassName={overdue ? "font-semibold text-stop" : ""}
      />
      <p className="mt-1 text-sm text-copy">
        For {task.ownerName ?? "nobody (account removed)"}
        {task.type === "custom" ? null : ` · ${TASK_TYPE_LABELS[task.type]}`}
      </p>
      {task.note ? (
        <p className="mt-1 rounded-chip bg-pad px-3 py-2 text-[0.9375rem] leading-relaxed break-words whitespace-pre-line" data-task-note>
          {/* Unit 3.26 (sales-small-fixes.md 6): a step's note stops saying "template" once its AI draft is ready. */}
          {task.followUp
            ? emailBlock?.primary && noteNamesSendControl(task.note)
              ? blockedStepNote(
                  stepNoteText(task.note, { aiDraftReady: task.aiDraftReady }),
                  // No box under the note when the viewer can't work the lead (TaskOutreach isn't shown): say why here.
                  task.canManage && lead.canEdit !== false
                    ? BLOCKED_NOTE_ENDING
                    : `${emailBlock.primary.text} ${emailBlock.primary.resolver}`,
                )
              : stepNoteText(task.note, { aiDraftReady: task.aiDraftReady })
            : task.note}
        </p>
      ) : null}
      {task.canManage ? (
        <>
          {/* Unit 3.5 (comments.md rule 4): no Call or Email for someone who may not change the lead (a rep who
              sees it only through a mention and owns a task on it); the server refuses both anyway. */}
          {lead.canEdit !== false ? <TaskOutreach lead={lead} blocked={blocked} onCalled={onChanged} task={task} /> : null}
          {mode === "delete" ? (
            <div role="group" aria-label="Delete this task?" className="mt-2 rounded-panel border border-stop bg-sheet p-3">
              <p className="text-sm">Delete this task? The timeline keeps a line saying it was deleted.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    startTransition(async () => {
                      const ok = await actions.remove(task);
                      setBusy(false);
                      if (!ok) setMode("view");
                    });
                  }}
                  className="min-h-11 rounded-chip bg-stop px-4 text-sm font-semibold text-sheet disabled:opacity-60"
                >
                  {busy ? "Deleting" : "Delete task"}
                </button>
                <button type="button" disabled={busy} onClick={() => setMode("view")} className={CANCEL_BUTTON}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap items-center gap-2" data-task-actions>
              {/* R05 (Run 3): a step done only by sending (an email, the invite) has no Complete. Unit 3.26
                  (sales-small-fixes.md 1): a call step asks whether they answered; other tasks keep Complete. */}
              {/* Unit 3.5: not for someone who may not change the lead (a rep who sees it only through a mention and
                  owns a step on it): "No answer" would change its status, which the server refuses; they keep Complete. */}
              {completesBySending(task) ? null : isCallStep(task) && lead.status && lead.canEdit !== false ? (
                <CallStepChoices
                  lead={{ ...lead, status: lead.status }}
                  answered="inline"
                  onLogged={onChanged}
                  disabled={busy}
                />
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    startTransition(async () => {
                      await actions.complete(task);
                      setBusy(false);
                    });
                  }}
                  className={TASK_SECONDARY_BUTTON}
                >
                  {busy ? "Completing" : "Complete"}
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => setMode("edit")} className={TASK_SECONDARY_BUTTON}>
                Edit
              </button>
              {/* Unit 3.21 (reschedule-step.md 3): a rep can't delete a follow-up step; Reschedule moves it. */}
              {taskCanDelete(task) ? (
                <button type="button" disabled={busy} onClick={() => setMode("delete")} className={TASK_DANGER_BUTTON}>
                  Delete
                </button>
              ) : null}
              {/* Unit 3.21 (reschedule-step.md 1): a day and a time in Eastern, one tap to save. Unit 3.5: not for
                  someone who may not change the lead (the server refuses it). Unit 5.5a: nor on a paused step, which is
                  resumed first (the server refuses the move too). */}
              {lead.canEdit !== false && !task.paused ? <RescheduleTask task={task} zone={zone} disabled={busy} onChanged={onChanged} /> : null}
            </div>
          )}
        </>
      ) : null}
    </li>
  );
}

/** Run 2: marks the open task that is the lead's current obligation (its next step everywhere). */
function NextStepChip() {
  return (
    <span className="rounded-chip border border-carbon bg-sheet px-2 py-0.5 text-xs font-semibold text-carbon" data-task-next-step>
      Next step
    </span>
  );
}

/** The red "Overdue" mark on an open task (with how long, on Today: unit 3.1b). */
export function OverdueChip({ children }: { children?: React.ReactNode }) {
  return (
    <span className="rounded-chip bg-stop px-2 py-0.5 text-xs font-bold text-sheet" data-task-overdue>
      Overdue{children}
    </span>
  );
}

/**
 * A task's Call and Email (the lead's own buttons, which the server guards),
 * or, on a do-not-call, paused or trashed lead, the line saying why there are
 * none (rule 4, `taskOutreachBlock`). Shared with Today's Tasks (unit 3.1b).
 */
export function TaskOutreach({
  lead,
  blocked,
  onCalled,
  task,
}: {
  lead: Pick<
    TaskLead,
    "id" | "organizationName" | "personName" | "phone" | "workingEmail" | "emailAllowed" | "doNotEmail" | "doNotCall" | "outreachBlock"
  > &
    Partial<Pick<TaskLead, "obligation">> &
    Partial<Pick<LeadSummary, "publishedEmailCandidate" | "agreedTime">> & { canEdit?: boolean };
  blocked: string | null;
  onCalled?: () => void;
  /** Unit 3.7a-2: the task; a follow-up step that sends an email gets "Write email" (done rule follow-up.md 7; unit 3.26's label). */
  task?: Pick<TaskView, "id" | "title" | "step" | "aiDraftReady">;
}) {
  // Unit 8.3 (rep-workflow-fixes.md 3): a send step that can't go says why (the one derivation), in place of its button.
  const emailBlock = useTaskEmailBlock(task, lead);
  // A send step on a stopped contact (do not call, or paused): the same box as everywhere, with the way to lift it.
  if (blocked && emailBlock?.primary?.code === "contact_stop") return <EmailBlockNotice block={emailBlock} lead={lead} className="basis-full" />;
  if (blocked) {
    return (
      <p className="mt-2 text-sm font-semibold text-stop" data-task-blocked>
        {blocked}
      </p>
    );
  }
  return (
    <>
      {emailBlock?.primary ? <EmailBlockNotice block={emailBlock} lead={lead} className="basis-full" /> : null}
      <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden" data-task-outreach>
        <CallButton lead={lead} onCalled={onCalled} />
        {!emailBlock || emailBlock.action === "compose" || emailBlock.action === "prepare_invite" ? (
          <EmailButton lead={lead} step={withMeeting(stepEmail(task), lead)} aiDraftReady={task?.aiDraftReady} />
        ) : null}
      </div>
    </>
  );
}

/** Run 3: the invite step's Prepare invite needs the agreed meeting time (the obligation's appointment). */
function withMeeting<T extends { invite?: boolean } | null>(step: T, lead: Partial<Pick<LeadSummary, "obligation" | "agreedTime">>): T {
  if (!step?.invite) return step;
  // The obligation's appointment (record, slide-over); Today's "Your tasks" carries the agreed time instead.
  return { ...step, meetingAt: lead.obligation?.appointmentAt ?? lead.agreedTime ?? null, now: new Date() };
}

/** Unit 3.7a-2: the step a "Write email" button opens, for a follow-up step that sends an email; else null. */
export function stepEmail(task: Pick<TaskView, "id" | "title" | "step"> | undefined): { taskId: string; title: string; invite?: boolean } | null {
  // R04/R05 (Run 3): the meeting's invite step opens Prepare invite instead of an email.
  return task?.step?.templateKey ? { taskId: task.id, title: task.title, ...(isInviteTask(task) ? { invite: true } : {}) } : null;
}

function ClosedTask({ task, zone, onChanged }: { task: TaskView; zone: LeadZone | null; onChanged?: () => void }) {
  const actions = useTaskActions(onChanged);
  const [busy, setBusy] = useState(false);
  const done = task.status === "done";
  return (
    <li className="py-3" data-task-id={task.id} data-task-status={task.status}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-semibold break-words text-copy">
        <span data-task-title className={done ? "line-through" : ""}>
          {task.title}
        </span>
        {task.followUp ? <FollowUpChip /> : null}
      </p>
      <EasternDueTime instant={task.dueAt} zone={zone} className="mt-1 text-sm text-copy" />
      <p className="mt-1 text-sm" data-task-outcome>
        {done
          ? `Completed by ${task.completedByName ?? "someone"}, ${task.completedAt ? formatEastern(task.completedAt) : ""}`
          : `${cancelledTaskLine(task.cancelReason)}${task.cancelledAt ? ` (${formatEastern(task.cancelledAt)})` : ""}`}
      </p>
      {task.canManage ? (
        <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
          {/* Unit 3.27: a done default next step can't be reopened either (the next outcome sets a new one). */}
          {done && !task.followUp && !task.defaultStep ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                startTransition(async () => {
                  await actions.reopen(task);
                  setBusy(false);
                });
              }}
              className={TASK_SECONDARY_BUTTON}
            >
              Reopen
            </button>
          ) : null}
          {/* Unit 3.21 (reschedule-step.md 3): a rep can't delete a follow-up step. */}
          {taskCanDelete(task) ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                startTransition(async () => {
                  await actions.remove(task);
                  setBusy(false);
                });
              }}
              className={TASK_DANGER_BUTTON}
            >
              Delete
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Checks the values like the server; an error names the field to point at. */
export function checkTaskValues(values: TaskFormValues, { doNotCall }: { doNotCall: boolean }): FieldError {
  if (doNotCall && isOutreachTaskType(values.type)) return { field: "type", message: DO_NOT_CALL_TASK_MESSAGE };
  const parsed = parseTaskInput(taskInputFromValues(values));
  return parsed.ok ? null : { field: parsed.field, message: parsed.error };
}

function NewTaskForm({
  lead,
  zone,
  onDone,
}: {
  lead: TaskLead;
  zone: LeadZone | null;
  onDone: (saved: boolean) => void;
}) {
  // The form only opens on a click (never in the server's HTML), so "now" for the defaults is safe here.
  const [initial] = useState(() => newTaskValues(new Date(), { doNotCall: lead.doNotCall }));
  return (
    <TaskForm
      label="New task"
      lead={lead}
      zone={zone}
      initial={initial}
      submitLabel="Save task"
      onCancel={() => onDone(false)}
      onSubmit={async (values) => {
        const result = await createTaskAction(lead.id, taskInputFromValues(values));
        return result.ok ? { ok: true, message: `Added the task ${result.data.title} to ${lead.organizationName}.` } : result;
      }}
      onSaved={() => onDone(true)}
    />
  );
}

function EditTaskForm({
  task,
  lead,
  zone,
  onDone,
}: {
  task: TaskView;
  lead: TaskLead;
  zone: LeadZone | null;
  onDone: (saved: boolean) => void;
}) {
  return (
    <TaskForm
      label="Edit task"
      lead={lead}
      zone={zone}
      initial={taskFormValues(task)}
      ownerRemoved={task.ownerId === null}
      submitLabel="Save changes"
      onCancel={() => onDone(false)}
      onSubmit={async (values) => {
        const result = await updateTaskAction(task.id, taskInputFromValues(values));
        return result.ok ? { ok: true, message: `Saved the task ${result.data.title}.` } : result;
      }}
      onSaved={() => onDone(true)}
    />
  );
}

function TaskForm({
  label,
  lead,
  zone,
  initial,
  submitLabel,
  onSubmit,
  onSaved,
  onCancel,
  ownerRemoved = false,
}: {
  label: string;
  lead: TaskLead;
  zone: LeadZone | null;
  initial: TaskFormValues;
  submitLabel: string;
  /** Editing a task whose owner's account was removed (its owner is null). */
  ownerRemoved?: boolean;
  onSubmit: (values: TaskFormValues) => Promise<{ ok: true; message: string } | { ok: false; error: string }>;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<FieldError>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = checkTaskValues(values, { doNotCall: lead.doNotCall });
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setBusy(true);
    startTransition(async () => {
      const result = await onSubmit(values);
      setBusy(false);
      if (!result.ok) {
        setError({ field: null, message: result.error });
        return;
      }
      toast({ message: result.message });
      onSaved();
    });
  }

  return (
    <form onSubmit={submit} aria-label={label} className="mt-2 space-y-3 rounded-panel bg-pad p-3" noValidate>
      {error ? (
        <p role="alert" className="rounded-chip border border-stop bg-sheet px-3 py-2 text-[0.9375rem] font-semibold text-stop">
          {error.message}
        </p>
      ) : null}
      <TaskFields
        values={values}
        onChange={setValues}
        errorField={error?.field ?? null}
        zone={zone}
        doNotCall={lead.doNotCall}
        ownerChoices={lead.taskOwnerChoices ?? []}
        ownerRemoved={ownerRemoved}
      />
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
          {busy ? "Saving" : submitLabel}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className={CANCEL_BUTTON}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * The task's fields: type, title (Custom only), due time in US Eastern (ET) with quick
 * choices and what it is for the lead, and, unless `compact`, the note and
 * (admins) who it is for.
 */
export function TaskFields({
  values,
  onChange,
  errorField,
  zone,
  doNotCall,
  ownerChoices = [],
  compact = false,
  ownerRemoved = false,
}: {
  values: TaskFormValues;
  onChange: (values: TaskFormValues) => void;
  errorField: TaskField | null;
  zone: LeadZone | null;
  doNotCall: boolean;
  ownerChoices?: TaskOwnerChoice[];
  compact?: boolean;
  /**
   * The task being edited has no owner (their account was removed): "For"
   * then offers "Nobody (account removed)" (left as it is) and every person
   * by id, the viewer included. Otherwise an empty owner means "me".
   */
  ownerRemoved?: boolean;
}) {
  const id = useId();
  const set = (patch: Partial<TaskFormValues>) => onChange({ ...values, ...patch });
  const control = (field: TaskField) =>
    `mt-1 block w-full min-w-0 rounded-chip border bg-sheet px-3 text-base placeholder:text-copy ${
      errorField === field ? "border-stop" : "border-ruling"
    }`;
  const invalid = (field: TaskField) => (errorField === field ? true : undefined);
  const types = doNotCall ? TASK_TYPES.filter((t) => t === "custom" || t === values.type) : TASK_TYPES;
  const instant = parseEasternInput(values.due);

  return (
    <>
      <div>
        <label htmlFor={`${id}-type`} className="text-sm font-semibold">
          Task
        </label>
        <select
          id={`${id}-type`}
          value={values.type}
          aria-invalid={invalid("type")}
          onChange={(e) => set({ type: e.target.value as TaskFormValues["type"] })}
          className={`${control("type")} min-h-11`}
        >
          {types.map((t) => (
            <option key={t} value={t}>
              {TASK_TYPE_LABELS[t]}
            </option>
          ))}
        </select>
        {doNotCall ? <p className="mt-1 text-xs text-copy">Do not call: only a Custom task can be added to this lead.</p> : null}
      </div>
      {values.type === "custom" ? (
        <div>
          <label htmlFor={`${id}-title`} className="text-sm font-semibold">
            Title
          </label>
          <input
            id={`${id}-title`}
            type="text"
            maxLength={TASK_TITLE_MAX}
            autoComplete="off"
            value={values.title}
            aria-invalid={invalid("title")}
            placeholder="e.g. Check the grant deadline"
            onChange={(e) => set({ title: e.target.value })}
            className={`${control("title")} min-h-11`}
          />
        </div>
      ) : null}
      <div className="min-w-0">
        <label htmlFor={`${id}-due`} className="text-sm font-semibold">
          Due (ET)
        </label>
        <input
          id={`${id}-due`}
          type="datetime-local"
          step={60}
          value={values.due}
          aria-invalid={invalid("due")}
          aria-describedby={`${id}-due-hint ${id}-due-preview`}
          onChange={(e) => set({ due: e.target.value })}
          className={`${control("due")} min-h-11`}
        />
        <p id={`${id}-due-hint`} className="mt-1 text-xs text-copy">
          Enter it in US Eastern time (ET), wherever you are.
        </p>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Quick due times">
          {(Object.keys(QUICK_DUE_LABELS) as QuickDue[]).map((choice) => (
            <button
              key={choice}
              type="button"
              onClick={() => set({ due: quickDueValue(choice, new Date()) })}
              className="inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm hover:border-copy"
            >
              {QUICK_DUE_LABELS[choice]}
            </button>
          ))}
        </div>
        <div id={`${id}-due-preview`} aria-live="polite" data-task-due-preview className="mt-2 text-sm empty:hidden">
          {instant ? <EasternDueTime instant={instant.toISOString()} zone={zone} /> : null}
        </div>
      </div>
      {compact ? null : (
        <>
          {ownerChoices.length ? (
            <div>
              <label htmlFor={`${id}-owner`} className="text-sm font-semibold">
                For
              </label>
              <select
                id={`${id}-owner`}
                value={values.ownerId}
                aria-invalid={invalid("owner")}
                onChange={(e) => set({ ownerId: e.target.value })}
                className={`${control("owner")} min-h-11`}
              >
                {ownerRemoved ? <option value="">Nobody (account removed)</option> : null}
                {ownerChoices.some((c) => c.id === values.ownerId) || !values.ownerId ? null : (
                  <option value={values.ownerId}>Its current owner</option>
                )}
                {ownerChoices.map((c) => (
                  <option key={c.id} value={c.you && !values.ownerId && !ownerRemoved ? "" : c.id}>
                    {c.you ? `${c.name} (you)` : c.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div>
            <label htmlFor={`${id}-note`} className="text-sm font-semibold">
              Note (optional)
            </label>
            <textarea
              id={`${id}-note`}
              rows={2}
              maxLength={TASK_NOTE_MAX}
              value={values.note}
              aria-invalid={invalid("note")}
              onChange={(e) => set({ note: e.target.value })}
              className={`${control("note")} py-2`}
            />
          </div>
        </>
      )}
    </>
  );
}

/**
 * "Also add a task" under the note form and "Change status with a note"
 * (done rule tasks.md 3): collapsed by default; one click opens it with the
 * defaults (Call back, tomorrow 10:00 AM ET), and the one submit saves the
 * note or status change and the task together.
 */
export function AlsoAddTask({
  lead,
  value,
  onChange,
  errorField,
  doNotCall,
}: {
  lead: Pick<TaskLead, "mailingAddress" | "phone" | "canAddTask">;
  value: TaskFormValues | null;
  onChange: (value: TaskFormValues | null) => void;
  errorField: TaskField | null;
  doNotCall: boolean;
}) {
  const zone = useLeadZone(lead);
  if (!lead.canAddTask) return null;
  if (!value) {
    return (
      <button
        type="button"
        data-also-task="open"
        onClick={() => onChange(newTaskValues(new Date(), { doNotCall }))}
        className={TASK_SECONDARY_BUTTON}
      >
        Also add a task
      </button>
    );
  }
  return (
    <fieldset data-also-task="form" className="space-y-3 rounded-panel border border-ruling bg-sheet p-3">
      <legend className="px-1 text-sm font-semibold">Also add a task</legend>
      <TaskFields values={value} onChange={onChange} errorField={errorField} zone={zone} doNotCall={doNotCall} compact />
      <button
        type="button"
        onClick={() => onChange(null)}
        className="min-h-10 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
      >
        Don&apos;t add a task
      </button>
    </fieldset>
  );
}

/**
 * The timeline's offer under an entry (`LeadTimeline`'s `entryAction`):
 * "Call back" on a JustCall row (a call's disposition or notes), for people
 * who may add tasks, unless the lead is do not call.
 */
export function callBackAction(
  lead: Pick<TaskLead, "id" | "canAddTask" | "doNotCall">,
  entry: TimelineEntry,
  onChanged?: () => void,
): React.ReactNode {
  if (entry.source !== "justcall" || !lead.canAddTask || lead.doNotCall) return null;
  if (entry.kind !== "status_change" && entry.kind !== "note") return null;
  return <CallBackFromCall leadId={lead.id} entry={entry} onChanged={onChanged} />;
}

/**
 * "Call back" on a JustCall row of the timeline (done rule tasks.md 3: a task
 * from a call disposition in one click): adds a Call back task due tomorrow
 * at 10:00 AM ET, which can be edited under Tasks.
 */
export function CallBackFromCall({
  leadId,
  entry,
  onChanged,
}: {
  leadId: string;
  entry: TimelineEntry;
  onChanged?: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      data-call-back-from={entry.id}
      onClick={() => {
        setBusy(true);
        startTransition(async () => {
          const values = newTaskValues(new Date());
          const result = await createTaskAction(leadId, taskInputFromValues(values));
          setBusy(false);
          if (!result.ok) {
            toast({ message: result.error, tone: "error" });
            return;
          }
          toast({ message: `Added a Call back task, due ${formatEastern(result.data.dueAt)}. Change it under Tasks.` });
          onChanged?.();
        });
      }}
      className="mt-1 inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50"
    >
      {busy ? "Adding" : "Call back"}
    </button>
  );
}
