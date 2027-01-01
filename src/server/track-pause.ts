import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leadStatusHistory, leadTracks, leads, notifications, organizations, tasks } from "@/db/schema";
import { TRACK_LABELS } from "@/lib/follow-up";
import type { ChangeEntry } from "@/lib/lead-types";
import { isUuid } from "@/lib/lead-query";
import { CRM_ACTOR_LABEL } from "@/lib/outreach-removals";
import { describeTaskForTimeline } from "@/lib/tasks";
import { NOT_PAUSED_MESSAGE, pausedRowText, resumedRowText, stillPausedRowText } from "@/lib/track-pause";
import { audit, type AuditActor } from "./audit";
import { requireUser } from "./auth";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors";
import { publishLeadChange, publishTaskChanged } from "./events";
import { canEditLead, canViewLead } from "./lead-access";
import { displayName, loadSummary } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Stop on reply (unit 5.5a; done rule `docs/done/cadences.md` 2, for replies
 * by email; docs/architecture.md, "Stop on reply (unit 5.5a)").
 *
 *  - `pauseFollowUpForReplyInTx`: a person's reply by email was put on the
 *    lead (the 5.4 inbox poll, an admin attaching a Review item's email, or
 *    Instantly's `reply_received`), inside that write's transaction and after
 *    it locked the lead. A running track with an open step is paused: the
 *    track's `status` becomes `paused` (`paused_at`, `paused_by`), the step
 *    keeps its due time and is marked (`tasks.paused_at`) so nothing lists it
 *    as due, and "CRM (automatic)" writes "Follow-up paused: <name> replied".
 *    The caller's "<name> replied" bell says "follow-up paused" (one bell). A
 *    second reply while paused only writes a row, and the caller sends no
 *    bell. Automated messages never get here (the callers check).
 *  - `resumeFollowUp`: Resume on the Follow-up panel. The step is due again at
 *    its own time, or now if that has passed, and "Follow-up resumed by <person>".
 *
 * Ending a paused track is the engine's (src/server/follow-up.ts): a logged
 * outcome (End the track's outcome, or any status change by a person, or a
 * JustCall disposition) ends it with the reason "replied" and starts the
 * outcome's track; a stop (Interested, Do not call, Trash, ...) stops it as
 * it stops a running one; completing the paused step by hand resumes it and
 * completes the step.
 */

type TrackRow = typeof leadTracks.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;

/** What the pause did, for the caller's bell. */
export interface ReplyPause {
  /** This reply paused the track (the bell says "follow-up paused"). */
  paused: boolean;
  /** The track was already paused by an earlier reply: a row was written, and no bell is sent. */
  alreadyPaused: boolean;
  /** Owners of the paused step (their Today and bell recount). */
  ownerIds: string[];
  /** People whose unread "Follow-up due" notice for the step was marked read (their bells recount: `notification.changed`). */
  notified: string[];
}

const NOTHING: ReplyPause = { paused: false, alreadyPaused: false, ownerIds: [], notified: [] };

/** The lead's running track (active or paused), locked. */
async function runningTrack(tx: Tx, leadId: string): Promise<TrackRow | null> {
  const [track] = await tx
    .select()
    .from(leadTracks)
    .where(and(eq(leadTracks.leadId, leadId), inArray(leadTracks.status, ["active", "paused"])))
    .for("update")
    .limit(1);
  return track ?? null;
}

async function openStepOf(tx: Tx, trackId: string): Promise<TaskRow | null> {
  const [step] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.trackId, trackId), eq(tasks.status, "open")))
    .orderBy(desc(tasks.createdAt))
    .for("update")
    .limit(1);
  return step ?? null;
}

/** One of the follow-up's own rows, by "CRM (automatic)", dated just after the change that caused it. */
async function writeCrmRow(tx: Tx, leadId: string, status: (typeof leads.$inferSelect)["status"], note: string, offsetMs = 5) {
  const [row] = await tx
    .insert(leadStatusHistory)
    .values({
      leadId,
      kind: "track_step",
      fromStatus: status,
      toStatus: status,
      source: "crm",
      changedById: null,
      actorLabel: CRM_ACTOR_LABEL,
      note,
      createdAt: sql<Date>`now() + ${`${offsetMs} milliseconds`}::interval` as SQL<Date>,
    })
    .returning();
  return row;
}

/**
 * Unit 6.3 (done rule platform.md 7, 5.5a's pause and resume): one audit row
 * on the lead, in the transaction of the change. The track's and the open
 * step's state before and after; `by` is the sender's name as the timeline
 * shows it (never the email's text).
 */
async function auditTrackInTx(
  tx: Tx,
  actor: AuditActor,
  action: "lead.follow_up_paused" | "lead.follow_up_resumed",
  leadId: string,
  change: { before?: Record<string, unknown>; after?: Record<string, unknown>; details?: Record<string, unknown> },
): Promise<void> {
  const [org] = await tx
    .select({ id: organizations.id, name: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  await audit(tx, {
    actor,
    action,
    target: { type: "lead", id: leadId, label: org?.name ?? "" },
    before: change.before ?? null,
    after: change.after ?? null,
    details: { organizationId: org?.id ?? null, ...change.details },
  });
}

/**
 * Rule 2: a reply by email from `by` (the sender as the timeline names them)
 * reached the lead. Call it inside the transaction that put the reply on the
 * lead, after the lead was locked, and only for a person's reply (never an
 * automated message). A lead in Trash or without a running track with an open
 * step is left as it is.
 */
export async function pauseFollowUpForReplyInTx(tx: Tx, input: { leadId: string; by: string }): Promise<ReplyPause> {
  const [lead] = await tx
    .select({ status: leads.status, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, input.leadId))
    .limit(1);
  if (!lead || lead.deletedAt || lead.orgDeletedAt) return NOTHING;
  const track = await runningTrack(tx, input.leadId);
  if (!track) return NOTHING;
  const by = input.by.trim().slice(0, 200) || "Someone";
  const label = TRACK_LABELS[track.kind];
  if (track.status === "paused") {
    // Rule 2 (the brief's "a second reply while paused"): a row, and no second bell.
    await writeCrmRow(tx, input.leadId, lead.status, stillPausedRowText(by, label));
    return { paused: false, alreadyPaused: true, ownerIds: [], notified: [] };
  }
  const step = await openStepOf(tx, track.id);
  // No open step (it was done or cancelled): the reply arrives as it always did, nothing pauses.
  if (!step) return NOTHING;
  const now = new Date();
  await tx
    .update(leadTracks)
    .set({ status: "paused", pausedAt: now, pausedBy: by, updatedAt: now })
    .where(eq(leadTracks.id, track.id));
  // The step is no longer due: a "Follow-up due" notice already sent for it is marked read (as Reschedule does), and
  // the step is announced again once it is resumed and due (`due_notified_at` cleared).
  await tx.update(tasks).set({ pausedAt: now, dueNotifiedAt: null, updatedAt: now }).where(eq(tasks.id, step.id));
  const retired = await tx
    .update(notifications)
    .set({ readAt: now, updatedAt: now })
    .where(and(eq(notifications.taskId, step.id), eq(notifications.kind, "step_due"), isNull(notifications.readAt)))
    .returning({ userId: notifications.userId });
  await writeCrmRow(tx, input.leadId, lead.status, pausedRowText(by, label, describeTaskForTimeline(step)));
  await auditTrackInTx(tx, { system: "follow_up" }, "lead.follow_up_paused", input.leadId, {
    before: { trackStatus: "active" },
    after: { trackStatus: "paused" },
    details: { track: TRACK_LABELS[track.kind], repliedBy: by, stepId: step.id, step: step.title },
  });
  return { paused: true, alreadyPaused: false, ownerIds: step.ownerId ? [step.ownerId] : [], notified: [...new Set(retired.map((r) => r.userId))] };
}

/**
 * The engine's half of ending a pause by completing the paused step by hand
 * (src/server/follow-up.ts `followUpStepCompletedInTx`): the track runs again
 * and the row says who resumed it. The caller then moves the track on.
 */
export async function resumeForCompletedStepInTx(
  tx: Tx,
  input: {
    track: TrackRow;
    leadId: string;
    status: (typeof leads.$inferSelect)["status"];
    person: string;
    how?: "completed" | "invite";
    /**
     * Batch 6 merge: who the audit row names: the person who completed the step or sent the invitation; the
     * follow-up engine (`system:follow_up`) when no person did (the meetings job).
     */
    actor?: AuditActor;
  },
): Promise<void> {
  const now = new Date();
  await tx.update(leadTracks).set({ status: "active", updatedAt: now }).where(eq(leadTracks.id, input.track.id));
  await tx
    .update(tasks)
    .set({ pausedAt: null, updatedAt: now })
    .where(and(eq(tasks.trackId, input.track.id), sql`${tasks.pausedAt} is not null`));
  await writeCrmRow(tx, input.leadId, input.status, resumedRowText(input.person, TRACK_LABELS[input.track.kind], "", input.how ?? "completed"), 1);
  // Unit 6.3: resumed because the paused step was done; by the person who did it when there is one (batch 6 merge).
  await auditTrackInTx(tx, input.actor ?? { system: "follow_up" }, "lead.follow_up_resumed", input.leadId, {
    before: { trackStatus: "paused" },
    after: { trackStatus: "active" },
    details: { track: TRACK_LABELS[input.track.kind], how: input.how ?? "completed", ...(input.person ? { by: input.person } : {}) },
  });
}

/**
 * Rule 2, Resume (the Follow-up panel on the record and the slide-over): the
 * paused track runs again from its dates. Its open step is due at its own due
 * time, or now if that time has passed (and overdue from then on, as any step
 * would be); the steps after it keep their dates. One row, "Follow-up resumed
 * by <person>", by "CRM (automatic)". Anyone who may change the lead
 * (`canEditLead`: its rep, or an admin; an unassigned lead, any approved
 * person); the server checks, whatever the screen showed.
 */
export async function resumeFollowUp(leadId: unknown): Promise<{ leadId: string }> {
  const user = await requireUser();
  if (!isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const done = await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ lead: leads, orgDeletedAt: organizations.deletedAt })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, leadId))
      .for("update", { of: leads })
      .limit(1);
    if (!current || current.lead.deletedAt || current.orgDeletedAt || !canViewLead(user, current.lead.assignedRepId)) {
      throw new NotFoundError();
    }
    const lead = current.lead;
    if (!canEditLead(user, lead.assignedRepId)) throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can change it.");
    const track = await runningTrack(tx, lead.id);
    if (!track || track.status !== "paused") throw new ConflictError(NOT_PAUSED_MESSAGE);
    const step = await openStepOf(tx, track.id);
    const now = new Date();
    await tx.update(leadTracks).set({ status: "active", updatedAt: now }).where(eq(leadTracks.id, track.id));
    let stepLine = "Its open step had gone, so nothing is due";
    if (step) {
      // Due again at its own time; if that has passed, due now (and overdue from then on).
      const dueAt = step.dueAt.getTime() < now.getTime() ? now : step.dueAt;
      await tx.update(tasks).set({ pausedAt: null, dueAt, updatedAt: now }).where(eq(tasks.id, step.id));
      stepLine = `Due again: ${describeTaskForTimeline({ title: step.title, dueAt })}`;
    }
    const person = displayName(user) ?? user.email;
    const row = await writeCrmRow(tx, lead.id, lead.status, resumedRowText(person, TRACK_LABELS[track.kind], stepLine), 1);
    // Unit 6.3: the person's Resume, with the step's due time before and after.
    await auditTrackInTx(tx, user, "lead.follow_up_resumed", lead.id, {
      before: { trackStatus: "paused", ...(step ? { stepDueAt: step.dueAt } : {}) },
      after: { trackStatus: "active", ...(step ? { stepDueAt: step.dueAt.getTime() < now.getTime() ? now : step.dueAt } : {}) },
      details: { track: TRACK_LABELS[track.kind], ...(step ? { stepId: step.id, step: step.title } : {}) },
    });
    return { lead, row, ownerIds: step?.ownerId ? [step.ownerId] : [] };
  });
  // After the commit: open records, Today and the owner's bell update (task.changed, lead.changed).
  try {
    publishTaskChanged({ leadId: done.lead.id, leadAssignedRepId: done.lead.assignedRepId, ownerIds: done.ownerIds });
    const summary = await loadSummary(db, done.lead.id);
    if (summary) {
      const change: ChangeEntry = {
        id: done.row.id,
        leadId: done.lead.id,
        organizationName: summary.organizationName,
        kind: done.row.kind,
        fromStatus: done.row.fromStatus,
        toStatus: done.row.toStatus,
        note: done.row.note,
        actorName: CRM_ACTOR_LABEL,
        source: done.row.source,
        at: done.row.createdAt.toISOString(),
      };
      publishLeadChange({ lead: summary, change, previousAssignedRepId: summary.assignedRepId });
    }
  } catch (error) {
    console.error(`The resumed follow-up on lead ${done.lead.id} was saved but couldn't be published live.`, error);
  }
  return { leadId: done.lead.id };
}
