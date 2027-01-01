import { and, asc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leads, leadTracks, meetings, organizations, tasks } from "@/db/schema";
import { isCalendarUncertain } from "./meeting-state";
import { agreedTimeIsTracks, bookedInviteWhy, followUpInviteSentInTx, meetingAtAgreedTime, publishFollowUp, recordMissedInvitationInTx, type FollowUpResult } from "./follow-up";

/**
 * R04 (Run 3): a meeting whose start has come while its invite step is still
 * open. The stale invite can't be sent any more (every dispatch rechecks the
 * start: `sendMeetingInvite` in src/server/meetings.ts, and the compose panel
 * never ties an email to the invite step), so the missed invitation is
 * recorded on the timeline and the step closes (`recordMissedInvitationInTx`:
 * `invite_missed`, the track ends, the status stays Meeting booked, no
 * no-show is inferred). Run by the meetings job (src/server/job-list.ts,
 * every two minutes, whether or not the company calendar is connected);
 * screens don't wait for it: they read an open invite past the meeting's
 * start as missed already and offer Verify outcome or Reschedule.
 *
 * An open invite step whose meeting IS on the calendar at the agreed time
 * (booked before Run 3, when booking left the step open, open question 136;
 * or Meeting booked logged again at the same time) is closed as sent instead,
 * ahead of the meeting or after it: its invite went with the booking. So is
 * one whose meeting at that time was booked and then cancelled (in Google, or
 * in the CRM answered "keep"): never pending, never a missed invitation. On
 * the release this closes those steps on the first run (data review: nothing
 * else changes on those leads).
 *
 * Safe to repeat: each lead is rechecked under its lock, so a second run (or
 * an invite sent meanwhile) writes nothing.
 */

const BATCH = 200;

export async function recordMissedInvitations({
  db,
  now,
}: {
  db: Database;
  now: Date;
}): Promise<{ missedInvitations: number; invitesAlreadySent: number }> {
  // First, open invite steps whose meeting is on the calendar at the agreed time (booked before Run 3, when
  // booking left the step open, or Meeting booked logged again at the same time): the invite went with the
  // booking, so the step is closed as sent, ahead of the meeting or after it. Never a missed invitation.
  const booked = await db
    .selectDistinct({ leadId: tasks.leadId })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(meetings, and(eq(meetings.leadId, leads.id), inArray(meetings.status, ["scheduled", "cancelled"]), eq(meetings.startsAt, leads.agreedTime)))
    .where(
      and(
        eq(tasks.status, "open"),
        eq(tasks.trackStep, 0),
        eq(leadTracks.kind, "meeting"),
        eq(leadTracks.status, "active"),
        // The agreed time is this follow-up's meeting time (`agreedTimeIsTracks`), not one left from before.
        gt(leads.agreedTime, leadTracks.createdAt),
        isNull(leads.deletedAt),
      ),
    )
    .orderBy(asc(tasks.leadId))
    .limit(BATCH);
  let alreadySent = 0;
  let failed = 0;
  for (const { leadId } of booked) {
    // One lead's failure is logged and skipped: the other leads, and the job's Google read after this, still run.
    const result = await db.transaction(async (tx) => {
      const [lead] = await tx.select({ id: leads.id, agreedTime: leads.agreedTime }).from(leads).where(eq(leads.id, leadId)).for("update").limit(1);
      if (!lead) return null;
      const [track] = await tx
        .select({ createdAt: leadTracks.createdAt })
        .from(leadTracks)
        .where(and(eq(leadTracks.leadId, leadId), eq(leadTracks.status, "active"), eq(leadTracks.kind, "meeting")))
        .limit(1);
      if (!track || !agreedTimeIsTracks(lead.agreedTime, track)) return null;
      const booked = await meetingAtAgreedTime(tx, lead);
      if (!booked) return null;
      return followUpInviteSentInTx(tx, { leadId, by: null, why: bookedInviteWhy(booked) });
    }).catch((error: unknown) => {
      failed += 1;
      console.error(`Missed invitations: closing the invite step of lead ${leadId} failed`, error);
      return null;
    });
    if (!result) continue;
    alreadySent += 1;
    await publishQuietly(db, leadId, result);
  }

  const rows = await db
    .selectDistinct({ leadId: tasks.leadId })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        eq(tasks.status, "open"),
        eq(tasks.trackStep, 0),
        eq(leadTracks.kind, "meeting"),
        eq(leadTracks.status, "active"),
        lte(leads.agreedTime, now),
        // Only a meeting time still ahead when the follow-up started (`agreedTimeIsTracks`): a time left from before
        // (a callback's) is no meeting's, so no invitation was missed.
        gt(leads.agreedTime, leadTracks.createdAt),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
      ),
    )
    .orderBy(asc(tasks.leadId))
    .limit(BATCH);
  let recorded = 0;
  for (const { leadId } of rows) {
    const result = await db
      .transaction(async (tx) => {
        // Unit 8.4 (rep-workflow-fixes.md 4): a slot whose calendar write got no clear answer isn't a missed
        // invitation: the invite may have gone. It stays "Needs verification" until someone checks it.
        const [slot] = await tx.select({ agreedTime: leads.agreedTime }).from(leads).where(eq(leads.id, leadId)).limit(1);
        if (slot?.agreedTime && (await isCalendarUncertain(tx, leadId, slot.agreedTime))) return null;
        return recordMissedInvitationInTx(tx, leadId, now);
      })
      .catch((error: unknown) => {
      failed += 1;
      console.error(`Missed invitations: recording lead ${leadId}'s missed invitation failed`, error);
      return null;
    });
    if (!result) continue;
    recorded += 1;
    await publishQuietly(db, leadId, result);
  }
  return { missedInvitations: recorded, invitesAlreadySent: alreadySent, ...(failed ? { missedInvitationsFailed: failed } : {}) };
}

async function publishQuietly(db: Database, leadId: string, result: FollowUpResult): Promise<void> {
  try {
    await publishFollowUp(db, leadId, result);
  } catch (error) {
    console.error(`The invite step on lead ${leadId} was saved but couldn't be published live.`, error);
  }
}
