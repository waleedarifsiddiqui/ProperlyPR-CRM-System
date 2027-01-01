import { CANCEL_REASON_TRASHED, type DefaultStepKind } from "./default-steps";
import type { FollowUpTemplateKey } from "./email-templates";
import type { StepAction } from "./follow-up";
import { OUTREACH_BLOCK_TEXT, type OutreachBlock } from "./outreach";
import { addDays, easternDate, easternInstant, easternParts, formatDayIn, formatTimeIn, EASTERN } from "./time";

/**
 * Tasks and reminders (unit 3.1a; done rules `docs/done/tasks.md`). Pure and
 * safe in the browser: the form runs these rules first so a message can point
 * at the field, and the server (src/server/tasks.ts) runs them again, which is
 * the check that counts. Unit 3.1b's Today list and bell reuse the same
 * predicates (`isTaskOverdue`, `isTaskDueToday`) so every screen agrees.
 *
 * Time (unit 3.15, done rules `docs/done/eastern-times.md` 1 and 2, which
 * replace tasks.md 7's PKT): a due time is entered as US Eastern wall-clock
 * time (America/New_York, "YYYY-MM-DDTHH:mm" from a datetime-local input),
 * read as Eastern on the server whatever the browser's or the server's zone,
 * stored as an instant in UTC, and shown in Eastern first, then the lead's
 * own time. Overdue means the instant has passed; "due today" is the Eastern
 * calendar day.
 */

export const TASK_TYPES = ["call_back", "send_info", "follow_up", "custom"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_STATUSES = ["open", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_TYPE_LABELS: Record<TaskType, string> = {
  call_back: "Call back",
  send_info: "Send info",
  follow_up: "Follow up",
  custom: "Custom",
};

/**
 * The types that contact the lead, so marking the lead do not call cancels
 * them (rule 4). `custom` stays open: it may be anything (unit 3.1a's
 * judgement, reported to the user).
 */
export const OUTREACH_TASK_TYPES: readonly TaskType[] = ["call_back", "send_info", "follow_up"];

/** `tasks.cancelReason` when the lead became do not call. */
export const CANCEL_REASON_DO_NOT_CALL = "do_not_call";

/** Why a call back, send info or follow up task can't be added to (or reopened on) a do-not-call lead. */
export const DO_NOT_CALL_TASK_MESSAGE =
  "This lead is do not call, so it can't have a Call back, Send info or Follow up task. A Custom task is still allowed.";

export const TASK_TITLE_MAX = 120;
export const TASK_NOTE_MAX = 1000;

export function isTaskType(value: unknown): value is TaskType {
  return typeof value === "string" && (TASK_TYPES as readonly string[]).includes(value);
}

export function isOutreachTaskType(type: TaskType): boolean {
  return OUTREACH_TASK_TYPES.includes(type);
}

/** A task as the browser sees it (plain JSON). */
export interface TaskView {
  id: string;
  leadId: string;
  type: TaskType;
  title: string;
  note: string | null;
  /** ISO instant (UTC). */
  dueAt: string;
  status: TaskStatus;
  ownerId: string | null;
  ownerName: string | null;
  createdByName: string | null;
  /** ISO instant. */
  createdAt: string;
  completedAt: string | null;
  completedByName: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  /** Whether the viewer may complete, edit, reopen or delete it: its owner or an admin (rule 1). */
  canManage: boolean;
  /**
   * Unit 3.21 (done rule reschedule-step.md 3): whether the viewer may delete
   * it. As `canManage`, except that only an admin deletes a follow-up step.
   * The server always sets it; read it with `taskCanDelete`.
   */
  canDelete?: boolean;
  /** Unit 3.7a-1: a step of a follow-up track (made by the CRM; it can't be reopened once done). */
  followUp: boolean;
  /**
   * Unit 3.7a-2 (done rules follow-up.md 5 and 7): for a follow-up step, its
   * track and step ("No answer", "Day 3 call, new time of day") and the email
   * template its "Write email" (unit 3.26) opens with (email and call-and-email
   * steps); null for other tasks.
   */
  step: TaskStepInfo | null;
  /**
   * Unit 3.26 (done rule sales-small-fixes.md 6): a follow-up email step
   * whose AI draft is ready (the "AI draft ready" chip beside Write email,
   * and the step's note without "template"). False or absent otherwise.
   */
  aiDraftReady?: boolean;
  /**
   * Unit 5.5a (done rule cadences.md 2): the follow-up step is paused because
   * the lead replied by email: who replied and since when (ISO). It keeps its
   * due time but isn't due or overdue until the follow-up is resumed. Null (or
   * absent) otherwise.
   */
  paused?: { by: string; since: string } | null;
  /**
   * Unit 3.27 (done rules next-step-always.md 1 and 2): a default next step
   * the CRM set after Interested or Not connected ("Interested: next step"),
   * else null or absent. Like a step, it can't be reopened and only an admin
   * deletes it.
   */
  defaultStep?: DefaultStepKind | null;
}

/** Unit 3.7a-2: what a task knows about the follow-up step it is. */
export interface TaskStepInfo {
  trackLabel: string;
  name: string;
  templateKey: FollowUpTemplateKey | null;
  /**
   * Unit 3.26: what the step asks for. A `call` step offers "No answer" and
   * "They answered" instead of Complete (done rule sales-small-fixes.md 1).
   * Absent on views made before 3.26 (read with `isCallStep`).
   */
  action?: StepAction;
}

/**
 * Unit 3.26 (done rule sales-small-fixes.md 1): a follow-up step that is only
 * a call. Its row offers "No answer" and "They answered → log outcome"
 * instead of a bare Complete; a hand-made task (and an email or call-and-email
 * step) keeps Complete. Unit 3.27: so does the lead's default next step after
 * Interested or Not connected (a call): either choice logs an outcome, which
 * completes it (next-step-always.md rule 1).
 */
export function isCallStep(task: { step?: Pick<TaskStepInfo, "action"> | null; defaultStep?: DefaultStepKind | null }): boolean {
  return task.step?.action === "call" || Boolean(task.defaultStep);
}

/** Unit 3.7a-1: why a done follow-up step can't be reopened. */
export const FOLLOW_UP_REOPEN_MESSAGE =
  "A follow-up step can't be reopened once it's done: its track has moved on. Log the call's outcome to set a new step, or add a task.";

/** Unit 3.21 (done rule reschedule-step.md 3): why a rep can't delete a follow-up step. */
export const FOLLOW_UP_DELETE_MESSAGE =
  "A follow-up step can't be deleted. Use Reschedule to move it, or log the call's outcome to move the follow-up on. An admin can stop a follow-up.";

/** Unit 3.27: why a done default next step can't be reopened. */
export const DEFAULT_STEP_REOPEN_MESSAGE =
  "A default next step can't be reopened once it's done. Log the call's outcome to set a new step, or add a task.";

/** Unit 3.27 (done rule next-step-always.md 4): why a rep can't delete a default next step. */
export const DEFAULT_STEP_DELETE_MESSAGE =
  "The lead's next step can't be deleted. Use Reschedule to move it, complete it, or log the call's outcome. An admin can delete it.";

/** Whether to offer Delete on a task (unit 3.21): the server's `canDelete`; without it, never on a follow-up step. */
export function taskCanDelete(task: Pick<TaskView, "canDelete" | "canManage" | "followUp">): boolean {
  return task.canDelete ?? (task.canManage && !task.followUp);
}

/**
 * R05 (Run 3): a follow-up step that is done only by sending (an email step,
 * or the meeting's invite, a Send info step with a template): no Complete is
 * offered, and the server refuses it (src/server/tasks.ts `assertNotSendStep`).
 */
export function completesBySending(task: Pick<TaskView, "type" | "step">): boolean {
  return task.type === "send_info" && Boolean(task.step?.templateKey);
}

/** R04/R05: the meeting's invite step (done by the calendar invite, Prepare invite). */
export function isInviteTask(task: Pick<TaskView, "step">): boolean {
  return task.step?.templateKey === "follow_up.meeting.invite";
}

/** How a cancelled task says why (`tasks.cancelReason`). */
export function cancelledTaskLine(cancelReason: string | null): string {
  if (cancelReason === CANCEL_REASON_DO_NOT_CALL) return "Cancelled: the lead is do not call";
  // Unit 3.7a-1: the follow-up engine's reasons (src/server/follow-up.ts).
  if (cancelReason === "follow_up_stopped") return "Cancelled: the follow-up stopped";
  if (cancelReason === "follow_up_replaced") return "Cancelled: another outcome started a new follow-up";
  // Unit 3.27: a default next step on a lead moved to Trash (src/server/default-steps.ts).
  if (cancelReason === CANCEL_REASON_TRASHED) return "Cancelled: the lead was moved to Trash";
  // R04 (Run 3): the meeting started before its invite was sent (src/server/follow-up.ts `recordMissedInvitationInTx`).
  if (cancelReason === "invite_missed") return "Missed invitation: the meeting started before the invite was sent";
  return "Cancelled";
}

/** Someone an admin may give a task to: an approved person who can see the lead. */
export interface TaskOwnerChoice {
  id: string;
  name: string;
  /** The person looking (an admin's own name, listed first). */
  you: boolean;
}

// --- Time ---------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");

/** An instant as Eastern wall-clock "YYYY-MM-DDTHH:mm" (the datetime-local input's value). */
export function easternTaskInputValue(instant: Date | string): string {
  const p = easternParts(new Date(instant));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

const INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/;

/**
 * "YYYY-MM-DDTHH:mm" read as US Eastern time; null when it isn't a real date
 * and time (Feb 30, 25:00, text).
 */
export function parseEasternInput(value: string): Date | null {
  const match = INPUT_PATTERN.exec(value.trim());
  if (!match) return null;
  const [y, m, d, h, min] = match.slice(1).map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || min > 59) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return easternInstant(date, h, min);
}

/** "Dec 24, 2026, 11:00 AM ET": a moment on screens (a due time, when something happened). */
export function formatEastern(instant: Date | string): string {
  const at = new Date(instant);
  return `${formatDayIn(at, EASTERN)}, ${easternParts(at).year}, ${formatTimeIn(at, EASTERN)} ET`;
}

/** "Dec 24, 2026 at 11:00 AM ET": a due time inside a sentence (the timeline). */
export function formatEasternInSentence(instant: Date | string): string {
  const at = new Date(instant);
  return `${formatDayIn(at, EASTERN)}, ${easternParts(at).year} at ${formatTimeIn(at, EASTERN)} ET`;
}

/*
 * @deprecated The pre-3.15 names. Since unit 3.15 they read and show US
 * Eastern, like the functions they point to; nothing is in PKT any more. Kept
 * only so the tests now out of date still compile (tests were waived for this
 * batch); remove them when those tests are repaired.
 */
/** @deprecated Use `easternTaskInputValue` (Eastern since unit 3.15). */
export const pktInputValue = easternTaskInputValue;
/** @deprecated Use `parseEasternInput` (Eastern since unit 3.15). */
export const parsePktInput = parseEasternInput;
/** @deprecated Use `formatEastern` (Eastern since unit 3.15). */
export const formatPkt = formatEastern;
/** @deprecated Use `formatEasternInSentence` (Eastern since unit 3.15). */
export const formatPktInSentence = formatEasternInSentence;

/** Overdue: still open and its due instant has passed (an instant comparison, not a calendar one). */
export function isTaskOverdue(task: { status: TaskStatus; dueAt: string | Date; paused?: unknown }, now: Date): boolean {
  // Unit 5.5a: a step paused after a reply is never overdue (it isn't due until resumed).
  return task.status === "open" && !task.paused && new Date(task.dueAt).getTime() < now.getTime();
}

/** Due today: still open and its due instant falls on today's US Eastern calendar day. */
export function isTaskDueToday(task: { status: TaskStatus; dueAt: string | Date; paused?: unknown }, now: Date): boolean {
  return task.status === "open" && !task.paused && easternDate(new Date(task.dueAt)) === easternDate(now);
}

/** Open tasks soonest first (overdue ones are the soonest), then by when they were added. */
export function compareOpenTasks(a: Pick<TaskView, "dueAt" | "createdAt" | "id">, b: Pick<TaskView, "dueAt" | "createdAt" | "id">): number {
  return (
    new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime() ||
    new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
    a.id.localeCompare(b.id)
  );
}

export type QuickDue = "in_1_hour" | "tomorrow_10" | "in_3_days" | "next_week";

export const QUICK_DUE_LABELS: Record<QuickDue, string> = {
  in_1_hour: "In 1 hour",
  tomorrow_10: "Tomorrow 10 AM",
  in_3_days: "In 3 days",
  next_week: "Next week",
};

/**
 * The form's quick choices as Eastern input values: an hour from now (to the
 * minute), or 10:00 AM ET tomorrow, in three days or in seven.
 */
export function quickDueValue(choice: QuickDue, now: Date): string {
  if (choice === "in_1_hour") return easternTaskInputValue(new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 3_600_000));
  const days = choice === "tomorrow_10" ? 1 : choice === "in_3_days" ? 3 : 7;
  return `${addDays(easternDate(now), days)}T10:00`;
}

/** The form's default due time: tomorrow at 10:00 AM ET. */
export function defaultDueValue(now: Date): string {
  return quickDueValue("tomorrow_10", now);
}

// --- Input --------------------------------------------------------------------

export type TaskField = "type" | "title" | "note" | "due" | "owner";

/** What the form sends: text as typed. `ownerId` only from an admin's form. */
export interface TaskInput {
  type: string;
  title?: string;
  note?: string;
  /** US Eastern wall-clock "YYYY-MM-DDTHH:mm". */
  due: string;
  ownerId?: string | null;
}

export interface ParsedTask {
  type: TaskType;
  title: string;
  note: string | null;
  dueAt: Date;
  /** Undefined: the person saving it (or, for an edit, unchanged). */
  ownerId?: string;
}

export type ParsedTaskResult = { ok: true; task: ParsedTask } | { ok: false; field: TaskField | null; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads a task from the form. The title is the type's label unless the type
 * is Custom, which needs one; the due time is required and read as US Eastern.
 */
export function parseTaskInput(input: unknown): ParsedTaskResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, field: null, error: "Nothing to save." };
  const raw = input as Record<string, unknown>;
  if (!isTaskType(raw.type)) return { ok: false, field: "type", error: "Choose what kind of task it is." };
  const type = raw.type;
  if (raw.title !== undefined && typeof raw.title !== "string") return { ok: false, field: "title", error: "The title must be text." };
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
    return { ok: false, field: "note", error: "The note must be text." };
  }
  const typed = ((raw.title as string | undefined) ?? "").replace(/\s+/g, " ").trim();
  let title = TASK_TYPE_LABELS[type];
  if (type === "custom") {
    if (!typed) return { ok: false, field: "title", error: "Give the custom task a title." };
    if (typed.length > TASK_TITLE_MAX) {
      return { ok: false, field: "title", error: `The title can be up to ${TASK_TITLE_MAX} characters.` };
    }
    title = typed;
  }
  const note = ((raw.note as string | null | undefined) ?? "").trim();
  if (note.length > TASK_NOTE_MAX) return { ok: false, field: "note", error: `The note can be up to ${TASK_NOTE_MAX} characters.` };
  if (typeof raw.due !== "string" || !raw.due.trim()) {
    return { ok: false, field: "due", error: "Choose when it is due (US Eastern time, ET)." };
  }
  const dueAt = parseEasternInput(raw.due);
  if (!dueAt) return { ok: false, field: "due", error: "The due time must be a date and a time in US Eastern time (ET), like 2026-12-24 11:00." };
  let ownerId: string | undefined;
  if (raw.ownerId !== undefined && raw.ownerId !== null && raw.ownerId !== "") {
    if (typeof raw.ownerId !== "string" || !UUID.test(raw.ownerId)) return { ok: false, field: "owner", error: "Choose who the task is for." };
    ownerId = raw.ownerId;
  }
  return { ok: true, task: { type, title, note: note || null, dueAt, ...(ownerId ? { ownerId } : {}) } };
}

/** The task form's values, as text. `ownerId` "" means the person saving it. */
export interface TaskFormValues {
  type: TaskType;
  title: string;
  due: string;
  note: string;
  ownerId: string;
}

/**
 * A new task's starting values: Call back, due tomorrow at 10:00 AM ET. On a
 * do-not-call lead only a Custom task is possible, so it starts as one.
 */
export function newTaskValues(now: Date, { doNotCall = false }: { doNotCall?: boolean } = {}): TaskFormValues {
  return { type: doNotCall ? "custom" : "call_back", title: "", due: defaultDueValue(now), note: "", ownerId: "" };
}

/** An existing task as the edit form's values. */
export function taskFormValues(task: Pick<TaskView, "type" | "title" | "dueAt" | "note" | "ownerId">): TaskFormValues {
  return {
    type: task.type,
    title: task.type === "custom" ? task.title : "",
    due: easternTaskInputValue(task.dueAt),
    note: task.note ?? "",
    ownerId: task.ownerId ?? "",
  };
}

/** What the form sends (the server reads it with `parseTaskInput` again). */
export function taskInputFromValues(values: TaskFormValues): TaskInput {
  return {
    type: values.type,
    title: values.type === "custom" ? values.title : "",
    note: values.note,
    due: values.due,
    ...(values.ownerId ? { ownerId: values.ownerId } : {}),
  };
}

// --- Rules on the lead ----------------------------------------------------------

/**
 * Of a lead's tasks, the ones marking it do not call cancels (rule 4): open,
 * and a call back, send info or follow up. The server's UPDATE uses the same
 * `OUTREACH_TASK_TYPES`; this is the same choice for tests and screens.
 */
export function tasksCancelledByDoNotCall<T extends { status: TaskStatus; type: TaskType }>(tasks: T[]): T[] {
  return tasks.filter((t) => t.status === "open" && isOutreachTaskType(t.type));
}

/**
 * Why a task's Call and Email can't be used (rule 4), in the outreach guard's
 * own words (`OUTREACH_BLOCK_TEXT`, `assertOutreachAllowed`): the lead is do
 * not call, paused, or in Trash. Null when they can. Completing or deleting
 * the task stays allowed either way.
 */
export function taskOutreachBlock(lead: { outreachBlock: OutreachBlock | null; doNotCall?: boolean; inTrash?: boolean }): string | null {
  if (lead.inTrash) return "In Trash: no call or email from this task.";
  const block: OutreachBlock | null = lead.doNotCall ? "do_not_call" : lead.outreachBlock;
  if (!block) return null;
  return `${OUTREACH_BLOCK_TEXT[block].title}: no call or email from this task.`;
}

// --- Timeline -------------------------------------------------------------------

/** "Call back (due Dec 24, 2026 at 11:00 AM ET)": how the timeline names a task. */
export function describeTaskForTimeline(task: { title: string; dueAt: Date | string }): string {
  return `${task.title} (due ${formatEasternInSentence(task.dueAt)})`;
}

/** "Cancelled 2 open tasks: the lead is do not call" (one timeline row for all of them). */
export function doNotCallCancellationLine(count: number): string {
  return `Cancelled ${count} open ${count === 1 ? "task" : "tasks"}: the lead is do not call`;
}
