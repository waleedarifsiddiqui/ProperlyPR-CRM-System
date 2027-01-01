import { alias } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leadTracks, leads, tasks, users } from "@/db/schema";
import {
  DEFAULT_FOLLOW_UP_TIMES,
  meetingReminderPassed,
  stepWhenText,
  TRACK_LABELS,
  trackEndStatus,
  trackEndText,
  trackLength,
  trackStep,
  type TrackVariant,
} from "@/lib/follow-up";
import type { FollowUpNextStepView, FollowUpStepView, FollowUpTrackSummary, FollowUpView } from "@/lib/follow-up-view";
import type { FollowUpTemplateKey } from "@/lib/email-templates";
import { loadAiDraftForStep } from "./ai-draft-follow-up";
import type { CurrentUser } from "./auth";
import { canEditLead } from "./lead-access";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";
import { loadFollowUpTimes } from "./follow-up";
import { canManageTask } from "./tasks";

/**
 * The record's and slide-over's Follow-up panel (unit 3.7a-2; done rule
 * follow-up.md 5). Read-only: the caller has checked the viewer may see the
 * lead (`getLeadDetail`). Built from the lead's latest `lead_tracks` row (the
 * active one if there is one) and that track's step tasks; the steps still to
 * come are the track's definitions (src/lib/follow-up.ts), with their days
 * counted from the track's Day 1.
 */

type Reader = Database | Tx;

const starters = alias(users, "track_starters");
const stepOwners = alias(users, "step_owners");
const stepCompleters = alias(users, "step_completers");

const VARIANT_NOTES: Record<string, string> = {
  after_not_interested: "After Not interested: a check-in every 90 days.",
};

export async function loadLeadFollowUp(reader: Reader, viewer: Pick<CurrentUser, "id" | "role">, leadId: string): Promise<FollowUpView> {
  const [row] = await reader
    .select({ track: leadTracks, starterName: starters.name, starterEmail: starters.email })
    .from(leadTracks)
    .leftJoin(starters, eq(leadTracks.startedById, starters.id))
    .where(eq(leadTracks.leadId, leadId))
    // The running track first: active or (unit 5.5a) paused after a reply.
    .orderBy(sql`(${leadTracks.status} in ('active', 'paused')) desc`, desc(leadTracks.createdAt))
    .limit(1);
  if (!row) return { state: "none", nextStep: await loadNextStep(reader, viewer, leadId) };
  const track = row.track;
  const variant = track.variant as TrackVariant;
  // Unit 3.7c: the Meeting booked track goes by the meeting time, the lead's agreed time. Unit 5.5a: the
  // lead's rep, for who may Resume or End a paused track.
  const [leadRow] = await reader
    .select({ agreedTime: leads.agreedTime, assignedRepId: leads.assignedRepId })
    .from(leads)
    .where(eq(leads.id, leadId))
    .limit(1);
  const meetingAt = track.kind === "meeting" ? (leadRow?.agreedTime ?? null) : null;
  const summary: FollowUpTrackSummary = {
    id: track.id,
    kind: track.kind,
    label: TRACK_LABELS[track.kind],
    variantNote: track.variant ? (VARIANT_NOTES[track.variant] ?? null) : null,
    dayOne: track.dayOne,
    startedAt: track.createdAt.toISOString(),
    startedByName: row.starterEmail ? displayName({ name: row.starterName, email: row.starterEmail }) : null,
    meetingAt: meetingAt?.toISOString() ?? null,
  };

  if (track.status !== "active" && track.status !== "paused") {
    return {
      state: "ended",
      track: summary,
      status: track.status,
      endedAt: track.endedAt?.toISOString() ?? null,
      endReason: track.endReason,
      endStatus: track.status === "finished" ? trackEndStatus(track.kind) : null,
      nextStep: await loadNextStep(reader, viewer, leadId),
    };
  }

  const stepRows = await reader
    .select({
      task: tasks,
      ownerName: stepOwners.name,
      ownerEmail: stepOwners.email,
      completerName: stepCompleters.name,
      completerEmail: stepCompleters.email,
    })
    .from(tasks)
    .leftJoin(stepOwners, eq(tasks.ownerId, stepOwners.id))
    .leftJoin(stepCompleters, eq(tasks.completedById, stepCompleters.id))
    .where(eq(tasks.trackId, track.id))
    .orderBy(asc(tasks.createdAt));
  // The latest task for each step (a step has one; the latest wins if anything left two).
  const byIndex = new Map<number, (typeof stepRows)[number]>();
  for (const r of stepRows) if (r.task.trackStep !== null) byIndex.set(r.task.trackStep, r);

  const length = trackLength(track.kind);
  const now = new Date();
  const times = track.kind === "meeting" ? await loadFollowUpTimes(reader) : null;
  // Nurture goes on for ever: the open check-in and the one after it; the earlier ones are counted.
  const first = length === null ? track.stepIndex : 0;
  const last = length === null ? track.stepIndex + 1 : length - 1;
  const steps: FollowUpStepView[] = [];
  for (let index = first; index <= last; index++) {
    const def = trackStep(track.kind, variant, index);
    if (!def) break;
    const r = byIndex.get(index);
    const t = r?.task;
    let state: FollowUpStepView["state"] =
      index < track.stepIndex ? (t?.status === "done" ? "done" : "skipped") : index === track.stepIndex && t?.status === "open" ? "open" : "upcoming";
    // Run 3 (R04): a meeting reminder with no task whose time has passed is skipped (the engine never creates it).
    const skippedPassed =
      track.kind === "meeting" && !t && (state === "skipped" || state === "upcoming") && meetingReminderPassed(def, { agreedTime: meetingAt, now, times: times ?? DEFAULT_FOLLOW_UP_TIMES });
    if (skippedPassed) state = "skipped";
    steps.push({
      index,
      name: def.name,
      action: def.action,
      // Unit 3.21: steps to come are counted from a step a person moved (reschedule-step.md 2).
      when: stepWhenText(def, track.dayOne, { meetingAt, shiftDays: track.shiftDays }),
      state,
      ...(skippedPassed ? { skippedPassed: true } : {}),
      taskId: t && state !== "upcoming" ? t.id : null,
      dueAt: t && state !== "upcoming" ? t.dueAt.toISOString() : null,
      completedAt: state === "done" ? (t?.completedAt?.toISOString() ?? null) : null,
      completedByName:
        state === "done" && r?.completerEmail ? displayName({ name: r.completerName, email: r.completerEmail }) : null,
      ownerName: state === "open" && r?.ownerEmail ? displayName({ name: r.ownerName, email: r.ownerEmail }) : null,
      canManage: state === "open" && t ? canManageTask(viewer, t.ownerId) : false,
      templateKey: def.templateKey,
      // Units 3.7b and 3.7b-2: an open email step says whether its email is drafted by the CRM, or why not.
      ...(state === "open" && t && def.templateKey ? await aiDraftLine(reader, t.id, leadId, def.templateKey) : {}),
    });
  }
  return {
    state: "active",
    track: summary,
    // Unit 5.5a (cadences.md 2): paused after a reply, and whether this person may Resume or End it.
    paused:
      track.status === "paused"
        ? {
            since: (track.pausedAt ?? track.updatedAt).toISOString(),
            by: track.pausedBy ?? "Someone",
            canAct: canEditLead(viewer, leadRow?.assignedRepId ?? null),
          }
        : null,
    steps,
    earlierCheckIns: length === null ? track.stepIndex : 0,
    endText: trackEndText(track.kind),
    endStatus: trackEndStatus(track.kind),
  };
}

/**
 * Unit 3.27 (done rules next-step-always.md 1, 2 and 4): the lead's open
 * default next step ("Interested: next step"), the earliest, for a panel with
 * no running track; null when it has none.
 */
async function loadNextStep(reader: Reader, viewer: Pick<CurrentUser, "id" | "role">, leadId: string): Promise<FollowUpNextStepView | null> {
  const [r] = await reader
    .select({ task: tasks, ownerName: stepOwners.name, ownerEmail: stepOwners.email })
    .from(tasks)
    .leftJoin(stepOwners, eq(tasks.ownerId, stepOwners.id))
    .where(and(eq(tasks.leadId, leadId), eq(tasks.status, "open"), isNotNull(tasks.defaultStep)))
    .orderBy(asc(tasks.dueAt), asc(tasks.id))
    .limit(1);
  if (!r) return null;
  return {
    taskId: r.task.id,
    title: r.task.title,
    dueAt: r.task.dueAt.toISOString(),
    ownerName: r.ownerEmail ? displayName({ name: r.ownerName, email: r.ownerEmail }) : null,
    canManage: canManageTask(viewer, r.task.ownerId),
  };
}

/** Units 3.7b and 3.7b-2: the AI draft's state and sentence for the step (never the draft's text); nothing for a step without one. */
async function aiDraftLine(reader: Reader, taskId: string, leadId: string, key: FollowUpTemplateKey): Promise<Pick<FollowUpStepView, "aiDraft">> {
  const ai = await loadAiDraftForStep(reader, { taskId, leadId, key });
  return ai ? { aiDraft: { state: ai.state, note: ai.note } } : {};
}
