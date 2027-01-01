import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, meetings, organizations } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import {
  bookingDays,
  DEFAULT_MEETING_DURATION,
  freeSlots,
  isMeetingDuration,
  isMeetingOutcome,
  isOfferedSlot,
  MEETING_OUTCOME_LABELS,
  meetingDescription,
  meetingTitle,
  meetingWhenText,
  meetingZone,
  parseGuests,
  type BookingSlots,
  type MeetingOutcome,
  type MeetingView,
} from "@/lib/meetings";
import { formatPhone } from "@/lib/phone";
import { isChoosableStatus, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { dateIn, easternDate, easternInstant, addDays, zoneInstant } from "@/lib/time";
import { requireUser, type CurrentUser } from "./auth";
import { companyCalendarEmail, withCalendar } from "./calendar-connect";
import { loadCompanyPhone } from "./company-settings";
import {
  AddressUnsubscribedError,
  ConflictError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotFoundError,
} from "./errors";
import { GoogleApiError, type GoogleClient } from "./google-api";
import type { CalendarClient, CalendarEvent, SendUpdates } from "./google-calendar";
import { auditMeetingInTx } from "./audit-lead";
import { canEditLead } from "./lead-access";
import { changeLeadStatusForMeeting, visibleTo, writeLeadChange, type Tx } from "./leads";
import { queryMeeting, queryMeetings, queryTodayMeetings, type MeetingsQuery } from "./meeting-views";
import { assertAddressEmailable, assertAddressNotUnsubscribed, assertEmailAllowed } from "./outreach";
import { crmPublicUrl } from "./public-url";

/**
 * Meetings booked from the CRM (unit 5.6; done rules docs/done/meetings.md
 * 2–4 and all-features.md 2), since unit 3.19a all on the company meetings
 * calendar (docs/done/company-calendar.md 1, 3 and 4; it wins where the two
 * differ): every meeting, from any rep's lead, is created on that one
 * calendar (Hunza's, src/server/calendar-connect.ts) with its account as
 * organizer; the invite goes to the lead and any guest typed, not to the rep.
 * The meeting's row keeps who booked it (`organizerId`, the booking credit)
 * so the record, Today and Meetings show it to them, and its lead's rep.
 *
 * - **Booking (rule 2).** `getBookingSlots` reads the company calendar's busy
 *   times (`freebusy.query` on its primary calendar) and offers free slots on the
 *   lead's next ten working days, 9 AM to 5 PM in the lead's zone (Eastern
 *   when the lead's zone isn't known, said so on screen); the screen shows
 *   each in US Eastern and the lead's time. `bookMeeting` checks the pick is still
 *   free, creates the event on the company calendar (the lead's person as guest,
 *   any extra guests, a Google Meet link, the organization in the title, the
 *   CRM link in the description) and lets Google send the invite
 *   (`sendUpdates=all`; the CRM sends no email of its own, so the shared
 *   sender's rules hold: the description is signed ProperlyPR, never the
 *   rep). Then, through the same status change as "Change status with a note"
 *   (`changeLeadStatusForMeeting`), the lead moves to Meeting booked with the
 *   meeting time as the agreed time, so the 3.7c Meeting booked follow-up
 *   starts as it always does; the meeting's row is written in that transaction.
 * - **Refusals (all-features 2).** An invite and its updates are emails to
 *   the lead, so every email refusal applies, on the server, before Google is
 *   asked and again under the lead's lock: not found or in Trash, another
 *   rep's lead, do not call, paused by a do-not-call phone, do not email,
 *   "Email allowed" No, an unsubscribed address; and each extra guest's
 *   address through the dock's address check (`assertAddressEmailable`).
 * - **Changes (rule 3).** Reschedule (the lead's rep or an admin, before it
 *   ends) moves the Google event (Google tells the guests) and logs Meeting booked again
 *   with the new time (the follow-up restarts with it, as 3.7c does). Cancel
 *   deletes the event and logs what the rep chose: Missed meeting, another
 *   status, or nothing (a `meeting` row). A cancel for a lead that may no
 *   longer be emailed sends no cancellation (`sendUpdates=none`). Changes made
 *   in Google Calendar come back through the meetings job
 *   (src/server/meetings-sync.ts).
 * - **No longer synced (company-calendar.md 4).** A meeting booked before
 *   3.19a on a rep's own calendar (`calendar` 'rep'), or on a company
 *   calendar account since replaced, is never sent to Google again: it can't
 *   be moved; Cancel only marks it cancelled in the CRM (its event is left as
 *   it is, and the note says so); its outcome is logged as for any meeting.
 *   Every Google request on a meeting also checks, with the token in hand,
 *   that the meeting is on the calendar that token is for.
 * - **Outcome (rule 4).** Held, no-show or rescheduled, by the lead's rep or
 *   an admin once the meeting has started; a no-show can log Missed meeting too.
 *
 * Every exported function starts with `requireUser()`.
 */

interface Deps {
  now?: () => number;
  client?: GoogleClient | null;
  calendar?: CalendarClient | null;
}

const NOT_FOUND = "That meeting no longer exists, or its lead isn't yours to see.";

type Reader = Database | Tx;

interface InviteTarget {
  id: string;
  organizationName: string;
  personName: string | null;
  mailingAddress: string | null;
  phone: string | null;
  assignedRepId: string | null;
  status: LeadStatus;
  leadEmail: string;
}

/** Every refusal for emailing the lead (an invite or an update is one), then the lead's own address. */
async function inviteTarget(reader: Reader, user: CurrentUser, leadId: string): Promise<InviteTarget> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [row] = await reader
    .select({
      id: leads.id,
      organizationName: organizations.name,
      personName: leads.personName,
      mailingAddress: organizations.mailingAddress,
      phone: leads.phone,
      assignedRepId: leads.assignedRepId,
      status: leads.status,
      workingEmail: leads.workingEmail,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), visibleTo(user)))
    .limit(1);
  if (!row) throw new NotFoundError();
  if (!canEditLead(user, row.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can book or change its meetings.");
  }
  await assertEmailAllowed(reader, leadId);
  const email = row.workingEmail?.trim().toLowerCase() ?? "";
  if (!email) throw new InvalidInputError("Add the lead's working email first: the invite goes there.");
  await assertAddressNotUnsubscribed(reader, email);
  return { ...row, status: row.status as LeadStatus, leadEmail: email };
}

async function assertGuestsEmailable(reader: Reader, guests: string[]): Promise<void> {
  for (const guest of guests) await assertAddressEmailable(reader, guest);
}

/** Everyone the meeting's invite went to: the lead's address on the event (it may differ from today's working email) and the extra guests. */
function invitedOf(meeting: { leadEmail: string; guests: string[] }): string[] {
  return [meeting.leadEmail, ...meeting.guests];
}

/**
 * Moving a meeting emails every guest (Google's update), so each address
 * already on it is checked again: one may since have become a blocked lead's.
 * Refused with the same error class, naming the address.
 */
async function assertBookedGuestsEmailable(reader: Reader, guests: string[]): Promise<void> {
  for (const guest of guests) {
    try {
      await assertAddressEmailable(reader, guest);
    } catch (error) {
      if (!(isEmailRefusal(error) || error instanceof ForbiddenError)) throw error;
      const message = `The guest ${guest} on this meeting may not be emailed now (${(error as Error).message}) Moving the meeting would email them, so cancel it instead and book again without them.`;
      if (error instanceof DoNotCallError) throw new DoNotCallError(message);
      if (error instanceof DoNotEmailError) throw new DoNotEmailError(message);
      throw new ForbiddenError(message);
    }
  }
}

/** An email refusal (as opposed to "not found" or "not yours"): the address may not be emailed now. */
function isEmailRefusal(error: unknown): boolean {
  return error instanceof DoNotCallError || error instanceof DoNotEmailError || error instanceof AddressUnsubscribedError;
}

/**
 * Whether Google may email everyone on the meeting now: the lead and every
 * extra guest (a guest's address may since have become a blocked lead's).
 * When not, a cancellation goes to nobody (`sendUpdates=none`).
 */
async function mayEmailEveryone(db: Database, user: CurrentUser, leadId: string, guests: string[]): Promise<boolean> {
  try {
    await inviteTarget(db, user, leadId);
  } catch (error) {
    if (isEmailRefusal(error) || error instanceof InvalidInputError) return false;
    throw error;
  }
  try {
    await assertGuestsEmailable(db, guests);
  } catch (error) {
    // Do not call, paused, a Trash lead's address (ForbiddenError), do not email, unsubscribed: nobody is emailed.
    if (isEmailRefusal(error) || error instanceof ForbiddenError) return false;
    throw error;
  }
  return true;
}

/** One upcoming meeting per lead: book again only after it is cancelled or over. */
async function assertNoUpcoming(reader: Reader, leadId: string, now: Date): Promise<void> {
  const rows = await reader
    .select({ endsAt: meetings.endsAt })
    .from(meetings)
    .where(and(eq(meetings.leadId, leadId), eq(meetings.status, "scheduled")));
  if (rows.some((r) => r.endsAt.getTime() > now.getTime())) {
    throw new ConflictError("This lead already has a meeting booked. Reschedule or cancel it instead.");
  }
}

/** Busy ranges with [range.start, range.end) taken out (a range around it splits in two). */
export function withoutRange(busy: { start: string; end: string }[], range: { start: Date; end: Date }): { start: string; end: string }[] {
  const cutStart = range.start.getTime();
  const cutEnd = range.end.getTime();
  return busy.flatMap((b) => {
    const start = Date.parse(b.start);
    const end = Date.parse(b.end);
    if (!(start < cutEnd && end > cutStart)) return [b];
    const parts: { start: string; end: string }[] = [];
    if (start < cutStart) parts.push({ start: b.start, end: range.start.toISOString() });
    if (end > cutEnd) parts.push({ start: range.end.toISOString(), end: b.end });
    return parts;
  });
}

function busyWindow(days: string[], zone: string, now: Date): { timeMin: string; timeMax: string } {
  const last = days[days.length - 1] ?? dateIn(now, zone);
  return { timeMin: now.toISOString(), timeMax: zoneInstant(zone, addDays(last, 1), 0, 0).toISOString() };
}

/** The meeting's event is on another calendar than the company calendar now connected (`email`). */
function otherCalendarError(meeting: { organizerEmail: string }): ConflictError {
  return new ConflictError(
    `This meeting is on ${meeting.organizerEmail}'s Google Calendar, which is no longer the company meetings calendar, so the CRM can't change it there. Change it in that calendar, or cancel it here and book again.`,
  );
}

/** Throws unless the meeting's event is on the calendar the token in hand is for. */
function assertOnCalendar(meeting: { organizerEmail: string }, email: string): void {
  if (meeting.organizerEmail.toLowerCase() !== email.toLowerCase()) throw otherCalendarError(meeting);
}

async function slotsFor(
  db: Database,
  lead: { mailingAddress: string | null; phone: string | null },
  durationMinutes: number,
  now: Date,
  deps: Deps,
  { onlyDate, ignore, meeting }: { onlyDate?: string; ignore?: { start: Date; end: Date }; meeting?: { organizerEmail: string } } = {},
): Promise<BookingSlots> {
  const { zone, known } = meetingZone(lead);
  const days = onlyDate ? [onlyDate] : bookingDays(now, zone);
  const window = busyWindow(days, zone, now);
  // Company-calendar.md 1–2: the company calendar's busy times, whoever books.
  const { busy, email } = await withCalendar(
    db,
    async (token, calendar, organizer) => {
      if (meeting) assertOnCalendar(meeting, organizer);
      return { busy: await calendar.freeBusy(token, window), email: organizer };
    },
    deps,
  );
  // Rescheduling: the meeting's own time isn't "busy" for itself.
  // Google merges back-to-back busy periods, so the meeting's own range is cut out of whatever range holds it.
  const others = ignore ? withoutRange(busy, ignore) : busy;
  return {
    zone,
    zoneKnown: Boolean(known),
    durationMinutes,
    days: freeSlots({ busy: others, now, zone, days, durationMinutes }),
    organizerEmail: email,
  };
}

function durationOf(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_MEETING_DURATION;
  const n = typeof value === "string" ? Number(value) : value;
  if (!isMeetingDuration(n)) throw new InvalidInputError("Choose 15, 30, 45 or 60 minutes.");
  return n;
}

/**
 * Rule 2: the free slots for booking a meeting with this lead (or, with
 * `meetingId`, for moving that meeting: its own length, its own time not
 * counted as busy, the "one upcoming meeting" check skipped).
 */
export async function getBookingSlots(
  leadId: string,
  input: { durationMinutes?: unknown; meetingId?: string | null } = {},
  deps: Deps = {},
): Promise<BookingSlots> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date((deps.now ?? Date.now)());
  const lead = await inviteTarget(db, user, leadId);
  if (input.meetingId) {
    const meeting = await changeableMeeting(db, user, input.meetingId, now);
    if (meeting.leadId !== lead.id) throw new NotFoundError(NOT_FOUND);
    assertMovable(meeting);
    const minutes = Math.round((meeting.endsAt.getTime() - meeting.startsAt.getTime()) / 60_000);
    return slotsFor(db, lead, minutes, now, deps, { ignore: { start: meeting.startsAt, end: meeting.endsAt }, meeting });
  }
  await assertNoUpcoming(db, lead.id, now);
  return slotsFor(db, lead, durationOf(input.durationMinutes), now, deps);
}

/** The pick must be one of the free slots now (still free, inside the lead's working day, not too soon). */
async function checkPick(
  db: Database,
  lead: InviteTarget,
  start: unknown,
  durationMinutes: number,
  now: Date,
  deps: Deps,
  moving?: { ignore: { start: Date; end: Date }; meeting: { organizerEmail: string } },
): Promise<{ start: Date; end: Date; zone: string }> {
  const ms = typeof start === "string" ? Date.parse(start) : NaN;
  if (!Number.isFinite(ms)) throw new InvalidInputError("Pick one of the free times.");
  const iso = new Date(ms).toISOString();
  const { zone } = meetingZone(lead);
  const date = dateIn(iso, zone);
  // Only the working days the panel offers (no weekend, nothing past the ten days).
  if (!bookingDays(now, zone).includes(date)) {
    throw new ConflictError("That time isn't free any more, or is outside the lead's working day. Pick another time.");
  }
  const slots = await slotsFor(db, lead, durationMinutes, now, deps, { onlyDate: date, ...moving });
  const slot = isOfferedSlot(slots.days, iso);
  if (!slot) throw new ConflictError("That time isn't free any more, or is outside the lead's working day. Pick another time.");
  return { start: new Date(slot.start), end: new Date(slot.end), zone };
}

async function crmLink(leadId: string, organizationId: string | null): Promise<string | null> {
  const base = await crmPublicUrl();
  if (!base) return null;
  return organizationId ? `${base}/organizations/${organizationId}` : `${base}/organizations?lead=${leadId}`;
}

async function organizationOf(db: Database, leadId: string): Promise<string | null> {
  const [row] = await db.select({ id: leads.organizationId }).from(leads).where(eq(leads.id, leadId)).limit(1);
  return row?.id ?? null;
}

function guestsText(leadEmail: string, guests: string[]): string {
  return [leadEmail, ...guests].join(", ");
}

/**
 * Rule 2: books the meeting. `start` is one of `getBookingSlots`' starts;
 * `guests` the extra addresses. Returns the meeting.
 */
export async function bookMeeting(
  leadId: string,
  input: { start?: unknown; durationMinutes?: unknown; guests?: unknown },
  deps: Deps = {},
): Promise<MeetingView> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date((deps.now ?? Date.now)());
  const durationMinutes = durationOf(input.durationMinutes);
  const lead = await inviteTarget(db, user, leadId);
  await assertNoUpcoming(db, lead.id, now);
  // The company calendar's own account is the organizer, so it is never a guest too.
  // The rep who books is not added: the invite goes to the lead and the guests typed (company-calendar.md 1).
  const parsed = parseGuests(input.guests ?? [], { leadEmail: lead.leadEmail, organizerEmail: await companyCalendarEmail(db) });
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const guests = parsed.guests;
  await assertGuestsEmailable(db, guests);
  const pick = await checkPick(db, lead, input.start, durationMinutes, now, deps);

  const organizationId = await organizationOf(db, lead.id);
  const companyPhone = await loadCompanyPhone(db);
  const title = meetingTitle(lead.organizationName);
  const { event, organizerEmail } = await withCalendar(
    db,
    async (token, calendar, organizer) => ({
      organizerEmail: organizer,
      event: await calendar.insertEvent(token, {
        summary: title,
        description: meetingDescription({
          organizationName: lead.organizationName,
          crmLink: await crmLink(lead.id, organizationId),
          companyPhone: companyPhone ? formatPhone(companyPhone) : null,
        }),
        start: pick.start.toISOString(),
        end: pick.end.toISOString(),
        timeZone: pick.zone,
        attendees: [lead.leadEmail, ...guests],
        requestId: randomUUID(),
      }),
    }),
    deps,
  );

  const meetingId = randomUUID();
  const when = meetingWhenText(pick.start, lead);
  const note = [
    `Meeting booked for ${when} on the company calendar (${organizerEmail}), with a Google Meet link.`,
    `Invite sent by Google Calendar to ${guestsText(lead.leadEmail, guests)}.`,
  ].join("\n");
  try {
    await changeLeadStatusForMeeting(db, user, lead.id, "meeting_booked", note, {
      agreedTime: pick.start,
      inTx: async (tx) => {
        // Again under the lead's lock: it may have become do not call or do not email meanwhile.
        await inviteTarget(tx, user, lead.id);
        await assertGuestsEmailable(tx, guests);
        await assertNoUpcoming(tx, lead.id, now);
        await tx.insert(meetings).values({
          id: meetingId,
          leadId: lead.id,
          // Who booked it (the booking credit); the event's organizer is the company calendar's account.
          organizerId: user.id,
          organizerEmail,
          calendar: "company",
          calendarEventId: event.id,
          meetLink: event.meetLink,
          htmlLink: event.htmlLink,
          title,
          startsAt: pick.start,
          endsAt: pick.end,
          leadEmail: lead.leadEmail,
          guests,
          leadResponse: leadResponseOf(event, lead.leadEmail),
          googleUpdated: event.updated,
          lastCheckedAt: now,
          createdById: user.id,
        });
        // Unit 6.3 (done rule platform.md 7).
        await auditMeetingInTx(tx, user, "meeting.booked", { id: meetingId, leadId: lead.id, title }, {
          after: { startsAt: pick.start, endsAt: pick.end, organizerEmail, guests },
        });
      },
    });
  } catch (error) {
    // Nothing was saved: take the event off the calendar again. A lead that may no longer be emailed gets no cancellation.
    // (ForbiddenError: a guest's address is now a Trash lead's, or the lead is another rep's now; nobody is told then either.)
    const blocked = isEmailRefusal(error) || error instanceof ForbiddenError;
    await removeEventQuietly(db, { organizerEmail }, event.id, blocked ? "none" : "all", deps);
    throw error;
  }
  const view = await queryMeeting(db, user, visibleTo(user), meetingId, { now });
  if (!view) throw new NotFoundError(NOT_FOUND);
  return view;
}

function leadResponseOf(event: CalendarEvent, leadEmail: string): string | null {
  return event.attendees.find((a) => a.email === leadEmail)?.responseStatus ?? null;
}

async function removeEventQuietly(
  db: Database,
  meeting: { organizerEmail: string },
  eventId: string,
  sendUpdates: SendUpdates,
  deps: Deps,
): Promise<void> {
  try {
    await withCalendar(
      db,
      (token, calendar, email) => {
        assertOnCalendar(meeting, email);
        return calendar.deleteEvent(token, eventId, { sendUpdates });
      },
      deps,
    );
  } catch (error) {
    console.error("Meetings: an event whose booking failed couldn't be removed from the calendar", error instanceof GoogleApiError ? error.kind : "error");
  }
}

type MeetingRow = typeof meetings.$inferSelect;

/** A meeting of a lead the person may see, or NotFoundError. */
async function visibleMeeting(db: Database, user: CurrentUser, meetingId: string): Promise<MeetingRow & { assignedRepId: string | null }> {
  if (!isUuid(meetingId)) throw new NotFoundError(NOT_FOUND);
  const [row] = await db
    .select({ meeting: meetings, assignedRepId: leads.assignedRepId })
    .from(meetings)
    .innerJoin(leads, eq(meetings.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(meetings.id, meetingId), visibleTo(user)))
    .limit(1);
  if (!row) throw new NotFoundError(NOT_FOUND);
  return { ...row.meeting, assignedRepId: row.assignedRepId };
}

/**
 * A meeting the person may move or cancel: its lead is theirs to change (the
 * lead's rep or an admin; since 3.19a the event is on the company calendar,
 * not the booker's), still scheduled and not over.
 */
async function changeableMeeting(db: Database, user: CurrentUser, meetingId: string, now: Date) {
  const meeting = await visibleMeeting(db, user, meetingId);
  if (!canEditLead(user, meeting.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can change its meetings.");
  }
  if (meeting.status !== "scheduled") throw new ConflictError("This meeting was cancelled already.");
  if (meeting.endsAt.getTime() <= now.getTime()) throw new ConflictError("This meeting is over. Log how it went instead.");
  return meeting;
}

/** Company-calendar.md 4: a meeting booked on a rep's own calendar before 3.19a is no longer changed in Google. */
function assertMovable(meeting: { calendar: string; organizerEmail: string }): void {
  if (meeting.calendar !== "company") {
    throw new ConflictError(
      `This meeting is on ${meeting.organizerEmail}'s own Google Calendar, from before every meeting went on the company calendar. The CRM no longer changes it there, so it can't be moved from here: cancel it here and book again on the company calendar.`,
    );
  }
}

/**
 * Whether the meeting is one the CRM still reads and changes in Google: on
 * the company calendar, and on the account connected now (or none is
 * connected, in which case asking Google says so).
 */
function isSynced(meeting: { calendar: string; organizerEmail: string }, currentEmail: string | null): boolean {
  return meeting.calendar === "company" && (currentEmail === null || currentEmail.toLowerCase() === meeting.organizerEmail.toLowerCase());
}

/** Rule 3: moves the meeting to another free slot; Google tells the guests; the lead logs Meeting booked again with the new time. */
export async function rescheduleMeeting(meetingId: string, input: { start?: unknown }, deps: Deps = {}): Promise<MeetingView> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date((deps.now ?? Date.now)());
  const meeting = await changeableMeeting(db, user, meetingId, now);
  assertMovable(meeting);
  const lead = await inviteTarget(db, user, meeting.leadId);
  await assertBookedGuestsEmailable(db, invitedOf(meeting));
  const minutes = Math.round((meeting.endsAt.getTime() - meeting.startsAt.getTime()) / 60_000);
  const old = { start: meeting.startsAt, end: meeting.endsAt };
  const pick = await checkPick(db, lead, input.start, minutes, now, deps, { ignore: old, meeting });
  if (pick.start.getTime() === old.start.getTime()) throw new InvalidInputError("That is the meeting's time already. Pick another time.");

  const event = await withCalendar(
    db,
    (token, calendar, email) => {
      assertOnCalendar(meeting, email);
      return calendar.patchEvent(
        token,
        meeting.calendarEventId,
        { start: pick.start.toISOString(), end: pick.end.toISOString(), timeZone: pick.zone },
        { sendUpdates: "all" },
      );
    },
    deps,
  );
  const note = `Meeting moved from ${meetingWhenText(old.start, lead)} to ${meetingWhenText(pick.start, lead)}. Google Calendar told the guests.`;
  try {
    await changeLeadStatusForMeeting(db, user, lead.id, "meeting_booked", note, {
      agreedTime: pick.start,
      inTx: async (tx) => {
        await inviteTarget(tx, user, lead.id);
        await assertBookedGuestsEmailable(tx, invitedOf(meeting));
        await tx
          .update(meetings)
          .set({ startsAt: pick.start, endsAt: pick.end, googleUpdated: event.updated, lastCheckedAt: now, updatedAt: now })
          .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "scheduled")));
        await auditMeetingInTx(tx, user, "meeting.rescheduled", meeting, {
          before: { startsAt: old.start, endsAt: old.end },
          after: { startsAt: pick.start, endsAt: pick.end },
        });
      },
    });
  } catch (error) {
    try {
      await withCalendar(
        db,
        (token, calendar, email) => {
          assertOnCalendar(meeting, email);
          return calendar.patchEvent(
            token,
            meeting.calendarEventId,
            { start: old.start.toISOString(), end: old.end.toISOString(), timeZone: pick.zone },
            { sendUpdates: "none" },
          );
        },
        deps,
      );
    } catch {
      console.error("Meetings: a move that failed to save couldn't be put back on the calendar");
    }
    throw error;
  }
  const view = await queryMeeting(db, user, visibleTo(user), meeting.id, { now });
  if (!view) throw new NotFoundError(NOT_FOUND);
  return view;
}

/** What the rep logs for a cancelled meeting (rule 3): Missed meeting, another status, or nothing ("keep"). */
export type CancelAnswer = "keep" | LeadStatus;

function parseAnswer(value: unknown): CancelAnswer {
  if (value === "keep") return "keep";
  // Unit 3.18: never the retired Requested more info.
  if (isChoosableStatus(value) && value !== "meeting_booked") return value;
  throw new InvalidInputError("Choose Missed meeting, another status, or keep the status as it is.");
}

function cleanExtra(note: unknown): string {
  if (note === undefined || note === null) return "";
  if (typeof note !== "string") throw new InvalidInputError("The note must be text.");
  const text = note.trim();
  if (text.length > 1000) throw new InvalidInputError("Keep the note under 1,000 characters.");
  return text;
}

/** Logs `answer` with `note` and runs `inTx` in the same transaction. */
async function logAnswer(db: Database, user: CurrentUser, leadId: string, answer: CancelAnswer, note: string, inTx: (tx: Tx) => Promise<void>) {
  if (answer === "keep") {
    await writeLeadChange(
      db,
      user,
      leadId,
      (lead) => ({ set: {}, history: { kind: "meeting", fromStatus: lead.status, toStatus: lead.status, note, source: "manual" } }),
      { inTx },
    );
    return;
  }
  await changeLeadStatusForMeeting(db, user, leadId, answer, note, { inTx });
}

function answerLine(answer: CancelAnswer, current: LeadStatus): string {
  return answer === "keep" ? `The status stays ${statusLabel(current)}.` : `Logged ${statusLabel(answer)}.`;
}

/**
 * Rule 3: cancels the meeting from the CRM. Google deletes the event on the
 * company calendar and tells the guests (nobody, when the lead or any extra
 * guest may no longer be emailed); then the rep's answer is logged. A meeting
 * no longer synced (company-calendar.md 4) is only marked cancelled in the
 * CRM: its event is left untouched and nobody is told, as the note says.
 */
export async function cancelMeeting(meetingId: string, input: { answer?: unknown; note?: unknown }, deps: Deps = {}): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date((deps.now ?? Date.now)());
  const meeting = await changeableMeeting(db, user, meetingId, now);
  const answer = parseAnswer(input.answer);
  const extra = cleanExtra(input.note);
  const synced = isSynced(meeting, await companyCalendarEmail(db));
  const emailable = synced && (await mayEmailEveryone(db, user, meeting.leadId, invitedOf(meeting)));
  if (synced) {
    await withCalendar(
      db,
      (token, calendar, email) => {
        assertOnCalendar(meeting, email);
        return calendar.deleteEvent(token, meeting.calendarEventId, { sendUpdates: emailable ? "all" : "none" });
      },
      deps,
    );
  }
  const [lead] = await db
    .select({ status: leads.status, mailingAddress: organizations.mailingAddress, phone: leads.phone })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, meeting.leadId))
    .limit(1);
  const how = !synced
    ? ` It was on ${meeting.organizerEmail}'s Google Calendar, which the CRM no longer changes: the event there was left as it is and nobody was told. Remove it in that calendar if it is still there.`
    : emailable
      ? " Google Calendar told the guests."
      : " Google Calendar sent no cancellation: the lead or a guest may not be emailed.";
  const note = [
    `Meeting on ${meetingWhenText(meeting.startsAt, lead)} cancelled in the CRM.${how}`,
    answerLine(answer, lead.status as LeadStatus),
    extra,
  ]
    .filter(Boolean)
    .join("\n");
  await logAnswer(db, user, meeting.leadId, answer, note, async (tx) => {
    await tx
      .update(meetings)
      .set({
        status: "cancelled",
        cancelledAt: now,
        cancelledBy: "crm",
        cancelledById: user.id,
        cancelAnsweredAt: now,
        cancelAnsweredById: user.id,
        lastCheckedAt: now,
        updatedAt: now,
      })
      .where(eq(meetings.id, meeting.id));
    await auditMeetingInTx(tx, user, "meeting.cancelled", meeting, {
      before: { status: meeting.status },
      after: { status: "cancelled", cancelledAt: now },
      details: { answer },
    });
  });
}

/** Rule 3: the rep's answer to a meeting cancelled in Google Calendar (the CRM asked; it changed nothing on its own). */
export async function answerCancelledMeeting(meetingId: string, input: { answer?: unknown; note?: unknown }): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date();
  const meeting = await visibleMeeting(db, user, meetingId);
  if (!canEditLead(user, meeting.assignedRepId)) throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can answer.");
  if (meeting.status !== "cancelled" || meeting.cancelledBy !== "google") throw new ConflictError("This meeting wasn't cancelled in Google Calendar.");
  if (meeting.cancelAnsweredAt) throw new ConflictError("Someone has answered this already.");
  const answer = parseAnswer(input.answer);
  const extra = cleanExtra(input.note);
  const [lead] = await db
    .select({ status: leads.status, mailingAddress: organizations.mailingAddress, phone: leads.phone })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, meeting.leadId))
    .limit(1);
  const note = [`Answered the cancellation of the meeting on ${meetingWhenText(meeting.startsAt, lead)}.`, answerLine(answer, lead.status as LeadStatus), extra]
    .filter(Boolean)
    .join("\n");
  await logAnswer(db, user, meeting.leadId, answer, note, async (tx) => {
    const done = await tx
      .update(meetings)
      .set({ cancelAnsweredAt: now, cancelAnsweredById: user.id, updatedAt: now })
      .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "cancelled")))
      .returning({ id: meetings.id, answered: meetings.cancelAnsweredAt });
    if (!done.length) throw new ConflictError("This meeting changed meanwhile. Reload and try again.");
    await auditMeetingInTx(tx, user, "meeting.cancellation_answered", meeting, {
      before: { cancelAnsweredAt: null },
      after: { cancelAnsweredAt: now },
      details: { answer },
    });
  });
}

/**
 * Rule 4: how the meeting went (held, no-show, rescheduled), by anyone who
 * may change the lead (its rep or an admin), once it has started.
 * `missedMeeting` with a no-show also logs Missed meeting (its follow-up starts).
 */
export async function logMeetingOutcome(
  meetingId: string,
  input: { outcome?: unknown; note?: unknown; missedMeeting?: unknown },
  deps: Deps = {},
): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date((deps.now ?? Date.now)());
  const meeting = await visibleMeeting(db, user, meetingId);
  if (!canEditLead(user, meeting.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can log how its meeting went.");
  }
  if (meeting.status !== "scheduled") throw new ConflictError("This meeting was cancelled.");
  if (meeting.startsAt.getTime() > now.getTime()) throw new ConflictError("This meeting hasn't started yet.");
  if (!isMeetingOutcome(input.outcome)) throw new InvalidInputError("Choose Held, No-show or Rescheduled.");
  const outcome: MeetingOutcome = input.outcome;
  const extra = cleanExtra(input.note);
  const [lead] = await db
    .select({ status: leads.status, mailingAddress: organizations.mailingAddress, phone: leads.phone })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, meeting.leadId))
    .limit(1);
  const alsoMissed = outcome === "no_show" && input.missedMeeting === true;
  const note = [`Meeting on ${meetingWhenText(meeting.startsAt, lead)}: ${MEETING_OUTCOME_LABELS[outcome]}.`, extra].filter(Boolean).join("\n");
  await logAnswer(db, user, meeting.leadId, alsoMissed ? "missed_meeting" : "keep", note, async (tx) => {
    const done = await tx
      .update(meetings)
      .set({ outcome, outcomeAt: now, outcomeById: user.id, updatedAt: now })
      .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "scheduled")))
      .returning({ id: meetings.id });
    // Cancelled meanwhile (the meetings job read a cancellation): nothing is logged.
    if (!done.length) throw new ConflictError("This meeting changed meanwhile. Reload and try again.");
    await auditMeetingInTx(tx, user, "meeting.outcome_logged", meeting, {
      before: { outcome: meeting.outcome ?? null },
      after: { outcome, outcomeAt: now },
      ...(alsoMissed ? { details: { alsoMissedMeeting: true } } : {}),
    });
  });
}

/** The Meetings page (rule 4). */
export async function listMeetings(query: MeetingsQuery): Promise<MeetingView[]> {
  const user = await requireUser();
  const db = await getDb();
  return queryMeetings(db, user, visibleTo(user), query);
}

/** Today's "Your meetings" (rule 4): the meetings the person booked or whose lead is theirs, on today's US Eastern day, and cancellations awaiting an answer. */
export async function getTodayMeetings({ now = new Date() }: { now?: Date } = {}): Promise<MeetingView[]> {
  const user = await requireUser();
  const db = await getDb();
  const today = easternDate(now);
  return queryTodayMeetings(db, user, visibleTo(user), {
    dayStart: easternInstant(today),
    dayEnd: easternInstant(addDays(today, 1)),
    now,
  });
}
