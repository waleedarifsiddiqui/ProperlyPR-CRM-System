import { and, asc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { leadStatusHistory, leads, tasks, users } from "@/db/schema";
import {
  CANCEL_REASON_TRASHED,
  DEFAULT_STEPS,
  defaultStepDueAt,
  defaultStepForOutcome,
  type DefaultStepKind,
} from "@/lib/default-steps";
import type { FollowUpTimes } from "@/lib/follow-up";
import { CRM_ACTOR_LABEL } from "@/lib/outreach-removals";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { describeTaskForTimeline } from "@/lib/tasks";
import { auditTaskInTx } from "./audit-lead";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Unit 3.27 (done rules `docs/done/next-step-always.md` 1 to 4; the rules
 * themselves are src/lib/default-steps.ts): the lead's default next step
 * after Interested or Not connected, which start no follow-up track.
 *
 * Called only by the follow-up engine (`followUpAfterChangeInTx`,
 * src/server/follow-up.ts), inside the transaction of the change and under
 * its lock on the lead, after the engine has stopped, started or moved the
 * track, so the task can never disagree with the lead:
 *  - a logged outcome (a person's status change, note or not, except Undo;
 *    or a JustCall disposition that changed the status) completes every open
 *    default step ("completed by: outcome No answer"; "completed by: meeting
 *    booked"), except one of the kind this outcome sets, which stays; then
 *    Interested or Not connected sets its own if none is open;
 *  - the status moved to Meeting booked any other way (Instantly) completes
 *    them too: booking a meeting completes it (rule 1);
 *  - Trash cancels them (as it stops a track); Do not call cancels them in
 *    `cancelOutreachTasksInTx` (they are Call back tasks, rule 4);
 *  - a new rep takes them over, as a step follows the lead.
 *
 * A default step is a plain task with `tasks.defaultStep` set (no track), so
 * Run 2's obligation (src/server/obligation.ts) reads it as a follow-up call,
 * Today and the bell list it, and Reschedule, Edit and Complete work on it as
 * on any task. Its owner: the lead's rep (a rep can only log an outcome on
 * their own or an unassigned lead, so that is the rep who logged it; an
 * admin logging for a rep's lead sets it for that rep, who makes the call);
 * on an unassigned lead, the person who logged it. Every row here is the
 * CRM's own ("CRM (automatic)", source `crm`), dated just after the change.
 */

type LeadRow = typeof leads.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;

/** What the engine's run shares with this file (src/server/follow-up.ts `Run` has these). */
export interface DefaultStepRun {
  tx: Tx;
  times: FollowUpTimes;
  now: Date;
  rowOffsetMs: number;
  ownerIds: Set<string>;
  wroteRow: boolean;
}

/** The lead's open default steps, locked (oldest first). */
async function openDefaultSteps(tx: Tx, leadId: string): Promise<TaskRow[]> {
  return tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.leadId, leadId), eq(tasks.status, "open"), isNotNull(tasks.defaultStep)))
    .orderBy(asc(tasks.createdAt), asc(tasks.id))
    .for("update");
}

async function writeRow(
  run: DefaultStepRun,
  lead: LeadRow,
  kind: "task_created" | "task_completed" | "task_cancelled",
  note: string,
): Promise<void> {
  const offset = `${run.rowOffsetMs++} milliseconds`;
  await run.tx.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind,
    fromStatus: lead.status,
    toStatus: lead.status,
    source: "crm",
    changedById: null,
    actorLabel: CRM_ACTOR_LABEL,
    note,
    createdAt: sql<Date>`now() + ${offset}::interval` as SQL<Date>,
  });
  run.wroteRow = true;
}

/** Marks open default steps done, one row each ("Completed by: outcome No answer."). */
async function completeSteps(run: DefaultStepRun, lead: LeadRow, steps: TaskRow[], why: string, byUserId: string | null): Promise<void> {
  for (const step of steps) {
    await run.tx
      .update(tasks)
      .set({ status: "done", completedAt: run.now, completedById: byUserId, updatedAt: run.now })
      .where(eq(tasks.id, step.id));
    if (step.ownerId) run.ownerIds.add(step.ownerId);
    await writeRow(run, lead, "task_completed", `${describeTaskForTimeline(step)}\nCompleted by: ${why}.`);
    // Unit 6.3: the CRM completed the default step (the person's outcome is the lead's own row).
    await auditTaskInTx(run.tx, { system: "follow_up" }, "task.completed", lead, step, {
      before: { status: "open" },
      after: { status: "done", completedAt: run.now },
      details: { defaultStep: step.defaultStep, why },
    });
  }
}

/** Sets the lead's default step of this kind, for the lead's rep (or the person who logged it). */
async function createStep(run: DefaultStepRun, lead: LeadRow, kind: DefaultStepKind, at: Date, fallbackOwnerId: string | null): Promise<void> {
  const def = DEFAULT_STEPS[kind];
  const ownerId = lead.assignedRepId ?? fallbackOwnerId;
  const dueAt = defaultStepDueAt(kind, at, run.times, run.now);
  const [created] = await run.tx.insert(tasks).values({
    leadId: lead.id,
    organizationId: lead.organizationId,
    ownerId,
    // Made by the CRM for the lead's rep, as a follow-up step is: nobody "gave" it to them.
    createdById: null,
    assignedById: null,
    assignedAt: sql<Date>`now()`,
    type: def.taskType,
    title: def.title,
    note: def.note,
    dueAt,
    status: "open",
    defaultStep: kind,
  }).returning({ id: tasks.id });
  if (ownerId) run.ownerIds.add(ownerId);
  await auditTaskInTx(run.tx, { system: "follow_up" }, "task.created", lead, { id: created.id, title: def.title }, {
    after: { type: def.taskType, title: def.title, dueAt, ownerId, defaultStep: kind },
  });
  const [owner] = ownerId
    ? await run.tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, ownerId)).limit(1)
    : [];
  const forWhom = owner ? `, for ${displayName(owner)}` : "";
  const after = kind === "interested" ? "Interested" : "Not connected";
  await writeRow(run, lead, "task_created", `${describeTaskForTimeline({ title: def.title, dueAt })}\nThe lead's next step after ${after}${forWhom}.`);
}

/**
 * A logged outcome (rules 1 and 2): completes the open default steps ("by:
 * outcome <status>", or "meeting booked") except one of the kind the outcome
 * sets, then sets that kind's step if none is open. `status` is the status
 * logged (before the engine moved the lead, e.g. Not interested to Nurture);
 * `wrongNumber`: JustCall's wrong-number disposition, which sets none.
 */
export async function defaultStepsAfterOutcomeInTx(
  run: DefaultStepRun,
  lead: LeadRow,
  input: { status: LeadStatus; at: Date; byUserId: string | null; wrongNumber?: boolean; fallbackOwnerId: string | null },
): Promise<void> {
  const kind = defaultStepForOutcome(input.status, { wrongNumber: input.wrongNumber });
  const open = await openDefaultSteps(run.tx, lead.id);
  // The same outcome logged again while its step is open: it stays, and nothing new is set.
  const keep = kind ? open.find((t) => t.defaultStep === kind) : undefined;
  const why = input.status === "meeting_booked" ? "meeting booked" : `outcome ${statusLabel(input.status)}`;
  await completeSteps(
    run,
    lead,
    open.filter((t) => t !== keep),
    why,
    input.byUserId,
  );
  if (kind && !keep) await createStep(run, lead, kind, input.at, input.fallbackOwnerId);
}

/** The status moved to Meeting booked without a logged outcome (Instantly): booking a meeting completes them (rule 1). */
export async function completeDefaultStepsForMeetingInTx(run: DefaultStepRun, lead: LeadRow, byUserId: string | null): Promise<void> {
  const open = await openDefaultSteps(run.tx, lead.id);
  await completeSteps(run, lead, open, "meeting booked", byUserId);
}

/** The lead went to Trash (rule 4): its open default steps are cancelled, with one row. */
export async function cancelDefaultStepsForTrashInTx(run: DefaultStepRun, lead: LeadRow): Promise<void> {
  const open = await openDefaultSteps(run.tx, lead.id);
  if (!open.length) return;
  for (const step of open) {
    await run.tx
      .update(tasks)
      .set({ status: "cancelled", cancelledAt: run.now, cancelReason: CANCEL_REASON_TRASHED, updatedAt: run.now })
      .where(eq(tasks.id, step.id));
    if (step.ownerId) run.ownerIds.add(step.ownerId);
    await auditTaskInTx(run.tx, { system: "follow_up" }, "task.cancelled", lead, step, {
      before: { status: "open" },
      after: { status: "cancelled", cancelReason: CANCEL_REASON_TRASHED },
    });
  }
  await writeRow(
    run,
    lead,
    "task_cancelled",
    [`Cancelled the lead's next step: the lead was moved to Trash`, ...open.map((t) => describeTaskForTimeline(t))].join("\n"),
  );
}

/** A new rep (rule 1's "owned by the rep"): the open default steps follow the lead, as its open step does. */
export async function moveDefaultStepsToRepInTx(run: DefaultStepRun, lead: LeadRow, actorUserId: string | null): Promise<void> {
  if (!lead.assignedRepId) return;
  const open = await openDefaultSteps(run.tx, lead.id);
  for (const step of open) {
    if (step.ownerId === lead.assignedRepId) continue;
    await run.tx
      .update(tasks)
      .set({ ownerId: lead.assignedRepId, assignedById: actorUserId, assignedAt: sql<Date>`now()`, updatedAt: run.now })
      .where(eq(tasks.id, step.id));
    await auditTaskInTx(run.tx, { system: "follow_up" }, "task.edited", lead, step, {
      before: { ownerId: step.ownerId },
      after: { ownerId: lead.assignedRepId },
      details: { why: "the lead has a new rep" },
    });
    if (step.ownerId) run.ownerIds.add(step.ownerId);
    run.ownerIds.add(lead.assignedRepId);
  }
}
