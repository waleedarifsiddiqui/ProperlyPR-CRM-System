import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leadTracks, tasks } from "@/db/schema";
import { trackStep, type TrackVariant } from "@/lib/follow-up";
import type { NextStepView } from "@/lib/next-step";
import type { Tx } from "./leads";

/**
 * Unit 3.26 (done rule sales-small-fixes.md 3): the lead's next follow-up
 * step, read after a person logged an outcome, so the toast can say "Next:
 * Day 3 call, Fri 3 PM ET" and offer "Open step". Read-only: it changes
 * nothing, and the follow-up engine's rules (src/server/follow-up.ts) are
 * untouched. The caller has already checked the person may change the lead.
 *
 * The step is the open task of the lead's running track at the track's
 * current step (`lead_tracks.step_index`); null when no track is running or
 * its step has no open task. Unit 3.27 (next-step-always.md 1 and 2): with no
 * running track step, the lead's open default next step ("Interested: next
 * step", "Try again: reach the decision maker"), so the toast after
 * Interested or Not connected names it; null when there is neither.
 */
export async function loadNextStep(reader: Database | Tx, leadId: string): Promise<NextStepView | null> {
  const [row] = await reader
    .select({
      taskId: tasks.id,
      dueAt: tasks.dueAt,
      kind: leadTracks.kind,
      variant: leadTracks.variant,
      stepIndex: leadTracks.stepIndex,
      title: tasks.title,
    })
    .from(leadTracks)
    .innerJoin(
      tasks,
      and(eq(tasks.trackId, leadTracks.id), eq(tasks.trackStep, leadTracks.stepIndex), eq(tasks.status, "open")),
    )
    .where(and(eq(leadTracks.leadId, leadId), eq(leadTracks.status, "active")))
    .orderBy(asc(tasks.dueAt))
    .limit(1);
  if (!row) return loadDefaultNextStep(reader, leadId);
  const step = trackStep(row.kind, row.variant as TrackVariant, row.stepIndex);
  return { taskId: row.taskId, name: step?.name ?? row.title, dueAt: row.dueAt.toISOString() };
}

/** Unit 3.27: the lead's open default next step (the earliest due), as the toast needs it; null when none. */
async function loadDefaultNextStep(reader: Database | Tx, leadId: string): Promise<NextStepView | null> {
  const [row] = await reader
    .select({ taskId: tasks.id, dueAt: tasks.dueAt, title: tasks.title })
    .from(tasks)
    .where(and(eq(tasks.leadId, leadId), eq(tasks.status, "open"), isNotNull(tasks.defaultStep)))
    .orderBy(asc(tasks.dueAt), asc(tasks.id))
    .limit(1);
  return row ? { taskId: row.taskId, name: row.title, dueAt: row.dueAt.toISOString() } : null;
}
