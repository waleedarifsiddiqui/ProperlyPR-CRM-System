import { and, asc, eq, gt, isNull } from "drizzle-orm";
import type { Database } from "@/db/client";
import { companyCalendar, leads, meetings, organizations } from "@/db/schema";
import { meetingWhenText } from "@/lib/meetings";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { CalendarNotConnectedError, CalendarReconnectError, markCalendarSynced, withCalendar } from "./calendar-connect";
import { auditMeetingInTx } from "./audit-lead";
import { NotFoundError } from "./errors";
import { GoogleApiError, type GoogleClient } from "./google-api";
import type { CalendarClient, CalendarEvent } from "./google-calendar";
import { applyLeadChangeInTx, CALENDAR_ACTOR, publishAppliedChange, type AppliedLeadChange } from "./leads";

/**
 * The meetings job (unit 5.6; done rule meetings.md 3; since unit 3.19a
 * against the company meetings calendar, company-calendar.md 3): changes
 * made to a meeting in Google Calendar, read back on the in-app timer
 * (src/server/job-list.ts, `meetings.sync`, every two minutes, so within a
 * few minutes), by polling (decisions.md: "go with polling"; no webhooks).
 *
 * While the company calendar is connected and working, for every scheduled
 * meeting on it (`calendar` 'company' and booked on the account connected
 * now) that hasn't ended more than a day ago, it reads the event
 * (`events.get`, with the company calendar's token). Meetings booked on a
 * rep's own calendar before 3.19a, or on a company account since replaced,
 * are never read (company-calendar.md 4, a known limit):
 * - **gone or cancelled** (deleted in Google Calendar): the meeting becomes
 *   cancelled (`cancelledBy` `google`) with the question open, and the lead
 *   gets a `meeting` row by "Google Calendar" saying so. The status doesn't
 *   change: what to log (Missed meeting, another status, or nothing) is the
 *   call of the lead's rep (or an admin), asked on the record, Today and the
 *   Meetings page.
 * - **a new time**: the meeting takes it, and so does the lead's agreed time
 *   when it was this meeting's time (so the 3.7c follow-up's next steps go
 *   by it, as when someone edits the agreed time); a `meeting` row says from
 *   when to when.
 * - **the lead's answer** to the invite is kept (`leadResponse`), no row.
 * Each change is applied once: the meeting's row is updated only while it
 * still has the values the job read (a CRM change in between wins), so
 * running twice is safe. A permission Google refuses marks the company
 * calendar for reconnecting (Settings says so) and the job reads nothing
 * until an admin connects it again.
 */

export const MEETINGS_SYNC_JOB = "meetings.sync";
export const MEETINGS_SYNC_INTERVAL_MS = 2 * 60_000;
/** Meetings that ended longer ago than this aren't read again. */
const LOOK_BACK_MS = 24 * 60 * 60_000;
const BATCH = 300;

interface Deps {
  client?: GoogleClient | null;
  calendar?: CalendarClient | null;
}

export interface MeetingsSyncResult {
  checked: number;
  moved: number;
  cancelled: number;
  /** Nobody has connected the company calendar, or it needs reconnecting: nothing was read. */
  calendar: "read" | "not_connected" | "reconnect";
  failed: number;
}

type Tracked = {
  id: string;
  leadId: string;
  calendarEventId: string;
  startsAt: Date;
  endsAt: Date;
  leadEmail: string;
  leadResponse: string | null;
  meetLink: string | null;
};

class Stale extends Error {}

export async function syncMeetings({ db, now = new Date(), deps = {} }: { db: Database; now?: Date; deps?: Deps }): Promise<MeetingsSyncResult> {
  const result: MeetingsSyncResult = { checked: 0, moved: 0, cancelled: 0, calendar: "read", failed: 0 };
  const [connection] = await db
    .select({ id: companyCalendar.id, email: companyCalendar.googleEmail, needsReconnect: companyCalendar.needsReconnect })
    .from(companyCalendar)
    .limit(1);
  if (!connection) return { ...result, calendar: "not_connected" };
  if (connection.needsReconnect) return { ...result, calendar: "reconnect" };

  const rows: Tracked[] = await db
    .select({
      id: meetings.id,
      leadId: meetings.leadId,
      calendarEventId: meetings.calendarEventId,
      startsAt: meetings.startsAt,
      endsAt: meetings.endsAt,
      leadEmail: meetings.leadEmail,
      leadResponse: meetings.leadResponse,
      meetLink: meetings.meetLink,
    })
    .from(meetings)
    .where(
      and(
        eq(meetings.status, "scheduled"),
        // Company-calendar.md 4: only meetings on the company calendar connected now; a rep's own calendar's aren't read.
        eq(meetings.calendar, "company"),
        eq(meetings.organizerEmail, connection.email.toLowerCase()),
        // Once its outcome is logged the meeting is settled: deleting the past event in Google Calendar asks nothing.
        isNull(meetings.outcome),
        gt(meetings.endsAt, new Date(now.getTime() - LOOK_BACK_MS)),
      ),
    )
    .orderBy(asc(meetings.startsAt))
    .limit(BATCH);
  if (rows.length === 0) {
    await markCalendarSynced(db, connection.id, now, null);
    return result;
  }

  let read: { meeting: Tracked; event: CalendarEvent | null }[];
  // The first read that failed for one meeting (the others are still applied; it is tried again next run).
  let readError: string | null = null;
  let readFailed = 0;
  try {
    read = await withCalendar(
      db,
      async (token, calendar, email) => {
        readError = null;
        readFailed = 0;
        // Reconnected with another account meanwhile: these events aren't on that calendar; the next run reads its own.
        if (email !== connection.email.toLowerCase()) return [];
        const out: { meeting: Tracked; event: CalendarEvent | null }[] = [];
        for (const meeting of rows) {
          try {
            out.push({ meeting, event: await calendar.getEvent(token, meeting.calendarEventId) });
          } catch (error) {
            // The token or the project (401, scope, API off): withCalendar retries or marks the calendar for reconnecting.
            if (!(error instanceof GoogleApiError) || ["unauthorized", "insufficient_scope", "api_disabled", "invalid_grant"].includes(error.kind)) {
              throw error;
            }
            readFailed += 1;
            readError ??= error.message;
            // Google busy, down or unreachable: stop for this run (what was read is still applied); one odd event: skip it.
            if (["rate_limited", "server", "network", "timeout"].includes(error.kind)) break;
          }
        }
        return out;
      },
      { ...deps, now: () => now.getTime() },
    );
  } catch (error) {
    result.failed += 1;
    if (error instanceof CalendarReconnectError) return { ...result, calendar: "reconnect" };
    if (error instanceof CalendarNotConnectedError) return { ...result, calendar: "not_connected" };
    const message = error instanceof GoogleApiError ? error.message : "Reading the company calendar failed.";
    await markCalendarSynced(db, connection.id, now, message);
    return result;
  }
  result.failed += readFailed;
  await markCalendarSynced(db, connection.id, now, readError);
  for (const { meeting, event } of read) {
    result.checked += 1;
    try {
      const done = await applyEvent(db, meeting, event, now);
      if (done === "cancelled") result.cancelled += 1;
      if (done === "moved") result.moved += 1;
    } catch (error) {
      result.failed += 1;
      console.error("Meetings sync: a change couldn't be applied", error instanceof Error ? error.name : "error");
    }
  }
  return result;
}

async function applyEvent(db: Database, meeting: Tracked, event: CalendarEvent | null, now: Date): Promise<"cancelled" | "moved" | "response" | null> {
  if (!event || event.status === "cancelled") return applyCancelled(db, meeting, now);
  const start = event.start ? new Date(event.start) : null;
  const end = event.end ? new Date(event.end) : null;
  if (start && end && end > start && (start.getTime() !== meeting.startsAt.getTime() || end.getTime() !== meeting.endsAt.getTime())) {
    return applyMoved(db, meeting, { start, end, updated: event.updated, meetLink: event.meetLink }, leadResponseOf(event, meeting.leadEmail), now);
  }
  const response = leadResponseOf(event, meeting.leadEmail);
  await db
    .update(meetings)
    .set({
      lastCheckedAt: now,
      googleUpdated: event.updated,
      ...(response !== meeting.leadResponse ? { leadResponse: response, updatedAt: now } : {}),
      // A Meet link Google hadn't finished making when the event was created arrives later.
      ...(event.meetLink && event.meetLink !== meeting.meetLink ? { meetLink: event.meetLink, updatedAt: now } : {}),
    })
    .where(eq(meetings.id, meeting.id));
  return response !== meeting.leadResponse ? "response" : null;
}

function leadResponseOf(event: CalendarEvent, leadEmail: string): string | null {
  return event.attendees.find((a) => a.email === leadEmail)?.responseStatus ?? null;
}

async function leadFor(db: Database, leadId: string) {
  const [lead] = await db
    .select({ mailingAddress: organizations.mailingAddress, phone: leads.phone })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  return lead ?? { mailingAddress: null, phone: null };
}

/**
 * A lead change by "Google Calendar" with `work` (the meeting's own update) in the
 * same transaction; a lead in Trash gets only the meeting's update, no row.
 */
async function changeWithMeeting(
  db: Database,
  leadId: string,
  change: Parameters<typeof applyLeadChangeInTx>[3],
  work: (tx: Parameters<Parameters<Database["transaction"]>[0]>[0]) => Promise<boolean>,
  /**
   * Unit 6.3: the audit row for a lead in Trash, which gets no lead change (and so no `lead.meeting_changed`
   * row): the meeting's own change, by Google Calendar.
   */
  trashAudit: { action: "meeting.moved_in_calendar" | "meeting.cancelled_in_calendar"; meeting: { id: string; leadId: string; title?: string | null }; before: Record<string, unknown>; after: Record<string, unknown> },
): Promise<boolean> {
  let applied: AppliedLeadChange | null = null;
  try {
    applied = await db.transaction(async (tx) => {
      const outcome = await applyLeadChangeInTx(tx, CALENDAR_ACTOR, leadId, change);
      if (!(await work(tx))) throw new Stale();
      return outcome;
    });
  } catch (error) {
    if (error instanceof Stale) return false;
    if (!(error instanceof NotFoundError)) throw error;
    // The lead is in Trash: keep the meeting's own record right, without a timeline row (the audit row still).
    return db.transaction(async (tx) => {
      const done = await work(tx);
      if (done) {
        await auditMeetingInTx(tx, { system: "calendar" }, trashAudit.action, trashAudit.meeting, {
          before: trashAudit.before,
          after: trashAudit.after,
          details: { leadInTrash: true },
        });
      }
      return done;
    });
  }
  try {
    await publishAppliedChange(db, CALENDAR_ACTOR, leadId, applied);
  } catch (error) {
    console.error("Meetings sync: the change was saved but couldn't be published live", error instanceof Error ? error.name : "error");
  }
  return true;
}

async function applyCancelled(db: Database, meeting: Tracked, now: Date): Promise<"cancelled" | null> {
  const lead = await leadFor(db, meeting.leadId);
  const when = meetingWhenText(meeting.startsAt, lead);
  const done = await changeWithMeeting(
    db,
    meeting.leadId,
    (current) => ({
      set: {},
      history: {
        kind: "meeting",
        fromStatus: current.status,
        toStatus: current.status,
        source: "calendar",
        note: `The meeting on ${when} was cancelled in Google Calendar.\nThe status stays ${statusLabel(current.status as LeadStatus)} until someone says what to log.`,
      },
    }),
    async (tx) => {
      const rows = await tx
        .update(meetings)
        .set({ status: "cancelled", cancelledAt: now, cancelledBy: "google", lastCheckedAt: now, updatedAt: now })
        .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "scheduled"), eq(meetings.startsAt, meeting.startsAt)))
        .returning({ id: meetings.id });
      return rows.length > 0;
    },
    { action: "meeting.cancelled_in_calendar", meeting, before: { status: "scheduled" }, after: { status: "cancelled", cancelledAt: now } },
  );
  return done ? "cancelled" : null;
}

async function applyMoved(
  db: Database,
  meeting: Tracked,
  next: { start: Date; end: Date; updated: string | null; meetLink: string | null },
  response: string | null,
  now: Date,
): Promise<"moved" | null> {
  const lead = await leadFor(db, meeting.leadId);
  const from = meetingWhenText(meeting.startsAt, lead);
  const to = meetingWhenText(next.start, lead);
  const done = await changeWithMeeting(
    db,
    meeting.leadId,
    (current) => {
      // The agreed time follows only when it was this meeting's time.
      const followsAgreed = current.agreedTime !== null && current.agreedTime.getTime() === meeting.startsAt.getTime();
      return {
        set: followsAgreed ? { agreedTime: next.start } : {},
        history: {
          kind: "meeting",
          fromStatus: current.status,
          toStatus: current.status,
          source: "calendar",
          note: `The meeting was moved in Google Calendar from ${from} to ${to}.${followsAgreed ? "\nThe agreed time is now the new time." : ""}`,
        },
      };
    },
    async (tx) => {
      const rows = await tx
        .update(meetings)
        .set({
          startsAt: next.start,
          endsAt: next.end,
          googleUpdated: next.updated,
          leadResponse: response,
          ...(next.meetLink ? { meetLink: next.meetLink } : {}),
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "scheduled"), eq(meetings.startsAt, meeting.startsAt)))
        .returning({ id: meetings.id });
      return rows.length > 0;
    },
    {
      action: "meeting.moved_in_calendar",
      meeting,
      before: { startsAt: meeting.startsAt, endsAt: meeting.endsAt },
      after: { startsAt: next.start, endsAt: next.end },
    },
  );
  return done ? "moved" : null;
}
