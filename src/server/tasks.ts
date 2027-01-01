import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { leadStatusHistory, leadTracks, leads, notifications, organizations, tasks, users } from "@/db/schema";
import { isDefaultStepKind } from "@/lib/default-steps";
import { isInviteStep, TRACK_LABELS, trackStep, type TrackKind, type TrackVariant } from "@/lib/follow-up";
import { isUuid } from "@/lib/lead-query";
import { parseRescheduleInput, rescheduledLine } from "@/lib/reschedule";
import {
  CANCEL_REASON_DO_NOT_CALL,
  compareOpenTasks,
  DEFAULT_STEP_DELETE_MESSAGE,
  DEFAULT_STEP_REOPEN_MESSAGE,
  describeTaskForTimeline,
  DO_NOT_CALL_TASK_MESSAGE,
  doNotCallCancellationLine,
  FOLLOW_UP_DELETE_MESSAGE,
  FOLLOW_UP_REOPEN_MESSAGE,
  isOutreachTaskType,
  OUTREACH_TASK_TYPES,
  parseTaskInput,
  type ParsedTask,
  type TaskOwnerChoice,
  type TaskStatus,
  type TaskStepInfo,
  type TaskType,
  type TaskView,
} from "@/lib/tasks";
import { requireUser, type CurrentUser } from "@/server/auth";
import { auditDiff } from "./audit";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { publishNotificationsChanged, publishTaskChanged } from "./events";
import {
  followUpStepCompletedInTx,
  followUpStepDeletedInTx,
  followUpStepMovedInTx,
  publishFollowUp,
  type FollowUpResult,
} from "./follow-up";
import { aiDraftReadySql } from "./ai-draft-ready";
import { canEditLead, canViewLead } from "./lead-access";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";
import { auditActorFromHistory, auditTaskInTx } from "./audit-lead";

/**
 * Tasks and reminders on a lead (unit 3.1a; done rules `docs/done/tasks.md`,
 * docs/architecture.md "Tasks (unit 3.1a)").
 *
 * Who (rule 1):
 *  - anyone who can see the lead (admins; reps on their own and unassigned
 *    leads, `canViewLead`) sees its tasks;
 *  - anyone who can change the lead (`canEditLead`) adds tasks, owned by
 *    themselves; an admin may give one to any approved person who can see
 *    the lead;
 *  - only the task's owner or an admin completes, edits, reopens or deletes
 *    it (`ForbiddenError` otherwise, checked under the lock).
 *
 * Every write runs in one transaction that first locks the lead row
 * (`FOR UPDATE`, the order every lead writer uses: lead, then the task), so a
 * task can't be added to a lead in the moment it is being marked do not
 * call, and writes one `lead_status_history` row ("Task completed by Sehar:
 * Call back (due Dec 24, 2026 at 11:00 AM ET)", rule 2).
 *
 * Tasks never touch the lead row (rule 3): not its status, rep, do not call,
 * `version` or `updatedAt`. After the commit they publish `task.changed`
 * (ids only, events.ts), which open records and unit 3.1b's Today and bell
 * listen to.
 *
 * Do not call (rule 4): `cancelOutreachTasksInTx` below is called by
 * `applyLeadChangeInTx` (leads.ts) in the change that turns the lead's flag
 * on, whatever the path (status change, "Mark do not call", CSV import,
 * JustCall disposition). A do-not-call lead takes no new Call back, Send info
 * or Follow up task; Custom tasks stay possible. Completing or deleting a
 * task stays allowed on a do-not-call, paused or trashed lead; calling or
 * emailing from it doesn't (the screens hide those buttons and say why, and
 * the Call and Email actions refuse on the server, src/server/outreach.ts).
 */

type Reader = Database | Tx;
type LeadRow = typeof leads.$inferSelect;

/** What a task write publishes after its commit. */
export interface TaskChange {
  leadId: string;
  leadAssignedRepId: string | null;
  ownerIds: string[];
}

export const owners = alias(users, "task_owners");
export const creators = alias(users, "task_creators");
export const completers = alias(users, "task_completers");

/**
 * A task with its people's names (join `owners`, `creators` and `completers`; unit 3.1b's Today reuses it)
 * and, unit 3.7a-2, its follow-up track's kind and variant (left join `leadTracks` on `tasks.trackId`).
 */
export const taskColumns = {
  task: tasks,
  ownerName: owners.name,
  ownerEmail: owners.email,
  creatorName: creators.name,
  creatorEmail: creators.email,
  completerName: completers.name,
  completerEmail: completers.email,
  trackKind: leadTracks.kind,
  trackVariant: leadTracks.variant,
  // Unit 3.26 (done rule sales-small-fixes.md 6): the step's AI draft is ready ("AI draft ready").
  aiDraftReady: aiDraftReadySql(),
  // Unit 5.5a: who replied, for a step paused after a reply.
  trackPausedBy: leadTracks.pausedBy,
};

export type TaskRow = {
  task: typeof tasks.$inferSelect;
  ownerName: string | null;
  ownerEmail: string | null;
  creatorName: string | null;
  creatorEmail: string | null;
  completerName: string | null;
  completerEmail: string | null;
  trackKind: TrackKind | null;
  trackVariant: string | null;
  aiDraftReady?: boolean | null;
  trackPausedBy: string | null;
};

const nameOf = (name: string | null, email: string | null) => (email ? displayName({ name, email }) : null);

/** Whether the viewer may complete, edit, reopen or delete a task (rule 1). */
export function canManageTask(viewer: Pick<CurrentUser, "id" | "role">, ownerId: string | null): boolean {
  return viewer.role === "admin" || (ownerId !== null && ownerId === viewer.id);
}

/**
 * Unit 3.21 (done rule reschedule-step.md 3, "don't make it easy to delete"):
 * whether the viewer may delete a task. A rep can't delete a follow-up step
 * (they reschedule it, or log the call's outcome); an admin still can, which
 * stops the track. Other tasks: whoever may manage them (rule 1).
 */
export function canDeleteTask(
  viewer: Pick<CurrentUser, "id" | "role">,
  task: { ownerId: string | null; trackId: string | null; defaultStep?: string | null },
): boolean {
  // Unit 3.27: nor the lead's default next step (next-step-always.md): it is rescheduled, completed or logged.
  if ((task.trackId || task.defaultStep) && viewer.role !== "admin") return false;
  return canManageTask(viewer, task.ownerId);
}

/** Unit 3.7a-2: the follow-up step a task is (its track's step definition), or null. */
export function taskStepInfo(task: { trackId: string | null; trackStep: number | null }, kind: TrackKind | null, variant: string | null): TaskStepInfo | null {
  if (!task.trackId || !kind || task.trackStep === null) return null;
  const step = trackStep(kind, variant as TrackVariant, task.trackStep);
  return step ? { trackLabel: TRACK_LABELS[kind], name: step.name, templateKey: step.templateKey, action: step.action } : null;
}

export function toView(row: TaskRow, viewer: Pick<CurrentUser, "id" | "role">): TaskView {
  const t = row.task;
  return {
    id: t.id,
    leadId: t.leadId,
    type: t.type as TaskType,
    title: t.title,
    note: t.note,
    dueAt: t.dueAt.toISOString(),
    status: t.status as TaskStatus,
    ownerId: t.ownerId,
    ownerName: nameOf(row.ownerName, row.ownerEmail),
    createdByName: nameOf(row.creatorName, row.creatorEmail),
    createdAt: t.createdAt.toISOString(),
    completedAt: t.completedAt?.toISOString() ?? null,
    completedByName: nameOf(row.completerName, row.completerEmail),
    cancelledAt: t.cancelledAt?.toISOString() ?? null,
    cancelReason: t.cancelReason,
    canManage: canManageTask(viewer, t.ownerId),
    canDelete: canDeleteTask(viewer, t),
    followUp: t.trackId !== null,
    step: taskStepInfo(t, row.trackKind, row.trackVariant),
    aiDraftReady: Boolean(row.aiDraftReady),
    paused: t.pausedAt && t.status === "open" ? { by: row.trackPausedBy ?? "Someone", since: t.pausedAt.toISOString() } : null,
    defaultStep: isDefaultStepKind(t.defaultStep) ? t.defaultStep : null,
  };
}

function taskQuery(reader: Reader, where: SQL | undefined) {
  return reader
    .select(taskColumns)
    .from(tasks)
    .leftJoin(owners, eq(tasks.ownerId, owners.id))
    .leftJoin(creators, eq(tasks.createdById, creators.id))
    .leftJoin(completers, eq(tasks.completedById, completers.id))
    .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(where);
}

/**
 * A lead's tasks for someone who may see the lead (the caller has checked):
 * open ones soonest first, then done and cancelled ones, latest first.
 */
export async function loadLeadTasks(reader: Reader, viewer: Pick<CurrentUser, "id" | "role">, leadId: string): Promise<TaskView[]> {
  // Open tasks first, so the cap can only leave out old closed ones.
  const rows = await taskQuery(reader, eq(tasks.leadId, leadId))
    .orderBy(sql`(${tasks.status} = 'open') desc`, asc(tasks.dueAt), asc(tasks.createdAt))
    .limit(200);
  const views = rows.map((r) => toView(r, viewer));
  const open = views.filter((t) => t.status === "open").sort(compareOpenTasks);
  const closed = views
    .filter((t) => t.status !== "open")
    .sort((a, b) => (b.completedAt ?? b.cancelledAt ?? b.createdAt).localeCompare(a.completedAt ?? a.cancelledAt ?? a.createdAt));
  return [...open, ...closed];
}

/**
 * Who an admin may give a task on this lead to: approved people who can see
 * it (admins, and its rep, or every rep while it is unassigned). Empty for
 * reps, who may only add tasks for themselves.
 */
export async function loadTaskOwnerChoices(
  reader: Reader,
  viewer: Pick<CurrentUser, "id" | "role">,
  leadAssignedRepId: string | null,
): Promise<TaskOwnerChoice[]> {
  if (viewer.role !== "admin") return [];
  const rows = await reader
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(eq(users.status, "approved"))
    .orderBy(asc(users.name), asc(users.email))
    .limit(200);
  const choices = rows
    .filter((u) => canViewLead({ id: u.id, role: u.role }, leadAssignedRepId))
    .map((u) => ({ id: u.id, name: displayName(u) ?? u.email, you: u.id === viewer.id }));
  return [...choices.filter((c) => c.you), ...choices.filter((c) => !c.you)];
}

/**
 * Locks the lead (`FOR UPDATE`) and checks the person may see it. A lead
 * that doesn't exist, isn't theirs to see or is in Trash is NotFound, except
 * that `allowTrashed` (completing or deleting) reaches a trashed lead, and
 * `ownerOf` lets a task's owner reach it even if the lead has since gone to
 * another rep.
 */
async function lockLead(
  tx: Tx,
  user: CurrentUser,
  leadId: string,
  { allowTrashed = false, ownerOf = null }: { allowTrashed?: boolean; ownerOf?: string | null } = {},
): Promise<{ lead: LeadRow; trashed: boolean }> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [row] = await tx
    .select({ lead: leads, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("update", { of: leads })
    .limit(1);
  if (!row) throw new NotFoundError();
  const trashed = Boolean(row.lead.deletedAt || row.orgDeletedAt);
  if (trashed && !allowTrashed) throw new NotFoundError();
  const owner = ownerOf !== null && ownerOf === user.id;
  if (!owner && !canViewLead(user, row.lead.assignedRepId)) throw new NotFoundError();
  return { lead: row.lead, trashed };
}

/** The approved person a task will belong to, checked (rule 1: only admins give tasks to someone else). */
async function resolveOwner(
  tx: Tx,
  user: CurrentUser,
  lead: LeadRow,
  requested: string | undefined,
): Promise<{ id: string; name: string }> {
  if (!requested || requested === user.id) return { id: user.id, name: displayName(user) ?? user.email };
  if (user.role !== "admin") throw new ForbiddenError("Only admins can give a task to someone else.");
  const [owner] = await tx
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(and(eq(users.id, requested), eq(users.status, "approved")))
    .limit(1);
  if (!owner) throw new InvalidInputError("Choose an approved team member for the task.");
  const name = displayName(owner) ?? owner.email;
  if (!canViewLead({ id: owner.id, role: owner.role }, lead.assignedRepId)) {
    throw new InvalidInputError(`${name} can't see this lead (it belongs to another rep), so the task can't be theirs.`);
  }
  return { id: owner.id, name };
}

async function writeHistory(
  tx: Tx,
  lead: LeadRow,
  user: CurrentUser,
  kind: "task_created" | "task_completed" | "task_edited" | "task_deleted",
  note: string,
  createdAt?: SQL<Date>,
): Promise<void> {
  await tx.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind,
    fromStatus: lead.status,
    toStatus: lead.status,
    source: "manual",
    changedById: user.id,
    note,
    ...(createdAt ? { createdAt } : {}),
  });
}

/** The task's note, cleaned, appended to a timeline note. */
const withNote = (lines: (string | null | false)[]) => lines.filter(Boolean).join("\n");

/** Unit 6.3: the task columns the audit log compares. */
const TASK_AUDIT_FIELDS = ["type", "title", "note", "dueAt", "ownerId", "status", "completedAt", "completedById", "cancelReason"] as const;

function taskFields(task: Partial<Record<(typeof TASK_AUDIT_FIELDS)[number], unknown>>): Record<string, unknown> {
  return Object.fromEntries(TASK_AUDIT_FIELDS.filter((f) => f in task).map((f) => [f, task[f]]));
}

/** Reads and checks a task from a form, or throws InvalidInputError naming the problem. */
export function parseTaskOrThrow(input: unknown): ParsedTask {
  const parsed = parseTaskInput(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  return parsed.task;
}

/**
 * Adds a task inside a transaction the caller owns (the task alone, or the
 * note or status change it was made with, unit 3.1a rule 3: one submit, one
 * transaction). Locks the lead, checks the person may change it, writes the
 * task and its "Task added" timeline row. Changes nothing on the lead.
 *
 * `afterLeadChange`: the caller wrote the lead's own row in this transaction;
 * the task's row is dated just after it so the timeline shows it on top.
 */
export async function createTaskInTx(
  tx: Tx,
  user: CurrentUser,
  leadId: string,
  task: ParsedTask,
  { afterLeadChange = false }: { afterLeadChange?: boolean } = {},
): Promise<{ taskId: string; change: TaskChange }> {
  const { lead } = await lockLead(tx, user, leadId);
  if (!canEditLead(user, lead.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can add tasks to it.");
  }
  if (lead.doNotCall && isOutreachTaskType(task.type)) throw new InvalidInputError(DO_NOT_CALL_TASK_MESSAGE);
  const owner = await resolveOwner(tx, user, lead, task.ownerId);
  const [row] = await tx
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: lead.organizationId,
      ownerId: owner.id,
      createdById: user.id,
      // Unit 3.1b: who gave it to its owner and when (the bell's "Assigned to you").
      assignedById: user.id,
      assignedAt: sql<Date>`now()`,
      type: task.type,
      title: task.title,
      note: task.note,
      dueAt: task.dueAt,
      status: "open",
    })
    .returning({ id: tasks.id });
  await writeHistory(
    tx,
    lead,
    user,
    "task_created",
    withNote([describeTaskForTimeline(task), owner.id !== user.id && `For ${owner.name}.`, task.note]),
    afterLeadChange ? sql<Date>`now() + interval '2 milliseconds'` : undefined,
  );
  await auditTaskInTx(tx, user, "task.created", lead, { id: row.id, title: task.title }, {
    after: { type: task.type, title: task.title, note: task.note, dueAt: task.dueAt, ownerId: owner.id, owner: owner.name },
  });
  return { taskId: row.id, change: { leadId: lead.id, leadAssignedRepId: lead.assignedRepId, ownerIds: [owner.id] } };
}

/**
 * Unit 3.1a, rule 4: the lead just became do not call (`applyLeadChangeInTx`
 * calls this in the same transaction, under the lead's lock, for every path
 * that turns the flag on). Its open Call back, Send info and Follow up tasks
 * are cancelled with `cancelReason = do_not_call`, and one timeline row says
 * so ("Cancelled 2 open tasks: the lead is do not call", then one line per
 * task), by the same author and source as the change, dated just after it.
 * Custom tasks stay open. Null when there was nothing to cancel.
 */
export async function cancelOutreachTasksInTx(
  tx: Tx,
  mark: {
    leadId: string;
    status: LeadRow["status"];
    changedById: string | null;
    source: (typeof leadStatusHistory.$inferInsert)["source"];
    actorLabel: string | null;
  },
): Promise<{ count: number; ownerIds: string[] } | null> {
  const now = new Date();
  const cancelled = await tx
    .update(tasks)
    .set({ status: "cancelled", cancelledAt: now, cancelReason: CANCEL_REASON_DO_NOT_CALL, updatedAt: now })
    .where(and(eq(tasks.leadId, mark.leadId), eq(tasks.status, "open"), inArray(tasks.type, [...OUTREACH_TASK_TYPES])))
    .returning({ id: tasks.id, title: tasks.title, dueAt: tasks.dueAt, ownerId: tasks.ownerId });
  if (!cancelled.length) return null;
  cancelled.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
  await tx.insert(leadStatusHistory).values({
    leadId: mark.leadId,
    kind: "task_cancelled",
    fromStatus: mark.status,
    toStatus: mark.status,
    source: mark.source,
    changedById: mark.changedById,
    actorLabel: mark.actorLabel,
    note: withNote([doNotCallCancellationLine(cancelled.length), ...cancelled.map((t) => describeTaskForTimeline(t))]),
    // After the row that marked the lead (written at the transaction's now()).
    createdAt: sql<Date>`now() + interval '1 millisecond'`,
  });
  // Unit 6.3: one row per cancelled task, by the author of the change that marked the lead.
  const [lead] = await tx.select({ id: leads.id, organizationId: leads.organizationId }).from(leads).where(eq(leads.id, mark.leadId)).limit(1);
  const actor = await auditActorFromHistory(tx, mark);
  if (lead) {
    for (const t of cancelled) {
      await auditTaskInTx(tx, actor, "task.cancelled", lead, t, {
        before: { status: "open" },
        after: { status: "cancelled", cancelReason: CANCEL_REASON_DO_NOT_CALL },
      });
    }
  }
  return { count: cancelled.length, ownerIds: [...new Set(cancelled.map((t) => t.ownerId).filter((id): id is string => id !== null))] };
}

/** Reads a task's lead (no lock), then locks the lead, then the task (the writers' order). */
async function lockTask(
  tx: Tx,
  user: CurrentUser,
  taskId: string,
  options: { allowTrashed?: boolean } = {},
): Promise<{ lead: LeadRow; task: typeof tasks.$inferSelect; trashed: boolean }> {
  if (!isUuid(taskId)) throw new NotFoundError("That task no longer exists or isn't yours to see.");
  const [found] = await tx.select({ leadId: tasks.leadId, ownerId: tasks.ownerId }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!found) throw new NotFoundError("That task no longer exists or isn't yours to see.");
  const { lead, trashed } = await lockLead(tx, user, found.leadId, { ...options, ownerOf: found.ownerId });
  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.leadId, lead.id)))
    .for("update")
    .limit(1);
  if (!task) throw new NotFoundError("That task no longer exists or isn't yours to see.");
  if (!canManageTask(user, task.ownerId)) {
    throw new ForbiddenError("Only the person the task is for, or an admin, can change it.");
  }
  return { lead, task, trashed };
}

async function loadTaskView(reader: Reader, viewer: CurrentUser, taskId: string): Promise<TaskView> {
  const [row] = await taskQuery(reader, eq(tasks.id, taskId)).limit(1);
  if (!row) throw new NotFoundError("That task no longer exists or isn't yours to see.");
  return toView(row, viewer);
}

function publish(change: TaskChange) {
  publishTaskChanged(change);
}

// --- Server functions (every one starts with requireUser) ------------------------

/** The lead's tasks, for anyone who may see the lead (rule 1). */
export async function listLeadTasks(leadId: string): Promise<TaskView[]> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(leadId)) throw new NotFoundError();
  const [lead] = await db
    .select({ assignedRepId: leads.assignedRepId, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!lead || lead.deletedAt || lead.orgDeletedAt || !canViewLead(user, lead.assignedRepId)) throw new NotFoundError();
  return loadLeadTasks(db, user, leadId);
}

/** "New task" on the record: one task, owned by the person (or, for an admin, whoever they chose). */
export async function createTask(leadId: string, input: unknown): Promise<TaskView> {
  const user = await requireUser();
  const db = await getDb();
  const parsed = parseTaskOrThrow(input);
  const { taskId, change } = await db.transaction((tx) => createTaskInTx(tx, user, leadId, parsed));
  publish(change);
  return loadTaskView(db, user, taskId);
}

/**
 * Edits an open task: type, title, note, due time, and (admins) who it is
 * for. One "Task edited" row naming the task as it now is, and what it was.
 * Nothing changes (and nothing is written) when the values are the same.
 */
export async function updateTask(taskId: string, input: unknown): Promise<TaskView> {
  const user = await requireUser();
  const db = await getDb();
  const input0 = parseTaskOrThrow(input);
  const change = await db.transaction(async (tx) => {
    const { lead, task } = await lockTask(tx, user, taskId);
    if (task.status !== "open") throw new ConflictError("Only open tasks can be edited. Reopen it first.");
    // Unit 3.7a-1: a follow-up step keeps the title that names its track and step ("No answer: Day 3 call,
    // new time of day") when its type stays the same; the form only sends a title for Custom tasks.
    // Unit 3.27: so does a default next step ("Interested: next step").
    const keepsStepTitle = Boolean(task.trackId || task.defaultStep) && input0.type === task.type && input0.type !== "custom";
    const parsed: ParsedTask = keepsStepTitle ? { ...input0, title: task.title } : input0;
    if (lead.doNotCall && isOutreachTaskType(parsed.type)) throw new InvalidInputError(DO_NOT_CALL_TASK_MESSAGE);
    const owner =
      parsed.ownerId === undefined || parsed.ownerId === task.ownerId
        ? null
        : await resolveOwner(tx, user, lead, parsed.ownerId);
    const same =
      task.type === parsed.type &&
      task.title === parsed.title &&
      (task.note ?? null) === parsed.note &&
      task.dueAt.getTime() === parsed.dueAt.getTime() &&
      owner === null;
    const ownerIds = [task.ownerId, owner?.id].filter((id): id is string => Boolean(id));
    if (same) return null;
    // Unit 3.21 (done rule reschedule-step.md 2): a follow-up step's due time changed here moves the
    // steps after it as Reschedule does, and its due reminder follows the new time.
    const now = new Date();
    const dueMoved = task.dueAt.getTime() !== parsed.dueAt.getTime();
    const moved = dueMoved ? await followUpStepMovedInTx(tx, { lead, task, from: task.dueAt, to: parsed.dueAt }) : null;
    // Unit 3.27: a default next step is announced like a step (notification-jobs.ts), so its reminder follows too.
    const remind = Boolean(task.trackId || task.defaultStep) && dueMoved && parsed.dueAt.getTime() > now.getTime();
    await tx
      .update(tasks)
      .set({
        type: parsed.type,
        title: parsed.title,
        note: parsed.note,
        dueAt: parsed.dueAt,
        ...(remind ? { dueNotifiedAt: null } : {}),
        // Unit 3.1b: given to someone else, it is new on their bell.
        ...(owner ? { ownerId: owner.id, assignedById: user.id, assignedAt: sql<Date>`now()` } : {}),
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id));
    const notified = remind ? await retireStepDueNotificationsInTx(tx, task.id, now) : [];
    const before = describeTaskForTimeline(task);
    const after = describeTaskForTimeline(parsed);
    await writeHistory(
      tx,
      lead,
      user,
      "task_edited",
      withNote([after, before !== after && `Was: ${before}`, moved?.line ?? null, owner && `Now for ${owner.name}.`, parsed.note]),
    );
    const diff = auditDiff(taskFields(task), taskFields({ ...parsed, ownerId: owner ? owner.id : task.ownerId }));
    await auditTaskInTx(tx, user, "task.edited", lead, { id: task.id, title: parsed.title }, {
      before: diff?.before ?? null,
      after: diff ? { ...diff.after, ...(owner ? { owner: owner.name } : {}) } : null,
      ...(moved?.line ? { details: { followUp: moved.line } } : {}),
    });
    return { change: { leadId: lead.id, leadAssignedRepId: lead.assignedRepId, ownerIds } satisfies TaskChange, notified };
  });
  if (change) {
    publish(change.change);
    publishNotificationsChanged(change.notified);
  }
  return loadTaskView(db, user, taskId);
}

/**
 * Unit 3.21 (done rule reschedule-step.md 1, "the bell's due reminder follows
 * the new time"): a step moved to a later time is no longer due, so its
 * unread "Follow-up due" notifications are marked read (the job announces it
 * again at the new time, `due_notified_at` having been cleared by the
 * caller). Returns whose notifications changed.
 */
async function retireStepDueNotificationsInTx(tx: Tx, taskId: string, now: Date): Promise<string[]> {
  const read = await tx
    .update(notifications)
    .set({ readAt: now, updatedAt: now })
    .where(and(eq(notifications.taskId, taskId), eq(notifications.kind, "step_due"), isNull(notifications.readAt)))
    .returning({ userId: notifications.userId });
  return [...new Set(read.map((r) => r.userId))];
}

/** What Reschedule returns: the task as it is now, and what happened to the rest of its follow-up. */
export interface RescheduleResult {
  task: TaskView;
  /** False when the picked time was the one it already had (nothing written). */
  changed: boolean;
  /** "The steps after it move 2 days later too, …" (a follow-up step with steps after it), else null. */
  followUpLine: string | null;
}

/**
 * Unit 3.21 (done rules reschedule-step.md 1 to 3): moves an open task or
 * follow-up step to a day and time picked in US Eastern (`parseRescheduleInput`:
 * a real time, still ahead, within a year). Who: the task's owner or an admin
 * (tasks.md rule 1), on a lead they can see now (the lead's permissions:
 * a rep moves only steps on their own or unassigned leads), not in Trash.
 *
 * One transaction, under the lead's lock then the task's: the due time
 * changes, a follow-up step's track counts the steps after it from the new
 * date (`followUpStepMovedInTx`), its due reminder is reset to the new time
 * (`due_notified_at` cleared, the old unread "Follow-up due" marked read), and
 * one timeline row by the person says "<task> moved from <when> to <when>"
 * (Eastern), with the line about the rest of the track. Only the due time
 * moves: not the step's place in the sequence, its type, owner or note, the
 * steps already done, how the track ends, or Settings' default times.
 */
export async function rescheduleTask(taskId: string, input: unknown): Promise<RescheduleResult> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date();
  const parsed = parseRescheduleInput(input, now);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const dueAt = parsed.dueAt;
  const result = await db.transaction(async (tx) => {
    const { lead, task } = await lockTask(tx, user, taskId);
    // The lead's permissions, now: a task's owner whose lead has since gone to another rep can't move it.
    if (!canViewLead(user, lead.assignedRepId)) throw new NotFoundError("That task no longer exists or isn't yours to see.");
    if (task.status !== "open") throw new ConflictError("Only open tasks can be rescheduled.");
    if (task.dueAt.getTime() === dueAt.getTime()) return { change: null, notified: [] as string[], line: null };
    const moved = await followUpStepMovedInTx(tx, { lead, task, from: task.dueAt, to: dueAt });
    // Steps and (unit 3.27) default next steps are announced when due: their reminder follows the new time.
    const announced = Boolean(task.trackId || task.defaultStep);
    await tx
      .update(tasks)
      .set({ dueAt, ...(announced ? { dueNotifiedAt: null } : {}), updatedAt: now })
      .where(eq(tasks.id, task.id));
    const notified = announced ? await retireStepDueNotificationsInTx(tx, task.id, now) : [];
    await writeHistory(tx, lead, user, "task_edited", withNote([rescheduledLine(task.title, task.dueAt, dueAt), moved?.line ?? null]));
    await auditTaskInTx(tx, user, "task.rescheduled", lead, task, {
      before: { dueAt: task.dueAt },
      after: { dueAt },
      ...(moved?.line ? { details: { followUp: moved.line } } : {}),
    });
    const change = { leadId: lead.id, leadAssignedRepId: lead.assignedRepId, ownerIds: task.ownerId ? [task.ownerId] : [] } satisfies TaskChange;
    return { change, notified, line: moved?.line ?? null };
  });
  if (result.change) {
    publish(result.change);
    publishNotificationsChanged(result.notified);
  }
  return { task: await loadTaskView(db, user, taskId), changed: result.change !== null, followUpLine: result.line };
}

/**
 * Marks an open task done (rule 2): who and when are kept on the task, and
 * the timeline says "Task completed by Sehar: Call back (due Dec 24, 2026 at
 * 11:00 AM ET)", dated when it was completed. Allowed on a do-not-call,
 * paused or trashed lead (rule 4 only stops calling and emailing from it).
 */
export async function completeTask(taskId: string): Promise<TaskView> {
  const user = await requireUser();
  const db = await getDb();
  const change = await db.transaction(async (tx) => {
    const { lead, task } = await lockTask(tx, user, taskId, { allowTrashed: true });
    await assertNotSendStep(tx, task);
    return completeTaskInTx(tx, user, lead, task);
  });
  publish(change.change);
  await publishFollowUpAfterTask(db, change.change.leadId, change.followUp);
  return loadTaskView(db, user, taskId);
}

/** R05 (Run 3): why a step that is done by sending can't be completed by hand. */
export const SEND_STEP_COMPLETE_MESSAGE =
  "This step is done by sending its email from the CRM (Write email), so it can't be completed by hand: only a sent email counts.";
export const INVITE_STEP_COMPLETE_MESSAGE =
  "This step is the meeting's invitation: it is done by sending the calendar invite (Prepare invite), so it can't be completed by hand.";

/**
 * R05 (Run 3): "only a confirmed matching action counts as sent". An open
 * follow-up step that is an email to send (an email request, the meeting's
 * emails, the missed meeting's) is done only by sending it, and the meeting's
 * invite only by the calendar invite; Complete (a person's hand) would record
 * a send that never happened. Call-and-email steps (nurture check-ins, the
 * morning-of call) and calls keep Complete.
 */
async function assertNotSendStep(tx: Tx, task: typeof tasks.$inferSelect): Promise<void> {
  if (!task.trackId || task.trackStep === null || task.status !== "open") return;
  const [track] = await tx.select({ kind: leadTracks.kind, variant: leadTracks.variant }).from(leadTracks).where(eq(leadTracks.id, task.trackId)).limit(1);
  if (!track) return;
  if (isInviteStep(track.kind, task.trackStep)) throw new ConflictError(INVITE_STEP_COMPLETE_MESSAGE);
  const step = trackStep(track.kind as TrackKind, track.variant as TrackVariant, task.trackStep);
  if (step?.action === "email") throw new ConflictError(SEND_STEP_COMPLETE_MESSAGE);
}

/**
 * Marks a task done inside a transaction that has locked the lead and then
 * the task, and checked the person may manage it (`completeTask`, and unit
 * 3.7a-2's email sent from a follow-up step, src/server/step-email.ts).
 * Writes "Task completed by …" (with `extraLine` under it, e.g. "Done by
 * sending the email …", dated `createdAt` when given) and lets the follow-up
 * engine set the next step (`why` in its row, default "completed by …").
 */
export async function completeTaskInTx(
  tx: Tx,
  user: CurrentUser,
  lead: LeadRow,
  task: typeof tasks.$inferSelect,
  { extraLine, why, createdAt }: { extraLine?: string; why?: string; createdAt?: SQL<Date> } = {},
): Promise<{ change: TaskChange; followUp: FollowUpResult | null }> {
  if (task.status === "done") throw new ConflictError("This task is already completed.");
  if (task.status === "cancelled") throw new ConflictError("This task was cancelled, so it can't be completed.");
  const now = new Date();
  await tx.update(tasks).set({ status: "done", completedAt: now, completedById: user.id, updatedAt: now }).where(eq(tasks.id, task.id));
  await writeHistory(tx, lead, user, "task_completed", withNote([describeTaskForTimeline(task), extraLine ?? null]), createdAt);
  await auditTaskInTx(tx, user, "task.completed", lead, task, {
    before: { status: task.status, completedAt: null },
    after: { status: "done", completedAt: now },
    ...(extraLine ? { details: { how: extraLine } } : {}),
  });
  // Unit 3.7a-1 (done rule follow-up.md 1): the open step of a follow-up track
  // was done, so the engine sets the next step, or ends the track and moves
  // the lead itself (its own row, by the CRM). The task write itself still
  // changes nothing on the lead.
  const followUp = await followUpStepCompletedInTx(tx, { lead, task, by: user, why });
  const change = { leadId: lead.id, leadAssignedRepId: lead.assignedRepId, ownerIds: task.ownerId ? [task.ownerId] : [] } satisfies TaskChange;
  return { change, followUp };
}

/** Publishes what the follow-up engine did after a task write (logged if it can't; the write is saved). */
export async function publishFollowUpAfterTask(db: Database, leadId: string, followUp: FollowUpResult | null): Promise<void> {
  try {
    await publishFollowUp(db, leadId, followUp, { publishMove: true });
  } catch (error) {
    console.error(`The follow-up on lead ${leadId} was saved but couldn't be published live.`, error);
  }
}

/** Opens a completed task again ("Reopened: …" on the timeline). Not a cancelled one, nor an outreach task on a do-not-call lead. */
export async function reopenTask(taskId: string): Promise<TaskView> {
  const user = await requireUser();
  const db = await getDb();
  const change = await db.transaction(async (tx) => {
    const { lead, task } = await lockTask(tx, user, taskId);
    if (task.status === "open") throw new ConflictError("This task is already open.");
    if (task.status === "cancelled") throw new ConflictError("A cancelled task can't be reopened. Add a new task instead.");
    // Unit 3.7a-1: a follow-up step is done once its track has moved on; reopening it would leave two open steps.
    if (task.trackId) throw new ConflictError(FOLLOW_UP_REOPEN_MESSAGE);
    // Unit 3.27: nor a default next step: the next outcome has completed it, or set another.
    if (task.defaultStep) throw new ConflictError(DEFAULT_STEP_REOPEN_MESSAGE);
    if (lead.doNotCall && isOutreachTaskType(task.type as TaskType)) throw new InvalidInputError(DO_NOT_CALL_TASK_MESSAGE);
    await tx
      .update(tasks)
      .set({ status: "open", completedAt: null, completedById: null, updatedAt: new Date() })
      .where(eq(tasks.id, task.id));
    await writeHistory(tx, lead, user, "task_edited", `Reopened: ${describeTaskForTimeline(task)}`);
    await auditTaskInTx(tx, user, "task.reopened", lead, task, {
      before: { status: task.status, completedAt: task.completedAt },
      after: { status: "open", completedAt: null },
    });
    return { leadId: lead.id, leadAssignedRepId: lead.assignedRepId, ownerIds: task.ownerId ? [task.ownerId] : [] } satisfies TaskChange;
  });
  publish(change);
  return loadTaskView(db, user, taskId);
}

/**
 * Deletes a task (any status). Its row goes; the timeline keeps "Task
 * deleted by Sehar: Call back (due …)". Allowed on a trashed lead too.
 * Unit 3.21: a follow-up step only by an admin (`canDeleteTask`).
 */
export async function deleteTask(taskId: string): Promise<{ id: string; leadId: string }> {
  const user = await requireUser();
  const db = await getDb();
  const change = await db.transaction(async (tx) => {
    const { lead, task } = await lockTask(tx, user, taskId, { allowTrashed: true });
    // Unit 3.21 (done rule reschedule-step.md 3): a rep can't delete a follow-up step; an admin can.
    if (!canDeleteTask(user, task)) throw new ForbiddenError(task.defaultStep ? DEFAULT_STEP_DELETE_MESSAGE : FOLLOW_UP_DELETE_MESSAGE);
    await tx.delete(tasks).where(eq(tasks.id, task.id));
    await writeHistory(tx, lead, user, "task_deleted", describeTaskForTimeline(task));
    // Unit 6.3: a permanent delete keeps the whole row as `before`.
    await auditTaskInTx(tx, user, "task.deleted", lead, task, { before: { ...task } });
    // Unit 3.7a-1: deleting a track's open step stops the track (a row says so).
    const followUp = await followUpStepDeletedInTx(tx, { lead, task, by: user });
    const change = { leadId: lead.id, leadAssignedRepId: lead.assignedRepId, ownerIds: task.ownerId ? [task.ownerId] : [] } satisfies TaskChange;
    return { change, followUp };
  });
  publish(change.change);
  await publishFollowUpAfterTask(db, change.change.leadId, change.followUp);
  return { id: taskId, leadId: change.change.leadId };
}

/** Publishes the change a task write made inside someone else's transaction (after its commit). */
export function publishTaskChange(change: TaskChange): void {
  publish(change);
}
