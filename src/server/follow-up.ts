import { and, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { followUpSettings, leadStatusHistory, leadTracks, leads, meetings, organizations, tasks, users } from "@/db/schema";
import {
  decideOutcome,
  DEFAULT_FOLLOW_UP_TIMES,
  inviteDeadlineLine,
  meetingAhead,
  meetingReminderPassed,
  missedCallAlreadyCounted,
  outcomeClass,
  parseFollowUpTimes,
  rescheduleFollowUpLine,
  rescheduleShift,
  stepDueAt,
  stepNote,
  TRACK_LABELS,
  TRACK_STOP_STATUSES,
  trackDayOne,
  trackEndStatus,
  trackForOutcome,
  trackStartedLine,
  trackStep,
  type FollowUpTimes,
  type TrackKind,
  type TrackVariant,
} from "@/lib/follow-up";
import type { ChangeEntry } from "@/lib/lead-types";
import { CRM_ACTOR_LABEL } from "@/lib/outreach-removals";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { describeTaskForTimeline } from "@/lib/tasks";
import { formatEasternMoment } from "@/lib/time";
import { REPLIED_END_REASON, replierName, RESUME_FIRST_MESSAGE } from "@/lib/track-pause";
import { requireAdmin, type CurrentUser } from "./auth";
import {
  cancelDefaultStepsForTrashInTx,
  completeDefaultStepsForMeetingInTx,
  defaultStepsAfterOutcomeInTx,
  moveDefaultStepsToRepInTx,
} from "./default-steps";
import { audit, auditDiff } from "./audit";
import { auditTaskInTx } from "./audit-lead";
import { ConflictError, InvalidInputError } from "./errors";
import { publishLeadChange, publishNotificationsChanged, publishTaskChanged } from "./events";
import { displayName, loadSummary } from "./lead-summary";
import type { Tx } from "./leads";
import { resumeForCompletedStepInTx } from "./track-pause";
import { webhookLeadChangedInTx } from "./webhooks";
import { runWorkflowRulesInTx } from "./workflow-rules";
import { isReopen } from "@/lib/workflow-rules";
// Unit 8.4: the fixed clock.
import { now as clockNow } from "@/lib/clock";

/**
 * The follow-up engine (unit 3.7a-1; done rules `docs/done/follow-up.md` 1,
 * 2, 3, 4 and 6; the rules themselves are src/lib/follow-up.ts). It runs
 * inside the transaction of the change that triggers it, under that change's
 * lock on the lead, so a track can never disagree with the lead:
 *
 *  - `followUpAfterChangeInTx`, from `applyLeadChangeInTx` (leads.ts), the one
 *    path every lead change takes: a logged outcome (unit 3.7e, rule 1a: any
 *    person's status change, note or not, except Undo; or a JustCall
 *    disposition; the caller passes `outcome`) starts, advances or replaces
 *    the track; a yes, do not call, Closed for now or Trash, by any path,
 *    stops it; a new rep takes over the open step. Unit 3.7c: Meeting booked
 *    and Missed meeting logged as an outcome replace the track with their own
 *    (track 2); set any other way (Instantly, Undo) they stop it.
 *  - `followUpStepCompletedInTx` and `followUpStepDeletedInTx`, from
 *    `completeTask` and `deleteTask` (tasks.ts): completing the open step by
 *    hand sets the next one (as if the call went unanswered; an email step is
 *    done by sending it); deleting it stops the track.
 *  - `followUpStepMovedInTx`, from `rescheduleTask` and `updateTask`
 *    (tasks.ts; unit 3.21): a person moved the open step, so the steps after
 *    it are counted from its new date (`lead_tracks.shift_days`).
 *  - unit 3.27, in `followUpAfterChangeInTx` after the track: the lead's
 *    default next step after Interested or Not connected, which start no
 *    track (src/server/default-steps.ts): any logged outcome or booked
 *    meeting completes an open one, Trash cancels it, a new rep takes it.
 *
 * Steps are tasks (`tasks.trackId`), owned by the lead's rep (or, with no rep,
 * by the person whose outcome started it, or JustCall's agent). Everything
 * the engine writes on the timeline is its own row by "CRM (automatic)"
 * (`track_started`, `track_step`, `track_ended`, `source` `crm`): it logs
 * nothing on the rep's behalf (rule 6). When a track ends it moves the lead
 * to Nurture or Closed for now itself, in that row (rule 3); the Meeting
 * booked track moves it nowhere (the rep logs how the meeting went).
 *
 * Nothing here runs on a timer: each step is created when the step before it
 * is logged, so the in-app scheduler (unit 5.4) isn't needed.
 *
 * Unit 5.5a (stop on reply, done rule cadences.md 2): a track can be
 * `paused` after the lead replied by email (src/server/track-pause.ts). It is
 * still the lead's track here (`activeTrack` returns it): a stop stops it, a
 * new rep takes its step, deleting its step stops it. A logged outcome ends
 * the pause as "End the track" does (`applyOutcome`: the paused track ends
 * with the reason "replied" and the outcome's track starts, or a yes stops
 * it); completing its step by hand resumes it and moves on; moving its step
 * is refused until it is resumed.
 */

type LeadRow = typeof leads.$inferSelect;
type TrackRow = typeof leadTracks.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;
type HistoryRow = typeof leadStatusHistory.$inferSelect;
type Reader = Database | Tx;

/** A call outcome being logged on the lead (rule 1). */
export interface OutcomeLog {
  /** When: the JustCall call's start, or now for an outcome logged in the CRM. */
  at: Date;
  /** Who logged it (the person, or JustCall's agent when known). */
  byUserId: string | null;
  /**
   * Unit 3.27: JustCall's wrong-number disposition ("Wrong / Bad Number"),
   * which lands on Not connected with a Review item: it sets no default next
   * step (next-step-always.md rule 2, "Wrong number stays as it is").
   */
  wrongNumber?: boolean;
}

/** What the engine changed, for publishing after the commit. */
export interface FollowUpResult {
  /** Owners of steps that were added, done, cancelled or moved (their bells recount). */
  ownerIds: string[];
  /** The engine's own row that moved the lead's status (end of a track, Not interested → Nurture), if any. */
  moveRow: HistoryRow | null;
  /**
   * Unit 6.1: people the workflow rules notified for a move this engine made on its own (a step completed,
   * an invite sent), outside a lead change. `publishFollowUp` publishes `notification.changed` for them;
   * owners of tasks the rules made are in `ownerIds`.
   */
  notified?: string[];
}

/**
 * R06: why a track stopped when its lead was marked do not call (`lead_tracks.end_reason`, and the
 * timeline row "… follow-up stopped: contact stopped (marked do not call).").
 */
export const CONTACT_STOPPED_REASON = "contact stopped (marked do not call)";

/**
 * Unit 4.1b: the end reason (`lead_tracks.end_reason`, and the `track_ended`
 * row, "No answer follow-up stopped: the deal was won.") when a lead moves to
 * Won.
 */
export const WON_REASON = "the deal was won";

/** `tasks.cancelReason` for steps a stopped or replaced track cancelled. */
export const CANCEL_REASON_TRACK_STOPPED = "follow_up_stopped";
export const CANCEL_REASON_TRACK_REPLACED = "follow_up_replaced";
/** R04 (Run 3): the meeting started before its invite step was done (`recordMissedInvitationInTx`). */
export const CANCEL_REASON_INVITE_MISSED = "invite_missed";

/** The follow-up times admins set on Settings, or the defaults. */
export async function loadFollowUpTimes(reader: Reader): Promise<FollowUpTimes> {
  const [row] = await reader.select().from(followUpSettings).where(eq(followUpSettings.id, "default")).limit(1);
  return row ? { firstSlotMinutes: row.firstSlotMinutes, secondSlotMinutes: row.secondSlotMinutes } : { ...DEFAULT_FOLLOW_UP_TIMES };
}

/** One engine run: the transaction, the times, and what it has done so far. */
interface Run {
  tx: Tx;
  times: FollowUpTimes;
  now: Date;
  /** Rows are dated just after the change that triggered them, in the order written. */
  rowOffsetMs: number;
  /** Who owns a new step when the lead has no rep. */
  fallbackOwnerId: string | null;
  ownerIds: Set<string>;
  moveRow: HistoryRow | null;
  /** Unit 6.1: people the workflow rules notified (standalone runs only, `rulesForMove`). */
  notified: Set<string>;
  /** The engine wrote a timeline row (a track started, moved, ended or stopped), even with no step owner to tell. */
  wroteRow: boolean;
}

async function startRun(tx: Tx, fallbackOwnerId: string | null): Promise<Run> {
  return {
    tx,
    times: await loadFollowUpTimes(tx),
    // Unit 8.4: the fixed clock (src/lib/clock.ts): the real time outside tests.
    now: clockNow(),
    rowOffsetMs: 3,
    fallbackOwnerId,
    ownerIds: new Set(),
    moveRow: null,
    notified: new Set(),
    wroteRow: false,
  };
}

function resultOf(run: Run): FollowUpResult {
  return { ownerIds: [...run.ownerIds], moveRow: run.moveRow, ...(run.notified.size ? { notified: [...run.notified] } : {}) };
}

/**
 * Unit 6.1 (done rules platform.md 1 and 3): a run that wasn't started by a
 * lead change (a step completed by hand or by its email, an invite sent, a
 * step deleted, a missed invitation) and moved the lead's status (the end of
 * a track: Nurture, Closed for now) runs the workflow rules for that move,
 * keyed by the engine's own row, as `applyLeadChangeInTx` does for a change.
 * Runs started by a change (`followUpAfterChangeInTx`) don't call this: the
 * change runs the rules once for itself and this move together.
 */
async function rulesForMove(run: Run, lead: Pick<LeadRow, "id" | "assignedRepId">): Promise<void> {
  const row = run.moveRow;
  if (!row || row.fromStatus === null || row.fromStatus === row.toStatus) return;
  const workflow = await runWorkflowRulesInTx(run.tx, {
    leadId: lead.id,
    historyId: row.id,
    at: row.createdAt,
    facts: {
      statusesEntered: [row.toStatus],
      repBefore: lead.assignedRepId,
      repAfter: lead.assignedRepId,
      reopened: isReopen(row.fromStatus, row.toStatus),
    },
  });
  if (!workflow) return;
  for (const id of workflow.taskOwnerIds) run.ownerIds.add(id);
  for (const id of workflow.notified) run.notified.add(id);
}

/** The lead's running track: active, or (unit 5.5a) paused after a reply. At most one (`lead_tracks_one_active`). */
async function activeTrack(tx: Tx, leadId: string): Promise<TrackRow | null> {
  const [track] = await tx
    .select()
    .from(leadTracks)
    .where(and(eq(leadTracks.leadId, leadId), inArray(leadTracks.status, ["active", "paused"])))
    .for("update")
    .limit(1);
  return track ?? null;
}

async function openStep(tx: Tx, trackId: string): Promise<TaskRow | null> {
  const [step] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.trackId, trackId), eq(tasks.status, "open")))
    .orderBy(desc(tasks.createdAt))
    .for("update")
    .limit(1);
  return step ?? null;
}

async function leadNow(tx: Tx, leadId: string): Promise<LeadRow> {
  const [lead] = await tx.select().from(leads).where(eq(leads.id, leadId)).limit(1);
  return lead;
}

/** One of the engine's timeline rows; a row that changes the status is the one published live. */
async function writeRow(
  run: Run,
  lead: LeadRow,
  kind: "track_started" | "track_step" | "track_ended",
  fromStatus: LeadStatus,
  note: string,
): Promise<void> {
  const offset = `${run.rowOffsetMs++} milliseconds`;
  const [row] = await run.tx
    .insert(leadStatusHistory)
    .values({
      leadId: lead.id,
      kind,
      fromStatus,
      toStatus: lead.status,
      source: "crm",
      changedById: null,
      actorLabel: CRM_ACTOR_LABEL,
      note,
      createdAt: sql<Date>`now() + ${offset}::interval` as SQL<Date>,
    })
    .returning();
  run.wroteRow = true;
  if (fromStatus !== lead.status) run.moveRow = row;
  // Unit 6.3 (done rule platform.md 7): the follow-up engine's own change, by `system:follow_up`; a row
  // that moved the lead is a status change.
  const [org] = await run.tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, lead.organizationId)).limit(1);
  await audit(run.tx, {
    actor: FOLLOW_UP_AUDIT_ACTOR,
    action: fromStatus !== lead.status ? "lead.status_changed" : "lead.follow_up",
    target: { type: "lead", id: lead.id, label: org?.name ?? "" },
    before: fromStatus !== lead.status ? { status: fromStatus } : null,
    after: fromStatus !== lead.status ? { status: lead.status } : null,
    details: { organizationId: lead.organizationId, timelineEntryId: row.id, kind, note },
  });
}

/** Moves the lead (as the CRM) to a status; the caller writes the row that says so. */
async function moveStatus(run: Run, lead: LeadRow, to: LeadStatus): Promise<void> {
  if (lead.status === to) return;
  const from = lead.status;
  await run.tx
    .update(leads)
    .set({ status: to, version: sql`${leads.version} + 1`, updatedAt: new Date() })
    .where(eq(leads.id, lead.id));
  lead.status = to;
  lead.version += 1;
  // Unit 6.2 (done rule platform.md 6): the CRM's own move is a status change for the webhooks too.
  await webhookLeadChangedInTx(run.tx, "lead.status_changed", lead.id, { previous_status: from, logs_outcome: false });
}

/** Adds the track's step as a task for the lead's rep. */
async function createStep(run: Run, lead: LeadRow, track: TrackRow): Promise<TaskRow> {
  const step = trackStep(track.kind, track.variant as TrackVariant, track.stepIndex);
  if (!step) throw new Error(`The ${track.kind} track has no step ${track.stepIndex}.`);
  const ctx = {
    dayOne: track.dayOne,
    times: run.times,
    lastAttemptAt: track.lastAttemptAt,
    // Unit 3.7c: also the meeting time, read when each step is set (so a meeting moved by editing the agreed time is followed).
    agreedTime: lead.agreedTime,
    now: run.now,
    // Unit 3.7c: Missed meeting's "After 15 min" counts from when the track started.
    startedAt: track.createdAt,
    // Unit 3.21 (done rule reschedule-step.md 2): a step moved by a person moves the steps after it.
    shiftDays: track.shiftDays,
    shiftMinutes: track.shiftMinutes,
  };
  const ownerId = lead.assignedRepId ?? run.fallbackOwnerId;
  const [task] = await run.tx
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: lead.organizationId,
      ownerId,
      // Made by the CRM, for the lead's rep: nobody "gave" it to them (the bell counts it when it's due).
      createdById: null,
      assignedById: null,
      assignedAt: sql<Date>`now()`,
      type: step.taskType,
      title: step.title,
      note: stepNote(step, ctx),
      dueAt: stepDueAt(step, ctx),
      status: "open",
      trackId: track.id,
      trackStep: step.index,
    })
    .returning();
  if (ownerId) run.ownerIds.add(ownerId);
  // Unit 6.3: the step is a task the CRM made, by `system:follow_up`.
  await auditTaskInTx(run.tx, FOLLOW_UP_AUDIT_ACTOR, "task.created", lead, task, {
    after: { type: task.type, title: task.title, dueAt: task.dueAt, ownerId, trackStep: step.index },
    details: { track: track.kind },
  });
  return task;
}

/** Unit 6.3: who the audit log says made the follow-up engine's changes. */
const FOLLOW_UP_AUDIT_ACTOR = { system: "follow_up" } as const;

async function cancelStep(run: Run, step: TaskRow, reason: string): Promise<void> {
  await run.tx
    .update(tasks)
    .set({ status: "cancelled", cancelledAt: run.now, cancelReason: reason, updatedAt: run.now })
    .where(eq(tasks.id, step.id));
  if (step.ownerId) run.ownerIds.add(step.ownerId);
  await auditTaskInTx(run.tx, FOLLOW_UP_AUDIT_ACTOR, "task.cancelled", { id: step.leadId, organizationId: step.organizationId }, step, {
    before: { status: step.status },
    after: { status: "cancelled", cancelReason: reason },
  });
}

/** A new track on the lead, with its first step (rule 1). Not interested moves the lead to Nurture here. */
async function startTrack(run: Run, lead: LeadRow, kind: TrackKind, variant: TrackVariant, outcome: OutcomeLog): Promise<void> {
  const dayOne = trackDayOne(kind, outcome.at, lead.agreedTime, run.now);
  const [track] = await run.tx
    .insert(leadTracks)
    .values({
      leadId: lead.id,
      kind,
      variant,
      status: "active",
      dayOne,
      stepIndex: 0,
      lastAttemptAt: outcome.at,
      startedById: outcome.byUserId,
      // Unit 8.4: started on the engine's clock (the fixed test clock in tests; the same instant as the
      // database's own default otherwise), so "agreed after the follow-up started" reads the same everywhere.
      createdAt: run.now,
      updatedAt: run.now,
    })
    .returning();
  const step = await createStep(run, lead, track);
  const from = lead.status;
  // Not interested goes straight to Nurture ("Nurture, first check-in after 90 days").
  if (kind === "nurture") await moveStatus(run, lead, "nurture");
  await writeRow(
    run,
    lead,
    "track_started",
    from,
    [
      trackStartedLine(kind, dayOne, { meetingAt: meetingAhead({ agreedTime: lead.agreedTime, now: run.now }) }),
      `First step: ${describeTaskForTimeline(step)}.`,
      // R04 (Run 3): the 15-minute policy deadline stays in history beside the effective one (the meeting's start when sooner).
      kind === "meeting" ? inviteDeadlineLine(lead.agreedTime, run.now) : null,
      from !== lead.status ? `Moved to ${statusLabel(lead.status)}.` : null,
    ]
      .filter(Boolean)
      .join(" "),
  );
}

async function endTrack(run: Run, track: TrackRow, status: "finished" | "stopped" | "replaced", reason: string): Promise<void> {
  await run.tx
    .update(leadTracks)
    .set({ status, endedAt: run.now, endReason: reason, updatedAt: run.now })
    .where(eq(leadTracks.id, track.id));
}

/** Stops the track and cancels its open step, with a row saying why (rule 3). */
async function stopTrack(run: Run, lead: LeadRow, track: TrackRow, step: TaskRow | null, why: string): Promise<void> {
  if (step) await cancelStep(run, step, CANCEL_REASON_TRACK_STOPPED);
  await endTrack(run, track, "stopped", why);
  await writeRow(
    run,
    lead,
    "track_ended",
    lead.status,
    `${TRACK_LABELS[track.kind]} follow-up stopped: ${why}.${step ? ` Cancelled its open step: ${describeTaskForTimeline(step)}.` : ""}`,
  );
}

/** Another outcome replaces the track with its own (rule 3). */
async function replaceTrack(run: Run, lead: LeadRow, track: TrackRow, step: TaskRow | null, next: TrackKind): Promise<void> {
  if (step) await cancelStep(run, step, CANCEL_REASON_TRACK_REPLACED);
  const same = next === track.kind;
  await endTrack(run, track, "replaced", same ? "Started again by a new outcome" : `Replaced by the ${TRACK_LABELS[next]} follow-up`);
  await writeRow(
    run,
    lead,
    "track_ended",
    lead.status,
    `${TRACK_LABELS[track.kind]} follow-up ${same ? "starts again with the new outcome" : `replaced by the ${TRACK_LABELS[next]} follow-up`}.${
      step ? ` Cancelled its open step: ${describeTaskForTimeline(step)}.` : ""
    }`,
  );
}

/**
 * The open step is done (`why`: "No answer logged", "completed by Sehar"):
 * the next step is set, or, after the last one, the track finishes and the
 * lead moves to Nurture (and starts it) or Closed for now (rule 3). On the
 * nurture track the lead stays in Nurture whatever the call's outcome said.
 */
async function advance(
  run: Run,
  lead: LeadRow,
  track: TrackRow,
  step: TaskRow | null,
  at: Date,
  why: string,
  byUserId: string | null,
): Promise<void> {
  const current = trackStep(track.kind, track.variant as TrackVariant, track.stepIndex);
  const doneName = step?.title ?? current?.title ?? "The open step";
  if (step && step.status === "open") {
    await run.tx
      .update(tasks)
      .set({ status: "done", completedAt: run.now, completedById: byUserId, updatedAt: run.now })
      .where(eq(tasks.id, step.id));
    if (step.ownerId) run.ownerIds.add(step.ownerId);
    await auditTaskInTx(run.tx, FOLLOW_UP_AUDIT_ACTOR, "task.completed", lead, step, {
      before: { status: "open" },
      after: { status: "done", completedAt: run.now },
      details: { why },
    });
  }
  let nextIndex = track.stepIndex + 1;
  let next = trackStep(track.kind, track.variant as TrackVariant, nextIndex);
  // R04 (Run 3): a meeting reminder whose time has already passed is skipped, not created.
  const skipped: string[] = [];
  if (track.kind === "meeting") {
    while (next && meetingReminderPassed(next, { agreedTime: lead.agreedTime, now: run.now, times: run.times })) {
      skipped.push(next.name);
      nextIndex += 1;
      next = trackStep(track.kind, track.variant as TrackVariant, nextIndex);
    }
  }
  const skippedLine = skipped.length
    ? ` Skipped, as ${skipped.length === 1 ? "its time had" : "their times had"} already passed: ${skipped.join("; ")}.`
    : "";
  if (next) {
    const moved: TrackRow = { ...track, stepIndex: nextIndex, lastAttemptAt: at };
    await run.tx
      .update(leadTracks)
      .set({ stepIndex: nextIndex, lastAttemptAt: at, updatedAt: run.now })
      .where(eq(leadTracks.id, track.id));
    const created = await createStep(run, lead, moved);
    const from = lead.status;
    if (track.kind === "nurture") await moveStatus(run, lead, "nurture");
    await writeRow(
      run,
      lead,
      "track_step",
      from,
      `${doneName}: done (${why}).${skippedLine} Next: ${describeTaskForTimeline(created)}.${from !== lead.status ? " Moved back to Nurture." : ""}`,
    );
    return;
  }
  // The last step was done: the track ends and the CRM moves the lead itself.
  const end = trackEndStatus(track.kind);
  await endTrack(run, track, "finished", `Finished after ${doneName}`);
  const from = lead.status;
  if (end) await moveStatus(run, lead, end);
  await writeRow(
    run,
    lead,
    "track_ended",
    from,
    `${TRACK_LABELS[track.kind]} follow-up finished: ${doneName} done (${why}).${skippedLine}${end ? ` Moved to ${statusLabel(end)}.` : ""}`,
  );
  if (end === "nurture") await startTrack(run, lead, "nurture", null, { at, byUserId: null });
}

/**
 * The final No answer call logged twice (the CRM and JustCall, either order),
 * or another unanswered try the day the track finished: the lead stays (goes
 * back to) Closed for now, with the CRM's row, and no new track starts.
 */
async function alreadyCounted(run: Run, lead: LeadRow, before: LeadRow, outcome: OutcomeLog): Promise<boolean> {
  const [last] = await run.tx
    .select({ kind: leadTracks.kind, status: leadTracks.status, endedAt: leadTracks.endedAt })
    .from(leadTracks)
    .where(eq(leadTracks.leadId, lead.id))
    .orderBy(desc(leadTracks.createdAt))
    .limit(1);
  if (!missedCallAlreadyCounted(last ?? null, lead.status, before.status, outcome.at)) return false;
  const from = lead.status;
  await moveStatus(run, lead, "closed_for_now");
  if (from !== lead.status) {
    await writeRow(
      run,
      lead,
      "track_step",
      from,
      `${statusLabel(from)} logged on the day the No answer follow-up finished: it counts as that day's try, so no new follow-up starts. Moved back to Closed for now.`,
    );
  }
  return true;
}

/**
 * Unit 5.5a (done rule cadences.md 2): an outcome logged while the track is
 * paused after a reply, from End the track or any other path, ends the pause
 * the same way: the outcome is read as if no track were running, so its own
 * track starts (Nurture included) and the paused one ends with the reason
 * "replied"; a yes, Closed for now or Do not call stops it. An outcome that
 * starts nothing (New, Gatekeeper, ...) leaves it paused.
 */
async function applyOutcomeToPaused(
  run: Run,
  lead: LeadRow,
  track: TrackRow,
  step: TaskRow | null,
  outcome: OutcomeLog,
  newAgreedTime: boolean,
): Promise<void> {
  const logged = `${statusLabel(lead.status)} logged`;
  const replied = `${replierName(track.pausedBy)} replied`;
  if (outcomeClass(lead.status) === "stop") {
    await stopTrack(run, lead, track, step, `${logged} after ${replied}`);
    return;
  }
  const decision = decideOutcome(null, lead.status, outcome.at, { newAgreedTime });
  if (decision.type !== "start") return;
  if (step) await cancelStep(run, step, CANCEL_REASON_TRACK_REPLACED);
  await endTrack(run, track, "replaced", REPLIED_END_REASON);
  await writeRow(
    run,
    lead,
    "track_ended",
    lead.status,
    `${TRACK_LABELS[track.kind]} follow-up ended after ${replied}: ${logged}, so the ${TRACK_LABELS[decision.kind]} follow-up starts.${
      step ? ` Cancelled its paused step: ${describeTaskForTimeline(step)}.` : ""
    }`,
  );
  await startTrack(run, lead, decision.kind, decision.variant, outcome);
}

/** A logged outcome on the lead (rule 1; the decision is src/lib/follow-up.ts `decideOutcome`). */
async function applyOutcome(run: Run, lead: LeadRow, before: LeadRow, outcome: OutcomeLog): Promise<void> {
  const track = await activeTrack(run.tx, lead.id);
  const step = track ? await openStep(run.tx, track.id) : null;
  if (!track && (await alreadyCounted(run, lead, before, outcome))) return;
  // A callback logged with a new agreed time starts again even on its first step.
  const newAgreedTime = lead.agreedTime !== null && lead.agreedTime.getTime() !== (before.agreedTime?.getTime() ?? null);
  if (track?.status === "paused") {
    await applyOutcomeToPaused(run, lead, track, step, outcome, newAgreedTime);
    return;
  }
  const decision = decideOutcome(
    track ? { kind: track.kind, variant: track.variant as TrackVariant, stepIndex: track.stepIndex, stepDueAt: step?.dueAt ?? null } : null,
    lead.status,
    outcome.at,
    { newAgreedTime },
  );
  const logged = `${statusLabel(lead.status)} logged`;
  switch (decision.type) {
    case "none":
      return;
    case "stop":
      if (track) await stopTrack(run, lead, track, step, logged);
      return;
    case "start":
      if (track) await replaceTrack(run, lead, track, step, decision.kind);
      await startTrack(run, lead, decision.kind, decision.variant, outcome);
      return;
    case "advance":
      if (track) await advance(run, lead, track, step, outcome.at, logged, outcome.byUserId);
      return;
    case "keep": {
      if (!track) return;
      // Another try before the step's day: remembered for the next "new time of day".
      await run.tx.update(leadTracks).set({ lastAttemptAt: outcome.at, updatedAt: run.now }).where(eq(leadTracks.id, track.id));
      if (track.kind === "nurture" && lead.status !== "nurture") {
        const from = lead.status;
        await moveStatus(run, lead, "nurture");
        await writeRow(
          run,
          lead,
          "track_step",
          from,
          `Still in Nurture: ${step ? describeTaskForTimeline(step) : "the next check-in"} stays the next step. Moved back to Nurture.`,
        );
      }
      return;
    }
  }
}

/**
 * Why a change stops the track, or null (rule 3). Unit 3.7c: Meeting booked
 * or Missed meeting logged as an outcome doesn't just stop it: the outcome
 * starts that status's own track in its place (`applyOutcome`).
 */
function stopReason(before: LeadRow, after: LeadRow, outcomeLogged: boolean): string | null {
  if (!before.deletedAt && after.deletedAt) return "the lead was moved to Trash";
  // R06: the running track stops with the "Contact stopped" reason (its open step is cancelled with it).
  if (!before.doNotCall && after.doNotCall) return CONTACT_STOPPED_REASON;
  if (after.status !== before.status && TRACK_STOP_STATUSES.has(after.status)) {
    if (outcomeLogged && trackForOutcome(after.status)) return null;
    if (after.status === "won") return WON_REASON;
    return `the lead is now ${statusLabel(after.status)}`;
  }
  return null;
}

/**
 * Called by `applyLeadChangeInTx` after it has written the change and its
 * row, under the lead's lock. `before` is the lead as it was. Returns null
 * when there was nothing to do (most changes never read a track).
 */
export async function followUpAfterChangeInTx(
  tx: Tx,
  input: {
    leadId: string;
    before: LeadRow;
    /** A logged outcome (a person's status change, note or not, Undo aside; or a JustCall disposition), else undefined. */
    outcome?: OutcomeLog;
    /** The person who made the change (null for an integration): a step moved to a new rep is from them. */
    actorUserId: string | null;
    /**
     * Unit 3.27: the change wrote a status change row for the logged outcome
     * (`lead_status_history.logs_outcome`), not just a note with the status
     * it already had: only then does it complete or set a default next step.
     */
    statusLogged?: boolean;
  },
): Promise<FollowUpResult | null> {
  const lead = await leadNow(tx, input.leadId);
  const before = input.before;
  const stop = stopReason(before, lead, Boolean(input.outcome));
  const repChanged = lead.assignedRepId !== before.assignedRepId && lead.assignedRepId !== null;
  // Unit 3.27 (next-step-always.md 1): Meeting booked set without an outcome (Instantly) still completes the default step.
  const meetingNow = lead.status === "meeting_booked" && before.status !== "meeting_booked";
  if (!stop && !input.outcome && !repChanged && !meetingNow) return null;

  const run = await startRun(tx, input.outcome?.byUserId ?? input.actorUserId);
  // The status logged, before the engine moves the lead (Not interested goes to Nurture).
  const loggedStatus = lead.status;
  if (stop) {
    const track = await activeTrack(tx, lead.id);
    if (track) await stopTrack(run, lead, track, await openStep(tx, track.id), stop);
  } else if (input.outcome && !lead.doNotCall && !lead.deletedAt) {
    await applyOutcome(run, lead, before, input.outcome);
  }
  // Unit 3.27 (done rules next-step-always.md 1, 2 and 4): the default next step, after the track's rows.
  // Do not call cancels it with the lead's other outreach tasks (`cancelOutreachTasksInTx`, after this).
  if (!before.deletedAt && lead.deletedAt) {
    await cancelDefaultStepsForTrashInTx(run, lead);
  } else if (!lead.doNotCall && !lead.deletedAt) {
    if (input.outcome && input.statusLogged) {
      await defaultStepsAfterOutcomeInTx(run, lead, {
        status: loggedStatus,
        at: input.outcome.at,
        byUserId: input.outcome.byUserId,
        wrongNumber: input.outcome.wrongNumber,
        fallbackOwnerId: run.fallbackOwnerId,
      });
    } else if (meetingNow) {
      await completeDefaultStepsForMeetingInTx(run, lead, input.actorUserId);
    }
  }
  if (repChanged) {
    // "Owned by the lead's rep": the open step follows the lead to its new rep.
    const track = await activeTrack(tx, lead.id);
    const step = track ? await openStep(tx, track.id) : null;
    if (step && step.ownerId !== lead.assignedRepId) {
      await tx
        .update(tasks)
        .set({ ownerId: lead.assignedRepId, assignedById: input.actorUserId, assignedAt: sql<Date>`now()`, updatedAt: run.now })
        .where(and(eq(tasks.id, step.id), ne(tasks.status, "cancelled")));
      await auditTaskInTx(tx, FOLLOW_UP_AUDIT_ACTOR, "task.edited", lead, step, {
        before: { ownerId: step.ownerId },
        after: { ownerId: lead.assignedRepId },
        details: { why: "the lead has a new rep" },
      });
      if (step.ownerId) run.ownerIds.add(step.ownerId);
      run.ownerIds.add(lead.assignedRepId!);
    }
    // Unit 3.27: the lead's default next step follows it to its new rep too.
    await moveDefaultStepsToRepInTx(run, lead, input.actorUserId);
  }
  // A track changed with no step owner (an unassigned lead's step for nobody) still counts, so the
  // status toast offers no Undo.
  return run.ownerIds.size || run.moveRow || run.wroteRow ? resultOf(run) : null;
}

/**
 * `completeTask` marked a task done (it wrote "Task completed by …"). If it
 * was its track's open step, the next step follows; completing a call step
 * by hand counts as a try with no answer (a call that connected is logged
 * with its outcome instead), an email step as the email sent. Returns null
 * for any other task.
 */
export async function followUpStepCompletedInTx(
  tx: Tx,
  /** `why`: how the step was done, for the CRM's row (default "completed by Sehar"; unit 3.7a-2: "email sent by Sehar"). */
  input: { lead: LeadRow; task: TaskRow; by: CurrentUser; why?: string },
): Promise<FollowUpResult | null> {
  const { lead, task, by } = input;
  if (!task.trackId || lead.deletedAt || lead.doNotCall) return null;
  const track = await activeTrack(tx, lead.id);
  if (!track || track.id !== task.trackId || track.stepIndex !== task.trackStep) return null;
  const run = await startRun(tx, by.id);
  // Unit 5.5a (cadences.md 2): the paused step done by hand (the rep sent the email anyway) resumes the track.
  if (track.status === "paused") {
    await resumeForCompletedStepInTx(tx, { track, leadId: lead.id, status: lead.status, person: displayName(by) ?? by.email, actor: by });
    run.wroteRow = true;
  }
  // Completed already by completeTask: `advance` only sets what follows.
  await advance(run, { ...lead }, track, { ...task, status: "done" }, run.now, input.why ?? `completed by ${displayName(by) ?? by.email}`, by.id);
  if (task.ownerId) run.ownerIds.add(task.ownerId);
  await rulesForMove(run, lead);
  return resultOf(run);
}

/**
 * R04/R05 (Run 3): the invitation promise is kept only by the matching
 * action: the calendar invite sent from the company calendar (booking,
 * Prepare invite, the status path with an agreed time, or a reschedule that
 * Google announces). Called in that write's transaction, under the lead's
 * lock: the Meeting booked track's open invite step is done (`why`: "invite
 * sent by Google Calendar to …") and the engine sets the next reminder,
 * skipping those whose time has passed. Null when there is no open invite
 * step (already done, no track, or the track has moved on).
 */
export async function followUpInviteSentInTx(
  tx: Tx,
  /** `by`: who sent it; null for the meetings job closing a step whose meeting was booked already (below). */
  input: { leadId: string; by: Pick<CurrentUser, "id"> | null; why: string },
): Promise<FollowUpResult | null> {
  const lead = await leadNow(tx, input.leadId);
  if (!lead || lead.deletedAt || lead.doNotCall) return null;
  const track = await activeTrack(tx, lead.id);
  if (!track || track.kind !== "meeting" || track.stepIndex !== 0) return null;
  const step = await openStep(tx, track.id);
  if (!step || step.trackStep !== 0) return null;
  const run = await startRun(tx, input.by?.id ?? null);
  // Unit 5.5a (cadences.md 2): the invite sent while the track is paused after a reply does the paused step, as
  // completing it by hand does: the track resumes, then moves on.
  if (track.status === "paused") {
    // Batch 6 merge: the audit row names the person who sent the invitation; the meetings job has none.
    const [sender] = input.by
      ? await tx.select({ id: users.id, email: users.email, name: users.name }).from(users).where(eq(users.id, input.by.id)).limit(1)
      : [];
    await resumeForCompletedStepInTx(tx, { track, leadId: lead.id, status: lead.status, person: "", how: "invite", actor: sender });
    run.wroteRow = true;
  }
  await advance(run, lead, track, step, run.now, input.why, input.by?.id ?? null);
  await rulesForMove(run, lead);
  return resultOf(run);
}

/**
 * Whether the lead has a meeting booked at its agreed time, scheduled or
 * since cancelled (in Google, or in the CRM answered "keep"): its invite went
 * with the booking (Google sent it). Meetings booked before Run 3 left the
 * invite step open (open question 136), and so can Meeting booked logged
 * again at the same time when the invite can't be re-sent: such a step is
 * closed as sent, never recorded as missed. A cancelled one is never pending
 * either, and no invite goes for its time again (`pendingSlot` in
 * src/server/meeting-views.ts, `sendInviteAs` in src/server/meetings.ts).
 * Returns the meeting's status (a scheduled one first), or null.
 */
export async function meetingAtAgreedTime(tx: Tx, lead: Pick<LeadRow, "id" | "agreedTime">): Promise<"scheduled" | "cancelled" | null> {
  if (!lead.agreedTime) return null;
  const rows = await tx
    .select({ status: meetings.status })
    .from(meetings)
    .where(and(eq(meetings.leadId, lead.id), inArray(meetings.status, ["scheduled", "cancelled"]), eq(meetings.startsAt, lead.agreedTime)));
  if (rows.some((r) => r.status === "scheduled")) return "scheduled";
  return rows.length ? "cancelled" : null;
}

/**
 * R04: whether the lead's agreed time is the meeting time of its Meeting booked
 * follow-up: it was still ahead when the follow-up started. A time already
 * past then was left from something else (a callback's time kept when Meeting
 * booked was logged without a time, before Run 3 cleared it in
 * `changeStatusAs`), so it is no meeting's time.
 */
export function agreedTimeIsTracks(agreedTime: Date | null, track: Pick<TrackRow, "createdAt">): boolean {
  return agreedTime !== null && agreedTime.getTime() > track.createdAt.getTime();
}

/** Why an open invite step whose meeting was booked at the agreed time closes as sent (`meetingAtAgreedTime`). */
export function bookedInviteWhy(state: "scheduled" | "cancelled"): string {
  return state === "scheduled"
    ? "the invite was sent by Google Calendar when the meeting was booked"
    : "the invite was sent by Google Calendar when the meeting was booked; that meeting was cancelled since, so no invite goes for that time again";
}

/**
 * R04 (Run 3): the meeting has started and its invite step is still open.
 * The stale invite can no longer be sent (every dispatch rechecks the start),
 * so the step is closed as a missed invitation (`invite_missed`), kept on the
 * timeline with its deadline, and the track ends (its reminders' times have
 * passed too). The status stays Meeting booked: no no-show is inferred; the
 * rep verifies the outcome or reschedules. Locks the lead first (the writers'
 * order). Null when there is nothing to record (run twice, it writes once).
 */
export async function recordMissedInvitationInTx(tx: Tx, leadId: string, now: Date): Promise<FollowUpResult | null> {
  const [lead] = await tx.select().from(leads).where(eq(leads.id, leadId)).for("update").limit(1);
  if (!lead || lead.deletedAt || !lead.agreedTime || lead.agreedTime.getTime() > now.getTime()) return null;
  const track = await activeTrack(tx, lead.id);
  if (!track || track.kind !== "meeting" || track.stepIndex !== 0) return null;
  // The agreed time is this meeting's only if it was still ahead when the Meeting booked follow-up started. One
  // already past then was left from before (a callback's time, on a lead moved to Meeting booked with no time
  // before Run 3 cleared such times): no meeting time is known, so no invitation can have been missed.
  if (!agreedTimeIsTracks(lead.agreedTime, track)) return null;
  const step = await openStep(tx, track.id);
  if (!step || step.trackStep !== 0) return null;
  // A meeting was booked at that time (still on the calendar, or cancelled since): its invite went when it was
  // booked, so nothing was missed.
  const booked = await meetingAtAgreedTime(tx, lead);
  if (booked) return followUpInviteSentInTx(tx, { leadId: lead.id, by: null, why: bookedInviteWhy(booked) });
  const run = await startRun(tx, null);
  await cancelStep(run, step, CANCEL_REASON_INVITE_MISSED);
  await endTrack(run, track, "finished", "Missed invitation: the meeting started before the invite was sent");
  await writeRow(
    run,
    lead,
    "track_ended",
    lead.status,
    [
      `Missed invitation: the meeting on ${formatEasternMoment(lead.agreedTime)} started before the invite was sent (it was due by ${formatEasternMoment(step.dueAt)}).`,
      "No invite goes out for that time now. Verify how it went (log the outcome), or reschedule with a new time.",
      "The CRM doesn't assume a no-show, and the status stays as it is.",
      `${TRACK_LABELS.meeting} follow-up ended; its reminders' times have passed.`,
    ].join(" "),
  );
  await rulesForMove(run, lead);
  return resultOf(run);
}

/** `deleteTask` removed the track's open step: the track stops, with a row (the lead has no next step). */
export async function followUpStepDeletedInTx(
  tx: Tx,
  input: { lead: LeadRow; task: TaskRow; by: CurrentUser },
): Promise<FollowUpResult | null> {
  const { lead, task, by } = input;
  if (!task.trackId || task.status !== "open") return null;
  const track = await activeTrack(tx, lead.id);
  if (!track || track.id !== task.trackId) return null;
  const run = await startRun(tx, by.id);
  await stopTrack(run, { ...lead }, track, null, `its open step was deleted by ${displayName(by) ?? by.email}`);
  await rulesForMove(run, lead);
  return resultOf(run);
}

/**
 * Unit 3.21 (done rule reschedule-step.md 2): a person moved the track's open
 * step from `from` to `to` (`rescheduleTask`, or a step's due time changed
 * with Edit; the caller has locked the lead and the task, checked the
 * person, and moves the task itself). The steps set after it are counted
 * from the new date, keeping their spacing: the track's shift grows by the
 * move (`rescheduleShift`). The track's sequence, its end, the default times
 * and the steps already done don't change. Returns the timeline's line about
 * the rest of the track (or null), and null for a task that isn't the open
 * step of its lead's running track (a plain task moves alone).
 */
export async function followUpStepMovedInTx(
  tx: Tx,
  input: { lead: LeadRow; task: TaskRow; from: Date; to: Date },
): Promise<{ line: string | null; shiftDays: number } | null> {
  const { lead, task, from, to } = input;
  // Unit 5.5a: a paused step isn't due, so it can't be moved; Resume first (it is then due at its own time).
  if (task.pausedAt) throw new ConflictError(RESUME_FIRST_MESSAGE);
  if (!task.trackId || task.status !== "open" || task.trackStep === null) return null;
  const track = await activeTrack(tx, lead.id);
  if (!track || track.id !== task.trackId || track.stepIndex !== task.trackStep) return null;
  const shift = rescheduleShift(from, to);
  if (shift.days !== 0 || shift.minutes !== 0) {
    await tx
      .update(leadTracks)
      .set({
        shiftDays: sql`${leadTracks.shiftDays} + ${shift.days}`,
        shiftMinutes: sql`${leadTracks.shiftMinutes} + ${shift.minutes}`,
        updatedAt: new Date(),
      })
      .where(eq(leadTracks.id, track.id));
  }
  return { line: rescheduleFollowUpLine(track.kind, track.variant as TrackVariant, track.stepIndex, shift.days), shiftDays: shift.days };
}

/**
 * After the commit: the engine's changes to steps (their owners' bells and
 * open records) and, when the engine moved the lead and the change itself
 * published nothing for that, the move.
 */
export async function publishFollowUp(
  db: Database,
  leadId: string,
  result: FollowUpResult | null | undefined,
  { publishMove = false }: { publishMove?: boolean } = {},
): Promise<void> {
  if (!result) return;
  // Unit 6.1: people the workflow rules notified for a move the engine made on its own.
  if (result.notified?.length) publishNotificationsChanged(result.notified);
  if (publishMove && result.moveRow) {
    const summary = await loadSummary(db, leadId);
    if (summary) {
      const row = result.moveRow;
      const change: ChangeEntry = {
        id: row.id,
        leadId,
        organizationName: summary.organizationName,
        kind: row.kind,
        fromStatus: row.fromStatus,
        toStatus: row.toStatus,
        note: row.note,
        actorName: CRM_ACTOR_LABEL,
        source: row.source,
        at: row.createdAt.toISOString(),
      };
      publishLeadChange({ lead: summary, change, previousAssignedRepId: summary.assignedRepId });
    }
  }
  if (result.ownerIds.length) {
    const [lead] = await db.select({ assignedRepId: leads.assignedRepId }).from(leads).where(eq(leads.id, leadId)).limit(1);
    publishTaskChanged({ leadId, leadAssignedRepId: lead?.assignedRepId ?? null, ownerIds: result.ownerIds.slice(0, 50) });
  }
}

// --- Settings (admins) ----------------------------------------------------------

/** Settings' follow-up times (admins; `requireAdmin` checks). */
export async function getFollowUpTimes(): Promise<FollowUpTimes> {
  await requireAdmin();
  return loadFollowUpTimes(await getDb());
}

/** Saves Settings' follow-up times ("HH:MM", US Eastern). Steps set from now on use them. */
export async function saveFollowUpTimes(input: unknown): Promise<FollowUpTimes> {
  const user = await requireAdmin();
  const parsed = parseFollowUpTimes(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  const values = { ...parsed.times, updatedById: user.id, updatedAt: new Date() };
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(followUpSettings).where(eq(followUpSettings.id, "default")).for("update").limit(1);
    await tx
      .insert(followUpSettings)
      .values({ id: "default", ...values })
      .onConflictDoUpdate({ target: followUpSettings.id, set: values });
    // Unit 6.3: the times that changed.
    const changes = auditDiff((before ?? {}) as Record<string, unknown>, { ...parsed.times });
    if (changes) {
      await audit(tx, {
        actor: user,
        action: "settings.follow_up_times_changed",
        target: { type: "settings", id: "follow_up_times", label: "Follow-up times" },
        ...changes,
      });
    }
  });
  return parsed.times;
}
