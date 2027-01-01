import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadTracks, leads, meetings, organizations } from "@/db/schema";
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
  type PendingSlotView,
} from "@/lib/meetings";
import type { LeadSummary } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { isChoosableStatus, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import type { TaskInput } from "@/lib/tasks";
import { dateIn, easternDate, easternInstant, addDays, formatEasternMoment, zoneInstant } from "@/lib/time";
import { requireUser, type CurrentUser } from "./auth";
import { companyCalendarEmail, companyCalendarState, withCalendar } from "./calendar-connect";
import { loadCompanyPhone } from "./company-settings";
import {
  AddressUnsubscribedError,
  ConflictError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  isExpectedError,
  NotFoundError,
} from "./errors";
import { GoogleApiError, type GoogleClient } from "./google-api";
import type { CalendarClient, CalendarEvent, SendUpdates } from "./google-calendar";
import { auditMeetingInTx } from "./audit-lead";
import { canEditLead } from "./lead-access";
import { followUpInviteSentInTx, publishFollowUp, type FollowUpResult } from "./follow-up";
import {
  changeLeadStatusForMeeting,
  changeLeadStatusReporting,
  visibleTo,
  writeLeadChange,
  type StatusChangeOptions,
  type StatusChangeResult,
  type Tx,
} from "./leads";
import { queryMeeting, queryMeetings, queryPendingSlots, queryTodayMeetings, type MeetingsQuery } from "./meeting-views";
import { loadNextStep } from "./next-step";
import { assertAddressEmailable, assertAddressNotUnsubscribed, assertEmailAllowed } from "./outreach";
import { crmPublicUrl } from "./public-url";
// Unit 8.4: the fixed clock, calendar writes that reconcile before retrying, and the slot's uncertainty notes.
import { now as clockNow } from "@/lib/clock";
import type { CalendarConnection } from "@/lib/meeting-state";
import { calendarEventIdFor, CalendarUncertainError, createOrAdoptEvent, eventMatchesSlot, isUnclearAnswer, MAX_EVENT_ATTEMPTS } from "./meeting-calendar-write";
import { isCalendarUncertain, recordCalendarReconciled, recordCalendarUncertain } from "./meeting-state";

/** Unit 8.4: the fixed clock (src/lib/clock.ts) in milliseconds, for the `deps.now` fallbacks below. */
const nowMs = (): number => clockNow().getTime();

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
  const now = new Date((deps.now ?? nowMs)());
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
  // Unit 8.4: the fixed clock (src/lib/clock.ts) unless a test passes its own.
  const now = new Date((deps.now ?? nowMs)());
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

  const { event, organizerEmail, title, adopted } = await insertCompanyEvent(db, user, lead, pick, guests, deps);

  const meetingId = randomUUID();
  const when = meetingWhenText(pick.start, lead);
  const note = [
    `Meeting booked for ${when} on the company calendar (${organizerEmail}), with a Google Meet link.`,
    `Invite sent by Google Calendar to ${guestsText(lead.leadEmail, guests)}.`,
  ].join("\n");
  let inviteDone: FollowUpResult | null = null;
  try {
    await changeLeadStatusForMeeting(db, user, lead.id, "meeting_booked", note, {
      agreedTime: pick.start,
      inTx: async (tx) => {
        // Again under the lead's lock: it may have become do not call or do not email meanwhile.
        await inviteTarget(tx, user, lead.id);
        await assertGuestsEmailable(tx, guests);
        await assertNoUpcoming(tx, lead.id, now);
        await tx.insert(meetings).values(
          meetingRow({ id: meetingId, leadId: lead.id, creditId: user.id, userId: user.id, organizerEmail, event, title, pick, leadEmail: lead.leadEmail, guests, now }),
        );
        await settleAdopted(tx, user, adopted, { leadId: lead.id, startsAt: pick.start, eventId: event.id, organizerEmail });
        // Unit 6.3 (done rule platform.md 7).
        await auditMeetingInTx(tx, user, "meeting.booked", { id: meetingId, leadId: lead.id, title }, {
          after: { startsAt: pick.start, endsAt: pick.end, organizerEmail, guests },
        });
        // R04/R05 (Run 3): Google sent the invite, so the Meeting booked track's invite step is done (the one
        // matching action), and the reminders whose time has passed are skipped.
        inviteDone = await followUpInviteSentInTx(tx, { leadId: lead.id, by: user, why: inviteSentWhy(lead.leadEmail, guests) });
      },
    });
  } catch (error) {
    // Nothing was saved: take the event off the calendar again. A lead that may no longer be emailed gets no cancellation.
    // (ForbiddenError: a guest's address is now a Trash lead's, or the lead is another rep's now; nobody is told then either.)
    // Unit 8.4: an adopted event was made by an earlier request (perhaps one that saved it): it is never removed here.
    const blocked = isEmailRefusal(error) || error instanceof ForbiddenError;
    if (!adopted) await removeEventQuietly(db, { organizerEmail }, event.id, blocked ? "none" : "all", deps);
    throw error;
  }
  await publishInviteStep(db, lead.id, inviteDone);
  const view = await queryMeeting(db, user, visibleTo(user), meetingId, { now });
  if (!view) throw new NotFoundError(NOT_FOUND);
  return view;
}

/** "invite sent by Google Calendar to …": how the invite step was done, on the engine's row. */
function inviteSentWhy(leadEmail: string, guests: string[]): string {
  return `invite sent by Google Calendar to ${guestsText(leadEmail, guests)}`;
}

/** After the commit: the invite step the engine closed (owners' bells, open records). A failed publish costs only the live update. */
async function publishInviteStep(db: Database, leadId: string, result: FollowUpResult | null): Promise<void> {
  try {
    await publishFollowUp(db, leadId, result);
  } catch (error) {
    console.error(`The invite step on lead ${leadId} was saved but couldn't be published live.`, error);
  }
}

/**
 * The event on the company calendar, for every way a meeting is made
 * (company-calendar.md 2: "Book a meeting", Meeting booked chosen as a
 * status with an agreed time, and Prepare invite all come here): the lead's
 * working email and the extra guests as attendees, a Google Meet link, the
 * organization in the title, the CRM link in the description; Google sends
 * the invite (`sendUpdates=all`). The organizer is the company calendar's
 * account (Hunza, 3.19a).
 */
async function insertCompanyEvent(
  db: Database,
  user: CurrentUser,
  lead: InviteTarget,
  pick: { start: Date; end: Date; zone: string },
  guests: string[],
  deps: Deps,
): Promise<{ event: CalendarEvent; organizerEmail: string; title: string; adopted: boolean }> {
  const organizationId = await organizationOf(db, lead.id);
  const companyPhone = await loadCompanyPhone(db);
  const title = meetingTitle(lead.organizationName);
  // Unit 8.4 (rep-workflow-fixes.md 4, check 4C): one event id per lead and slot, so a retry after an unclear
  // answer adopts the first write instead of making a second event; an earlier uncertain write is read back first.
  const reconcileFirst = await isCalendarUncertain(db, lead.id, pick.start);
  const noteFor = (organizerEmail: string, eventId: string) => ({ leadId: lead.id, startsAt: pick.start, eventId, organizerEmail });
  let organizer = (await companyCalendarEmail(db)) ?? "";
  try {
    const { written, organizerEmail } = await withCalendar(
      db,
      async (token, calendar, email) => {
        organizer = email;
        return {
          organizerEmail: email,
          written: await createOrAdoptEvent(
            calendar,
            token,
            {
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
            },
            { leadId: lead.id, start: pick.start, reconcileFirst },
          ),
        };
      },
      deps,
    );
    // Definitely not there before this write: the earlier uncertainty is over. An event found there is settled by
    // the save that writes its meeting row (`settleAdopted`), so a save that fails leaves it Needs verification.
    if (reconcileFirst && !written.adopted) {
      await recordCalendarReconciled(db, user, { ...noteFor(organizerEmail, written.eventId), result: "absent" });
    }
    return { event: written.event, organizerEmail, title, adopted: written.adopted };
  } catch (error) {
    if (error instanceof CalendarUncertainError) {
      await recordCalendarUncertain(db, user, { ...noteFor(organizer, error.eventId), error: error.reason });
    }
    throw error;
  }
}

/** Unit 8.4: in the save that writes an adopted event's meeting row, the slot's uncertainty notes are settled. */
async function settleAdopted(
  tx: Tx,
  user: CurrentUser,
  adopted: boolean,
  note: { leadId: string; startsAt: Date; eventId: string; organizerEmail: string },
): Promise<void> {
  if (adopted) await recordCalendarReconciled(tx, user, { ...note, result: "found" });
}

/** The `meetings` row for a new company-calendar meeting. `creditId`: who gets the booking credit (R04: the rep who booked it). */
function meetingRow(input: {
  id: string;
  leadId: string;
  creditId: string;
  userId: string;
  organizerEmail: string;
  event: CalendarEvent;
  title: string;
  pick: { start: Date; end: Date };
  leadEmail: string;
  guests: string[];
  now: Date;
}): typeof meetings.$inferInsert {
  return {
    id: input.id,
    leadId: input.leadId,
    // Who booked it (the booking credit); the event's organizer is the company calendar's account.
    organizerId: input.creditId,
    organizerEmail: input.organizerEmail,
    calendar: "company",
    calendarEventId: input.event.id,
    meetLink: input.event.meetLink,
    htmlLink: input.event.htmlLink,
    title: input.title,
    startsAt: input.pick.start,
    endsAt: input.pick.end,
    leadEmail: input.leadEmail,
    guests: input.guests,
    leadResponse: leadResponseOf(input.event, input.leadEmail),
    googleUpdated: input.event.updated,
    lastCheckedAt: input.now,
    createdById: input.userId,
  };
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
  const now = new Date((deps.now ?? nowMs)());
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
  let inviteDone: FollowUpResult | null = null;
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
        // R04 (Run 3): the track restarted for the new time; Google's update is the invitation for it, so its
        // invite step is done and the previous slot's reminders are gone (cancelled with the old track).
        inviteDone = await followUpInviteSentInTx(tx, {
          leadId: lead.id,
          by: user,
          why: `invite for the new time sent by Google Calendar to ${guestsText(meeting.leadEmail, meeting.guests)}`,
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
  await publishInviteStep(db, lead.id, inviteDone);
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
  const now = new Date((deps.now ?? nowMs)());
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
  const now = new Date(nowMs());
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
  const now = new Date((deps.now ?? nowMs)());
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

// --- The invite for an agreed time (Run 3: company-calendar.md 2, R04, R05) -------------

/** R04: the words when an invite is asked for at or after the meeting's start (the server refuses it). */
export function meetingStartedMessage(start: Date): string {
  return `The meeting on ${formatEasternMoment(start)} has started, so its invite can't be sent any more. Verify how it went (log the outcome), or reschedule it with a new time.`;
}

/**
 * The lead's agreed meeting time (status Meeting booked with its agreed
 * time), still ahead; R04's recheck at dispatch: at or after the start
 * nothing is sent.
 */
async function agreedStart(reader: Reader, leadId: string, now: Date): Promise<Date> {
  const [row] = await reader.select({ status: leads.status, agreedTime: leads.agreedTime }).from(leads).where(eq(leads.id, leadId)).limit(1);
  if (!row || row.status !== "meeting_booked" || !row.agreedTime) {
    throw new InvalidInputError("There is no agreed meeting time on this lead. Log Meeting booked with the time, or use Book a meeting.");
  }
  if (row.agreedTime.getTime() <= now.getTime()) throw new ConflictError(meetingStartedMessage(row.agreedTime));
  return row.agreedTime;
}

/**
 * R04: the booking credit. The rep who booked the meeting: the person whose
 * Meeting booked started the first of the lead's latest run of Meeting booked
 * follow-ups (a reschedule, or Meeting booked logged again by someone else,
 * starts a new one but doesn't take the credit), else the person sending the
 * invite. Hunza is the host either way (the company calendar's account is the
 * organizer).
 */
async function bookingCredit(reader: Reader, leadId: string, fallback: string): Promise<string> {
  const rows = await reader
    .select({ kind: leadTracks.kind, startedById: leadTracks.startedById })
    .from(leadTracks)
    .where(eq(leadTracks.leadId, leadId))
    .orderBy(desc(leadTracks.createdAt))
    .limit(20);
  let credit: string | null = null;
  for (const row of rows) {
    if (row.kind !== "meeting") break;
    credit = row.startedById ?? credit;
  }
  return credit ?? fallback;
}

/** R04: the words when an invite is asked for at an agreed time whose meeting was cancelled. */
export const CANCELLED_AT_AGREED_MESSAGE = "This meeting was cancelled. Log what happened, or book a new time.";

/**
 * R04: a meeting at the agreed time was cancelled (in Google Calendar, or in
 * the CRM answered "keep"). Its invite went out and the lead was told it is
 * off, so no invite is sent for that time again (the Meetings page doesn't
 * show it as pending either: `pendingSlot` in src/server/meeting-views.ts).
 * Booking a new time, or logging a new agreed time, starts again.
 */
async function assertNotCancelledAtAgreed(reader: Reader, leadId: string, start: Date): Promise<void> {
  const [row] = await reader
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(eq(meetings.leadId, leadId), eq(meetings.status, "cancelled"), eq(meetings.startsAt, start)))
    .limit(1);
  if (row) throw new ConflictError(CANCELLED_AT_AGREED_MESSAGE);
}

/** The lead's scheduled meeting that hasn't ended, if any. */
async function upcomingMeeting(reader: Reader, leadId: string, now: Date): Promise<MeetingRow | null> {
  const rows = await reader
    .select()
    .from(meetings)
    .where(and(eq(meetings.leadId, leadId), eq(meetings.status, "scheduled")))
    .orderBy(desc(meetings.startsAt));
  return rows.find((r) => r.endsAt.getTime() > now.getTime()) ?? null;
}

/** What sending the invite did. */
export interface InviteSent {
  meeting: MeetingView;
  /** The meeting was on the company calendar at that time already (nothing new was sent). */
  already: boolean;
  /** The lead as it is now (its invite step done). */
  lead: LeadSummary | null;
}

/**
 * Prepare invite → Send invite (R05), and the status path (company-calendar.md
 * 2): sends the calendar invite for the lead's agreed meeting time. The same
 * checks and the same event as "Book a meeting" (`inviteTarget`'s refusals:
 * visible, the person's to change, not do not call, paused, do not email,
 * Email allowed No, a working email, not unsubscribed; each guest; the event
 * from `insertCompanyEvent` on the company calendar with Hunza as host), at
 * the agreed time rather than a free slot (the time was agreed with the lead).
 * Rechecked under the lead's lock: the stop and the start time (R04: at or
 * after the start nothing is sent). In that transaction the meeting's row is
 * written and the Meeting booked track's invite step is done (the one
 * matching action, R05). A lead whose upcoming meeting is at another time has
 * it moved to the agreed time (Google tells the guests); one already at that
 * time is left as it is. The booking credit is the rep who agreed it.
 */
export async function sendMeetingInvite(
  leadId: string,
  input: { durationMinutes?: unknown; guests?: unknown } = {},
  deps: Deps = {},
): Promise<InviteSent> {
  const user = await requireUser();
  return sendInviteAs(await getDb(), user, leadId, input, deps);
}

async function sendInviteAs(
  db: Database,
  user: CurrentUser,
  leadId: string,
  input: { durationMinutes?: unknown; guests?: unknown },
  deps: Deps,
): Promise<InviteSent> {
  // Unit 8.4: the fixed clock (src/lib/clock.ts) unless a test passes its own.
  const clock = deps.now ?? nowMs;
  const now = new Date(clock());
  const lead = await inviteTarget(db, user, leadId);
  const start = await agreedStart(db, lead.id, now);
  const durationMinutes = durationOf(input.durationMinutes);
  const companyEmail = await companyCalendarEmail(db);
  const parsed = parseGuests(input.guests ?? [], { leadEmail: lead.leadEmail, organizerEmail: companyEmail });
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const guests = parsed.guests;
  await assertGuestsEmailable(db, guests);
  const { zone } = meetingZone(lead);
  const when = meetingWhenText(start, lead);

  const upcoming = await upcomingMeeting(db, lead.id, now);
  if (upcoming && upcoming.startsAt.getTime() === start.getTime()) {
    // On the calendar at that time already: nothing to send; the invite step closes if it is still open.
    let inviteDone: FollowUpResult | null = null;
    await db.transaction(async (tx) => {
      await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, lead.id)).for("update").limit(1);
      inviteDone = await followUpInviteSentInTx(tx, {
        leadId: lead.id,
        by: user,
        why: `the invite for ${formatEasternMoment(start)} was sent by Google Calendar already`,
      });
    });
    await publishInviteStep(db, lead.id, inviteDone);
    const view = await queryMeeting(db, user, visibleTo(user), upcoming.id, { now });
    if (!view) throw new NotFoundError(NOT_FOUND);
    return { meeting: view, already: true, lead: null };
  }
  // A meeting at this time was cancelled: don't invite the lead again, nor move another meeting onto it.
  await assertNotCancelledAtAgreed(db, lead.id, start);
  if (upcoming) return moveToAgreed(db, user, lead, upcoming, start, zone, now, deps);

  const end = new Date(start.getTime() + durationMinutes * 60_000);
  const creditId = await bookingCredit(db, lead.id, user.id);
  const { event, organizerEmail, title, adopted } = await insertCompanyEvent(db, user, lead, { start, end, zone }, guests, deps);
  const meetingId = randomUUID();
  const note = [
    `Meeting on ${when} put on the company calendar (${organizerEmail}), with a Google Meet link, at the time agreed with them.`,
    `Invite sent by Google Calendar to ${guestsText(lead.leadEmail, guests)}.`,
  ].join("\n");
  let inviteDone: FollowUpResult | null = null;
  let saved: LeadSummary | null = null;
  try {
    const result = await writeLeadChange(
      db,
      user,
      lead.id,
      (current) => ({ set: {}, history: { kind: "meeting", fromStatus: current.status, toStatus: current.status, note, source: "manual" } }),
      {
        inTx: async (tx) => {
          // Under the lead's lock: the stop, the address and the start time again (R04, R05).
          await inviteTarget(tx, user, lead.id);
          await assertGuestsEmailable(tx, guests);
          // Unit 8.4: rechecked on the same clock as the rest (the fixed test clock, or the real time).
          const again = await agreedStart(tx, lead.id, new Date(clock()));
          if (again.getTime() !== start.getTime()) throw new ConflictError("The agreed meeting time changed meanwhile. Reload and try again.");
          await assertNoUpcoming(tx, lead.id, now);
          await assertNotCancelledAtAgreed(tx, lead.id, start);
          await tx.insert(meetings).values(
            meetingRow({ id: meetingId, leadId: lead.id, creditId, userId: user.id, organizerEmail, event, title, pick: { start, end }, leadEmail: lead.leadEmail, guests, now }),
          );
          await settleAdopted(tx, user, adopted, { leadId: lead.id, startsAt: start, eventId: event.id, organizerEmail });
          await auditMeetingInTx(tx, user, "meeting.booked", { id: meetingId, leadId: lead.id, title }, {
            after: { startsAt: start, endsAt: end, organizerEmail, guests, organizerId: creditId },
          });
          inviteDone = await followUpInviteSentInTx(tx, { leadId: lead.id, by: user, why: inviteSentWhy(lead.leadEmail, guests) });
        },
      },
    );
    saved = result.lead;
  } catch (error) {
    // Unit 8.4: an adopted event was made by an earlier request: never removed here. When that request (or a
    // second click) saved it already, this is the same booking confirmed twice: one meeting, nothing new sent.
    if (adopted) {
      const [same] = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(and(eq(meetings.organizerEmail, organizerEmail), eq(meetings.calendarEventId, event.id)))
        .limit(1);
      if (same) {
        const view = await queryMeeting(db, user, visibleTo(user), same.id, { now });
        if (view) return { meeting: view, already: true, lead: null };
      }
      throw error;
    }
    const blocked = isEmailRefusal(error) || error instanceof ForbiddenError;
    await removeEventQuietly(db, { organizerEmail }, event.id, blocked ? "none" : "all", deps);
    throw error;
  }
  await publishInviteStep(db, lead.id, inviteDone);
  const view = await queryMeeting(db, user, visibleTo(user), meetingId, { now });
  if (!view) throw new NotFoundError(NOT_FOUND);
  return { meeting: view, already: adopted, lead: saved };
}

/** Unit 8.4: a simultaneous check already saved the verified meeting (its transaction is rolled back). */
class AlreadyVerified extends Error {}

/** Unit 8.4: what "Check the calendar" found. */
export interface CalendarVerified {
  result: "confirmed" | "absent" | "uncertain" | "nothing";
  message: string;
}

/**
 * Unit 8.4 (rep-workflow-fixes.md 4, check 4C): a meeting that needs
 * verification (a create request for its slot got no clear answer) is
 * checked with Google Calendar by reading its event id back, nothing else:
 * - there, live, at exactly the agreed start: it is the booking. The meeting
 *   row is written once (a second check, or a confirmation arriving twice,
 *   writes nothing), the invite step closes as sent, the rep who agreed it
 *   keeps the credit; the state is Confirmed;
 * - definitely not there: noted; the slot is pending again (or, after the
 *   start, a missed invitation), and Prepare invite may send it;
 * - Google still not answering: it stays Needs verification.
 * Reading needs no email permission (nothing is sent); only someone who may
 * change the lead can ask.
 */
export async function verifyMeetingCalendar(leadId: string, deps: Deps = {}): Promise<CalendarVerified> {
  const user = await requireUser();
  const db = await getDb();
  const now = new Date((deps.now ?? nowMs)());
  if (!isUuid(leadId)) throw new NotFoundError();
  const [lead] = await db
    .select({
      id: leads.id,
      status: leads.status,
      agreedTime: leads.agreedTime,
      assignedRepId: leads.assignedRepId,
      workingEmail: leads.workingEmail,
      organizationName: organizations.name,
      mailingAddress: organizations.mailingAddress,
      phone: leads.phone,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), visibleTo(user)))
    .limit(1);
  if (!lead) throw new NotFoundError();
  if (!canEditLead(user, lead.assignedRepId)) throw new ForbiddenError("Only the lead's rep or an admin can check this meeting.");
  if (lead.status !== "meeting_booked" || !lead.agreedTime) return { result: "nothing", message: "This lead has no agreed meeting time to check." };
  const start = lead.agreedTime;
  if (!(await isCalendarUncertain(db, lead.id, start))) {
    return { result: "nothing", message: "Nothing to check: the CRM already knows whether this meeting is on the company calendar." };
  }
  let read: { event: CalendarEvent | null; eventId: string; organizerEmail: string };
  try {
    read = await withCalendar(
      db,
      async (token, calendar, email) => {
        for (let attempt = 0; attempt < MAX_EVENT_ATTEMPTS; attempt++) {
          const eventId = calendarEventIdFor(lead.id, start, attempt);
          const event = await calendar.getEvent(token, eventId);
          if (!event) return { event: null, eventId, organizerEmail: email };
          if (eventMatchesSlot(event, start)) return { event, eventId, organizerEmail: email };
        }
        return { event: null, eventId: calendarEventIdFor(lead.id, start, 0), organizerEmail: email };
      },
      deps,
    );
  } catch (error) {
    if (isUnclearAnswer(error) || (error instanceof GoogleApiError && error.kind === "rate_limited")) {
      return { result: "uncertain", message: "Google Calendar still isn't answering, so the meeting still needs verification. Try again in a minute." };
    }
    throw error;
  }
  const note = { leadId: lead.id, startsAt: start, eventId: read.eventId, organizerEmail: read.organizerEmail };
  if (!read.event) {
    await recordCalendarReconciled(db, user, { ...note, result: "absent" });
    return {
      result: "absent",
      message:
        start.getTime() <= now.getTime()
          ? "Checked: the meeting isn't on the company calendar, so no invite went. Verify how it went, or reschedule."
          : "Checked: the meeting isn't on the company calendar, so no invite went yet. Prepare the invite again.",
    };
  }
  const event = read.event;
  const confirmed: CalendarVerified = { result: "confirmed", message: "Checked: the meeting is on the company calendar. It is confirmed." };
  const [already] = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(eq(meetings.organizerEmail, read.organizerEmail), eq(meetings.calendarEventId, event.id)))
    .limit(1);
  if (already) {
    await recordCalendarReconciled(db, user, { ...note, result: "found" });
    return confirmed;
  }
  const attendees = event.attendees.filter((a) => !a.organizer && a.email !== read.organizerEmail.toLowerCase()).map((a) => a.email);
  const given = lead.workingEmail?.trim().toLowerCase() ?? "";
  const leadEmail = given && attendees.includes(given) ? given : (attendees[0] ?? "");
  const guests = attendees.filter((a) => a !== leadEmail);
  const end = event.end ? new Date(event.end) : new Date(start.getTime() + DEFAULT_MEETING_DURATION * 60_000);
  const creditId = await bookingCredit(db, lead.id, user.id);
  const title = meetingTitle(lead.organizationName);
  const meetingId = randomUUID();
  const when = meetingWhenText(start, lead);
  let inviteDone: FollowUpResult | null = null;
  try {
    await writeLeadChange(
      db,
      user,
      lead.id,
      (current) => ({
        set: {},
        history: {
          kind: "meeting",
          fromStatus: current.status,
          toStatus: current.status,
          note: `Checked with Google Calendar: the meeting on ${when} is on the company calendar (${read.organizerEmail}); its invite went to ${guestsText(leadEmail, guests)}. Confirmed.`,
          source: "manual",
        },
      }),
      {
        inTx: async (tx) => {
          const inserted = await tx
            .insert(meetings)
            .values(meetingRow({ id: meetingId, leadId: lead.id, creditId, userId: user.id, organizerEmail: read.organizerEmail, event, title, pick: { start, end }, leadEmail, guests, now }))
            .onConflictDoNothing()
            .returning({ id: meetings.id });
          // A check running at the same moment saved it first: roll this one back (no second timeline row).
          if (!inserted.length) throw new AlreadyVerified();
          await auditMeetingInTx(tx, user, "meeting.booked", { id: meetingId, leadId: lead.id, title }, {
            after: { startsAt: start, endsAt: end, organizerEmail: read.organizerEmail, guests, organizerId: creditId },
            details: { verified: true },
          });
          await recordCalendarReconciled(tx, user, { ...note, result: "found" });
          inviteDone = await followUpInviteSentInTx(tx, { leadId: lead.id, by: user, why: `invite sent by Google Calendar to ${guestsText(leadEmail, guests)} (checked on the company calendar)` });
        },
      },
    );
  } catch (error) {
    if (error instanceof AlreadyVerified) return confirmed;
    throw error;
  }
  await publishInviteStep(db, lead.id, inviteDone);
  return { result: "confirmed", message: "Checked: the meeting is on the company calendar, and its invite went. It is confirmed." };
}

/** The lead's upcoming meeting is at another time than the one agreed: move it there (Google tells the guests). */
async function moveToAgreed(
  db: Database,
  user: CurrentUser,
  lead: InviteTarget,
  meeting: MeetingRow,
  start: Date,
  zone: string,
  now: Date,
  deps: Deps,
): Promise<InviteSent> {
  if (!isSynced(meeting, await companyCalendarEmail(db))) {
    throw new ConflictError(
      `This lead already has a meeting on ${meetingWhenText(meeting.startsAt, lead)} on ${meeting.organizerEmail}'s Google Calendar, which the CRM no longer changes. Cancel that meeting first, then send the invite for the new time.`,
    );
  }
  await assertBookedGuestsEmailable(db, invitedOf(meeting));
  const end = new Date(start.getTime() + (meeting.endsAt.getTime() - meeting.startsAt.getTime()));
  const old = { start: meeting.startsAt, end: meeting.endsAt };
  const event = await withCalendar(
    db,
    (token, calendar, email) => {
      assertOnCalendar(meeting, email);
      return calendar.patchEvent(token, meeting.calendarEventId, { start: start.toISOString(), end: end.toISOString(), timeZone: zone }, { sendUpdates: "all" });
    },
    deps,
  );
  const note = `Meeting moved from ${meetingWhenText(old.start, lead)} to ${meetingWhenText(start, lead)}, the time agreed with them. Google Calendar told the guests.`;
  let inviteDone: FollowUpResult | null = null;
  let saved: LeadSummary | null = null;
  try {
    const result = await writeLeadChange(
      db,
      user,
      lead.id,
      (current) => ({ set: {}, history: { kind: "meeting", fromStatus: current.status, toStatus: current.status, note, source: "manual" } }),
      {
        inTx: async (tx) => {
          await inviteTarget(tx, user, lead.id);
          await assertBookedGuestsEmailable(tx, invitedOf(meeting));
          // Unit 8.4: the fixed clock (src/lib/clock.ts) unless a test passes its own.
          const again = await agreedStart(tx, lead.id, new Date((deps.now ?? nowMs)()));
          if (again.getTime() !== start.getTime()) throw new ConflictError("The agreed meeting time changed meanwhile. Reload and try again.");
          const moved = await tx
            .update(meetings)
            .set({ startsAt: start, endsAt: end, googleUpdated: event.updated, lastCheckedAt: now, updatedAt: now })
            .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "scheduled")))
            .returning({ id: meetings.id });
          if (!moved.length) throw new ConflictError("This meeting changed meanwhile. Reload and try again.");
          // Unit 6.3: moved to the time agreed with the lead.
          await auditMeetingInTx(tx, user, "meeting.rescheduled", meeting, {
            before: { startsAt: old.start, endsAt: old.end },
            after: { startsAt: start, endsAt: end },
            details: { why: "moved to the agreed time" },
          });
          inviteDone = await followUpInviteSentInTx(tx, {
            leadId: lead.id,
            by: user,
            why: `invite for the new time sent by Google Calendar to ${guestsText(meeting.leadEmail, meeting.guests)}`,
          });
        },
      },
    );
    saved = result.lead;
  } catch (error) {
    try {
      await withCalendar(
        db,
        (token, calendar, email) => {
          assertOnCalendar(meeting, email);
          return calendar.patchEvent(token, meeting.calendarEventId, { start: old.start.toISOString(), end: old.end.toISOString(), timeZone: zone }, { sendUpdates: "none" });
        },
        deps,
      );
    } catch {
      console.error("Meetings: a move to the agreed time that failed to save couldn't be put back on the calendar");
    }
    throw error;
  }
  await publishInviteStep(db, lead.id, inviteDone);
  const view = await queryMeeting(db, user, visibleTo(user), meeting.id, { now });
  if (!view) throw new NotFoundError(NOT_FOUND);
  return { meeting: view, already: false, lead: saved };
}

/** What the status path did about the meeting (company-calendar.md 2): the invite went, or the slot is pending and why. */
export type AgreedMeetingOutcome =
  | { state: "confirmed"; message: string }
  | { state: "pending"; message: string }
  // Unit 8.4: Google Calendar didn't confirm whether the event was made (src/server/meeting-calendar-write.ts).
  | { state: "needs_verification"; message: string };

/**
 * Company-calendar.md 2: Meeting booked chosen as a status with an agreed
 * time makes the same meeting as "Book a meeting". The status change is the
 * outcome buttons' (`changeLeadStatusReporting`, the one path a person's
 * status change takes, so the Meeting booked follow-up starts as always);
 * then the invite goes through `sendInviteAs`, the code Prepare invite uses,
 * which shares `inviteTarget`, `insertCompanyEvent` and `meetingRow` with
 * `bookMeeting`. When the invite can't go now (no working email, a contact
 * stop, the company calendar not connected, Google failing, the time passed)
 * the status change stands and the slot is pending: Meetings, Today and
 * Emails due show it with what blocks it (R04, R05).
 */
export async function changeStatusWithMeeting(
  leadId: string,
  toStatus: LeadStatus,
  note?: string | null,
  task?: TaskInput | null,
  agreedTime?: string | null,
  options?: StatusChangeOptions | null,
): Promise<StatusChangeResult & { meeting?: AgreedMeetingOutcome }> {
  const result = await changeLeadStatusReporting(leadId, toStatus, note, task, agreedTime, options);
  if (toStatus !== "meeting_booked" || options?.undo || result.duplicate || !agreedTime?.trim()) return result;
  if (result.lead.status !== "meeting_booked" || !result.lead.agreedTime) return result;
  // A time already past when it was logged: no invite can go, and it is no slot (`pendingSlot` leaves it out).
  // Unit 8.4: on the fixed clock (src/lib/clock.ts).
  if (Date.parse(result.lead.agreedTime) <= nowMs()) {
    return {
      ...result,
      meeting: { state: "pending", message: "No invite went out: that meeting time has already passed. Log how it went, or log Meeting booked with a new time." },
    };
  }
  const user = await requireUser();
  const db = await getDb();
  try {
    const sent = await sendInviteAs(db, user, leadId, {}, {});
    const when = formatEasternMoment(sent.meeting.startsAt);
    // Unit 3.26's "Next:" line: the invite step is done once the invite went, so read the next step again.
    const next = await loadNextStep(db, leadId).catch((error: unknown) => {
      console.error("loadNextStep failed after the Meeting booked invite", error);
      return result.next;
    });
    return {
      ...result,
      next,
      lead: sent.lead ?? result.lead,
      meeting: {
        state: "confirmed",
        message: sent.already
          ? `The meeting on ${when} is on the company calendar already.`
          : `Invite sent from the company calendar (Hunza is the host) to ${sent.meeting.leadEmail} for ${when}.`,
      },
    };
  } catch (error) {
    // R04: a meeting at that time was cancelled: no invite for it again, and the slot isn't pending (no card).
    if (error instanceof ConflictError && error.message === CANCELLED_AT_AGREED_MESSAGE) {
      return {
        ...result,
        meeting: { state: "pending", message: "No invite went out: the meeting at that time was cancelled. To meet then after all, use Book a meeting, or log a different time." },
      };
    }
    // Unit 8.4: Google didn't say whether it made the event: the meeting needs verification (never "no invite went out").
    if (error instanceof CalendarUncertainError) {
      return { ...result, meeting: { state: "needs_verification", message: error.message } };
    }
    const reason = isExpectedError(error) || error instanceof GoogleApiError ? error.message : "The invite couldn't be sent just now.";
    if (!isExpectedError(error) && !(error instanceof GoogleApiError)) console.error("Meetings: the invite after Meeting booked failed", error);
    return { ...result, meeting: { state: "pending", message: `The meeting is pending: no invite went out. ${reason}` } };
  }
}

/** The Meetings page (rule 4). */
export async function listMeetings(query: MeetingsQuery): Promise<MeetingView[]> {
  const user = await requireUser();
  const db = await getDb();
  return queryMeetings(db, user, visibleTo(user), query, { now: new Date(nowMs()) });
}

/**
 * Run 3 (R04-C; company-calendar.md 2): the Meetings page's agreed slots
 * waiting for their invite (pending), and missed invitations to verify or
 * reschedule. Reps: their leads' and the ones they agreed; admins: everyone's
 * or one person's.
 */
export async function listPendingSlots(query: Pick<MeetingsQuery, "organizer">): Promise<PendingSlotView[]> {
  const user = await requireUser();
  const db = await getDb();
  return queryPendingSlots(db, user, visibleTo(user), { organizer: query.organizer, now: new Date(nowMs()) });
}

/** Today's "Your meetings" (rule 4): the meetings the person booked or whose lead is theirs, on today's US Eastern day, and cancellations awaiting an answer. */
export async function getTodayMeetings({ now = new Date(nowMs()) }: { now?: Date } = {}): Promise<MeetingView[]> {
  const user = await requireUser();
  const db = await getDb();
  const today = easternDate(now);
  return queryTodayMeetings(db, user, visibleTo(user), {
    dayStart: easternInstant(today),
    dayEnd: easternInstant(addDays(today, 1)),
    now,
  });
}

/**
 * Unit 8.4: the company calendar's connection for a signed-in person's screen
 * (Today): whether a pending meeting's invite is blocked by the calendar. No
 * Google call.
 */
export async function getCompanyCalendarState(): Promise<CalendarConnection> {
  await requireUser();
  return companyCalendarState(await getDb());
}
