/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- Out of date since unit 3.19a (each person's calendar replaced by the one company calendar); not run while tests are waived (2027-01-01). The test repair unit rewrites this file.
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarConnections, leadStatusHistory, leadTracks, leads, meetings, organizations, sharedMailbox, users } from "@/db/schema";
import {
  bookingDays,
  CALENDAR_SCOPES,
  freeSlots,
  hasCalendarScopes,
  meetingDescription,
  meetingTitle,
  parseGuests,
  readCalendarResult,
} from "@/lib/meetings";
import type { LeadStatus } from "@/lib/status-values";
import {
  calendarTokenContext,
  CalendarNotConnectedError,
  CalendarReconnectError,
  disconnectMyCalendar,
  loadCalendarView,
} from "@/server/calendar-connect";
import {
  AddressUnsubscribedError,
  ConflictError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotFoundError,
} from "@/server/errors";
import { fakeAddBusy, fakeCancelInGoogle, fakeMoveEvent, fakePurgeEvent, fakeRespond } from "@/server/fake-google-calendar";
import { setGoogleClientForTests } from "@/server/google-api";
import { setCalendarClientForTests } from "@/server/google-calendar";
import { scheduledJob } from "@/server/job-list";
import {
  answerCancelledMeeting,
  bookMeeting,
  cancelMeeting,
  getBookingSlots,
  getTodayMeetings,
  listMeetings,
  logMeetingOutcome,
  rescheduleMeeting,
  withoutRange,
} from "@/server/meetings";
import { MEETINGS_SYNC_JOB, syncMeetings } from "@/server/meetings-sync";
import { decryptToken } from "@/server/token-crypto";
import { connectCalendar, createFakeCalendarApi, type FakeCalendarApi } from "../helpers/fake-calendar";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Meetings (unit 5.6, docs/done/meetings.md 1–4 and all-features.md 2): the
 * real server functions against an in-memory database, with the fake Google
 * (consent, tokens) and an in-memory Google Calendar per person
 * (tests/helpers/fake-calendar.ts). Nothing reaches Google.
 *
 * - rule 1: each person connects their own calendar; refusals (denied, no
 *   Calendar scope, API not enabled, someone else's account, no refresh
 *   token) store nothing and revoke nothing; tokens are stored encrypted;
 *   disconnect; the shared mailbox is never touched.
 * - rule 2: free slots from the rep's busy times in the lead's zone; booking
 *   creates the event (lead as guest, extra guests, Meet link, organization in
 *   the title, CRM link in the description), Google sends the invite, the lead
 *   moves to Meeting booked with the time and the Meeting booked follow-up starts.
 * - rule 3: reschedule and cancel from the CRM update the event; the meetings
 *   job reads moves and cancellations made in Google Calendar; a cancellation
 *   changes no status by itself, the rep answers.
 * - rule 4: the record, Today and the Meetings page (reps their own, admins
 *   all); the outcome afterwards.
 * - all-features 2: every email refusal, on the server, before Google is asked.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", async () => {
  const { ForbiddenError: Forbidden } = await import("@/server/errors");
  return {
    requireUser: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      return session.user;
    }),
    requireAdmin: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      if (session.user.role !== "admin") throw new Forbidden();
      return session.user;
    }),
  };
});
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let hunza: User;
let google: FakeGoogle;
let cal: FakeCalendarApi;
let n = 0;

/** Monday 4 January 2027, 9:00 AM Eastern (8:00 AM in Austin, 7:00 PM in Karachi). */
const NOW = Date.parse("2027-01-04T14:00:00.000Z");
const at = (ms: number) => ({ now: () => ms });
const AUSTIN = "100 Congress Ave, Austin, TX 78701";

function unique(label = "mt"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(
  values: {
    repId?: string | null;
    deleted?: boolean;
    doNotCall?: boolean;
    doNotEmail?: boolean;
    emailAllowed?: "yes" | "no" | "unknown";
    status?: LeadStatus;
    email?: string | null;
    address?: string | null;
  } = {},
) {
  const name = `Meeting Org ${unique()}`;
  const [org] = await db()
    .insert(organizations)
    .values({
      name,
      mailingAddress: values.address === undefined ? AUSTIN : values.address,
      assignedRepId: values.repId === undefined ? sehar.id : values.repId,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria López",
      workingEmail: values.email === undefined ? `${unique("maria")}@example.org` : values.email,
      emailAllowed: values.emailAllowed ?? "yes",
      status: values.status ?? "interested",
      doNotCall: values.doNotCall ?? false,
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId === undefined ? sehar.id : values.repId,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  return { org, lead, name };
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function meetingRow(id: string) {
  const [row] = await db().select().from(meetings).where(eq(meetings.id, id));
  return row;
}

/** The lead's timeline rows, newest first, without the follow-up engine's own (track started, step done...). */
async function history(leadId: string) {
  const rows = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(desc(leadStatusHistory.createdAt));
  return rows.filter((r) => !r.kind.startsWith("track_"));
}

async function activeTrack(leadId: string) {
  const [row] = await db()
    .select()
    .from(leadTracks)
    .where(and(eq(leadTracks.leadId, leadId), eq(leadTracks.status, "active")));
  return row ?? null;
}

async function firstFree(leadId: string, when = NOW, meetingId?: string): Promise<string> {
  const slots = await getBookingSlots(leadId, { meetingId }, at(when));
  const start = slots.days.flatMap((d) => d.slots)[0]?.start;
  if (!start) throw new Error("no free slot");
  return start;
}

/** Books a meeting on a new lead of Sehar's, as Sehar. */
async function booked(values: Parameters<typeof makeLead>[0] = {}, guests: string[] = []) {
  session.user = sehar;
  const made = await makeLead(values);
  const start = await firstFree(made.lead.id);
  const meeting = await bookMeeting(made.lead.id, { start, durationMinutes: 30, guests }, at(NOW));
  const row = await meetingRow(meeting.id);
  return { ...made, meeting, row, start };
}

const insertCalls = () => cal.calls.filter((c) => c.method === "insertEvent").length;

beforeAll(async () => {
  session.db = db();
  await db()
    .insert(users)
    .values([
      { email: "waleed@properlypr.com", name: "Waleed", role: "admin", status: "approved" },
      { email: "sehar@properlypr.com", name: "Sehar", role: "rep", status: "approved" },
      { email: "eman@properlypr.com", name: "Eman", role: "rep", status: "approved" },
    ]);
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  google = createFakeGoogle();
  cal = createFakeCalendarApi(google);
  setGoogleClientForTests(() => google);
  setCalendarClientForTests(() => cal);
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  vi.stubEnv("AUTH_URL", "https://crm.properlypr.com");
  hunza = await sharedSenderUser(db(), "admin");
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
});

afterAll(() => {
  setGoogleClientForTests(null);
  setCalendarClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(() => {
  session.user = sehar;
});

// --- Pure rules ----------------------------------------------------------------------------

describe("the slot and invite rules", () => {
  it("offers 9 AM to 5 PM in the lead's zone on working days, skipping busy time and the next hour", () => {
    // Friday 8 January 2027 3:00 PM UTC = 9:00 AM in Chicago.
    const now = new Date("2027-01-08T15:00:00.000Z");
    const days = bookingDays(now, "America/Chicago", 3);
    expect(days).toEqual(["2027-01-08", "2027-01-11", "2027-01-12"]);
    const [friday, monday] = freeSlots({
      now,
      zone: "America/Chicago",
      days: days.slice(0, 2),
      durationMinutes: 60,
      busy: [{ start: "2027-01-11T17:00:00.000Z", end: "2027-01-11T18:00:00.000Z" }],
    });
    // Nothing before 10:00 AM CT on Friday (an hour from now); the last start ends by 5 PM.
    expect(friday.slots[0].start).toBe("2027-01-08T16:00:00.000Z");
    expect(friday.slots.at(-1)!.end).toBe("2027-01-08T23:00:00.000Z");
    // Monday 11:00 AM to noon CT is busy: 10:30, 11:00 and 11:30 starts overlap it.
    const starts = monday.slots.map((s) => s.start);
    expect(starts).toContain("2027-01-11T16:00:00.000Z");
    expect(starts).not.toContain("2027-01-11T16:30:00.000Z");
    expect(starts).not.toContain("2027-01-11T17:00:00.000Z");
    expect(starts).not.toContain("2027-01-11T17:30:00.000Z");
    expect(starts).toContain("2027-01-11T18:00:00.000Z");
  });

  it("guests: addresses only, once each, without the lead and the organizer, at most ten", () => {
    expect(parseGuests("Hunza.K@properlypr.com, a@b.co\nA@B.co  maria@example.org", { leadEmail: "maria@example.org", organizerEmail: "x@properlypr.com" })).toEqual({
      ok: true,
      guests: ["hunza.k@properlypr.com", "a@b.co"],
    });
    expect(parseGuests("not-an-address")).toMatchObject({ ok: false });
    expect(parseGuests(Array.from({ length: 11 }, (_, i) => `g${i}@example.org`))).toMatchObject({ ok: false });
  });

  it("the title names the organization; the description has the CRM link and is signed ProperlyPR, never a rep", () => {
    expect(meetingTitle("  Acme PR ")).toBe("ProperlyPR meeting with Acme PR");
    const text = meetingDescription({ organizationName: "Acme PR", crmLink: "https://crm.properlypr.com/organizations/1", companyPhone: "(212) 555-0100" });
    expect(text).toContain("https://crm.properlypr.com/organizations/1");
    expect(text).toContain("ProperlyPR (212) 555-0100");
    expect(text).not.toMatch(/Sehar|Eman|Waleed/);
  });

  it("both Calendar scopes are needed, and the connect result is read from its cookie", () => {
    expect(hasCalendarScopes(CALENDAR_SCOPES.join(" "))).toBe(true);
    expect(hasCalendarScopes(CALENDAR_SCOPES[0])).toBe(false);
    expect(readCalendarResult("a=b; ppcrm.calendar-result=api_disabled")).toBe("api_disabled");
    expect(readCalendarResult("ppcrm.calendar-result=<script>")).toBeNull();
  });
});

// --- Rule 1: connecting ---------------------------------------------------------------------

describe("connecting your own Google Calendar (rule 1)", () => {
  async function rowOf(userId: string) {
    const [row] = await db().select().from(calendarConnections).where(eq(calendarConnections.userId, userId));
    return row ?? null;
  }

  it("refusals store nothing and revoke nothing", async () => {
    const revokesBefore = google.callsOf("revoke").length;
    expect((await connectCalendar(db(), google, cal, sehar, { deny: true })).result).toBe("denied");
    expect((await connectCalendar(db(), google, cal, sehar, { noCalendarScope: true })).result).toBe("no_scope");
    expect((await connectCalendar(db(), google, cal, sehar, { as: "eman@properlypr.com" })).result).toBe("wrong_account");
    expect((await connectCalendar(db(), google, cal, sehar, { noRefresh: true })).result).toBe("no_refresh");
    cal.disableApi(true);
    try {
      expect((await connectCalendar(db(), google, cal, sehar)).result).toBe("api_disabled");
    } finally {
      cal.disableApi(false);
    }
    expect(await rowOf(sehar.id)).toBeNull();
    expect(google.callsOf("revoke").length).toBe(revokesBefore);
    expect((await loadCalendarView(db(), sehar)).connected).toBe(false);
  });

  it("a rep connects their own calendar; the tokens are stored encrypted", async () => {
    expect((await connectCalendar(db(), google, cal, sehar)).result).toBe("connected");
    expect((await connectCalendar(db(), google, cal, eman)).result).toBe("connected");
    const row = (await rowOf(sehar.id))!;
    expect(row.googleEmail).toBe("sehar@properlypr.com");
    const grant = google.grants.filter((g) => g.email === "sehar@properlypr.com").at(-1)!;
    expect(row.refreshTokenEnc).not.toContain(grant.refreshToken);
    expect(decryptToken(row.refreshTokenEnc, calendarTokenContext(sehar.id))).toBe(grant.refreshToken);
    expect(() => decryptToken(row.refreshTokenEnc, calendarTokenContext(eman.id))).toThrow();
    expect(await loadCalendarView(db(), sehar)).toMatchObject({ connected: true, needsReconnect: false });
  });

  it("hunza.k's calendar is separate from the shared mailbox: connecting and disconnecting it leaves the mailbox alone", async () => {
    const [mailboxBefore] = await db().select().from(sharedMailbox);
    session.user = hunza;
    expect((await connectCalendar(db(), google, cal, hunza)).result).toBe("connected");
    const revokes = google.callsOf("revoke").length;
    expect(await disconnectMyCalendar({ client: google })).toEqual({ wasConnected: true, revoked: false, kept: true });
    expect(google.callsOf("revoke").length).toBe(revokes);
    expect(google.grants.filter((g) => g.email === "hunza.k@properlypr.com").every((g) => !g.revoked)).toBe(true);
    const [mailboxAfter] = await db().select().from(sharedMailbox);
    expect(mailboxAfter).toEqual(mailboxBefore);
    expect(await rowOf(hunza.id)).toBeNull();
  });

  it("a rep's disconnect forgets the connection and revokes it at Google", async () => {
    const rep = await (async () => {
      await db().insert(users).values({ email: "disc@properlypr.com", name: "Disc", role: "rep", status: "approved" });
      return userByEmail(db(), "disc@properlypr.com");
    })();
    expect((await connectCalendar(db(), google, cal, rep)).result).toBe("connected");
    session.user = rep;
    expect(await disconnectMyCalendar({ client: google })).toEqual({ wasConnected: true, revoked: true, kept: false });
    expect(await rowOf(rep.id)).toBeNull();
    expect(await disconnectMyCalendar({ client: google })).toMatchObject({ wasConnected: false });
  });
});

// --- Rule 2: booking ------------------------------------------------------------------------

describe("booking a meeting (rule 2)", () => {
  it("offers the rep's free slots in the lead's zone, without their busy times", async () => {
    const { lead } = await makeLead();
    const before = await getBookingSlots(lead.id, {}, at(NOW));
    expect(before).toMatchObject({ zone: "America/Chicago", zoneKnown: true, durationMinutes: 30, organizerEmail: "sehar@properlypr.com" });
    expect(before.days).toHaveLength(10);
    const tuesday = before.days.find((d) => d.date === "2027-01-05")!;
    expect(tuesday.slots.map((s) => s.start)).toContain("2027-01-05T19:00:00.000Z");
    fakeAddBusy(cal.calendar("sehar@properlypr.com"), "2027-01-05T19:00:00.000Z", "2027-01-05T20:00:00.000Z");
    const after = await getBookingSlots(lead.id, {}, at(NOW));
    expect(after.days.find((d) => d.date === "2027-01-05")!.slots.map((s) => s.start)).not.toContain("2027-01-05T19:00:00.000Z");
    await expect(getBookingSlots(lead.id, { durationMinutes: 20 }, at(NOW))).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("an unknown zone falls back to Eastern, said so", async () => {
    const { lead } = await makeLead({ address: null });
    expect(await getBookingSlots(lead.id, {}, at(NOW))).toMatchObject({ zone: "America/New_York", zoneKnown: false });
  });

  it("books on the rep's calendar with the lead and Hunza as guests, a Meet link, the organization and the CRM link; the lead moves to Meeting booked with the time and its follow-up starts", async () => {
    const { lead, org, name, meeting, row, start } = await booked({}, ["hunza.k@properlypr.com"]);
    const event = cal.calendar("sehar@properlypr.com").events.find((e) => e.id === row.calendarEventId)!;
    expect(event.summary).toBe(`ProperlyPR meeting with ${name}`);
    expect(event.description).toContain(`https://crm.properlypr.com/organizations/${org.id}`);
    expect(event.description).not.toContain("Sehar");
    expect(event.attendees.map((a) => a.email)).toEqual(["sehar@properlypr.com", lead.workingEmail, "hunza.k@properlypr.com"]);
    expect(event.hangoutLink).toMatch(/^https:\/\/meet\.google\.com\//);
    expect(event.start.dateTime).toBe(start);
    // Google sent the invite (sendUpdates=all); the CRM sent no email of its own.
    const notices = cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === event.id);
    expect(notices).toEqual([expect.objectContaining({ kind: "invite", to: [lead.workingEmail, "hunza.k@properlypr.com"] })]);
    expect(google.sent.filter((s) => s.text.includes(lead.workingEmail!))).toHaveLength(0);

    expect(meeting).toMatchObject({ organizerId: sehar.id, meetLink: event.hangoutLink, status: "scheduled", canChange: true, guests: ["hunza.k@properlypr.com"] });
    const after = await leadRow(lead.id);
    expect(after.status).toBe("meeting_booked");
    expect(after.agreedTime?.toISOString()).toBe(start);
    expect((await activeTrack(lead.id))?.kind).toBe("meeting");
    const [last] = await history(lead.id);
    expect(last).toMatchObject({ kind: "status_change", toStatus: "meeting_booked", changedById: sehar.id });
    expect(last.note).toContain("Meeting booked for");
    expect(last.note).toContain("Invite sent by Google Calendar");
  });

  it("one upcoming meeting per lead, and only a slot that is offered", async () => {
    const { lead, start } = await booked();
    await expect(getBookingSlots(lead.id, {}, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    await expect(bookMeeting(lead.id, { start: "2027-01-12T16:00:00.000Z" }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    const other = await makeLead();
    const before = insertCalls();
    // Taken by the first meeting now, so not offered.
    await expect(bookMeeting(other.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    // At 3 AM in Austin.
    await expect(bookMeeting(other.lead.id, { start: "2027-01-06T09:00:00.000Z" }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    await expect(bookMeeting(other.lead.id, { start: "tomorrow" }, at(NOW))).rejects.toBeInstanceOf(InvalidInputError);
    expect(insertCalls()).toBe(before);
  });

  it("refuses on the server, before Google is asked, every lead and address that may not be emailed", async () => {
    const start = "2027-01-07T16:00:00.000Z";
    const before = insertCalls();
    const dnc = await makeLead({ doNotCall: true });
    await expect(bookMeeting(dnc.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(DoNotCallError);
    const dne = await makeLead({ doNotEmail: true });
    await expect(bookMeeting(dne.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(DoNotEmailError);
    const no = await makeLead({ emailAllowed: "no" });
    await expect(bookMeeting(no.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(DoNotEmailError);
    const trash = await makeLead({ deleted: true });
    await expect(bookMeeting(trash.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(NotFoundError);
    const emans = await makeLead({ repId: eman.id });
    await expect(bookMeeting(emans.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(NotFoundError);
    const noEmail = await makeLead({ email: null });
    await expect(bookMeeting(noEmail.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(InvalidInputError);
    // Another lead unsubscribed this address.
    const shared = `${unique("shared")}@example.org`;
    await makeLead({ email: shared, doNotEmail: true, repId: null });
    const unsub = await makeLead({ email: shared });
    await expect(bookMeeting(unsub.lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(AddressUnsubscribedError);
    // A guest who is a do-not-call lead.
    const dncGuest = `${unique("dncguest")}@example.org`;
    await makeLead({ email: dncGuest, doNotCall: true, repId: null });
    const ok = await makeLead();
    await expect(bookMeeting(ok.lead.id, { start, guests: [dncGuest] }, at(NOW))).rejects.toBeInstanceOf(DoNotCallError);
    await expect(getBookingSlots(dnc.lead.id, {}, at(NOW))).rejects.toBeInstanceOf(DoNotCallError);
    expect(insertCalls()).toBe(before);
    for (const made of [dnc, dne, no, ok]) expect((await leadRow(made.lead.id)).status).toBe("interested");
  });

  it("another rep's lead is refused to a rep; an admin may book on any lead but only on their own calendar, so not before connecting it", async () => {
    session.user = eman;
    const sehars = await makeLead();
    await expect(getBookingSlots(sehars.lead.id, {}, at(NOW))).rejects.toBeInstanceOf(NotFoundError);
    session.user = admin;
    await expect(getBookingSlots(sehars.lead.id, {}, at(NOW))).rejects.toBeInstanceOf(CalendarNotConnectedError);
    await expect(bookMeeting(sehars.lead.id, { start: "2027-01-12T16:00:00.000Z" }, at(NOW))).rejects.toBeInstanceOf(CalendarNotConnectedError);
  });

  it("a calendar Google no longer accepts is marked for reconnecting and booking is refused", async () => {
    await db().insert(users).values({ email: "lost@properlypr.com", name: "Lost", role: "rep", status: "approved" });
    const rep = await userByEmail(db(), "lost@properlypr.com");
    expect((await connectCalendar(db(), google, cal, rep)).result).toBe("connected");
    google.dropScopes("lost@properlypr.com", [...CALENDAR_SCOPES]);
    session.user = rep;
    const { lead } = await makeLead({ repId: rep.id });
    await expect(getBookingSlots(lead.id, {}, at(NOW))).rejects.toBeInstanceOf(CalendarReconnectError);
    expect(await loadCalendarView(db(), rep)).toMatchObject({ connected: true, needsReconnect: true });
    await expect(getBookingSlots(lead.id, {}, at(NOW))).rejects.toBeInstanceOf(CalendarReconnectError);
  });

  it("when saving fails the event is taken off the calendar again", async () => {
    const { lead } = await makeLead();
    const start = await firstFree(lead.id);
    // The lead is marked do not email while Google creates the event.
    const original = cal.insertEvent.bind(cal);
    cal.insertEvent = async (token, input) => {
      const event = await original(token, input);
      await db().update(leads).set({ doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date() }).where(eq(leads.id, lead.id));
      return event;
    };
    try {
      await expect(bookMeeting(lead.id, { start }, at(NOW))).rejects.toBeInstanceOf(DoNotEmailError);
    } finally {
      cal.insertEvent = original;
    }
    const events = cal.calendar("sehar@properlypr.com").events.filter((e) => e.attendees.some((a) => a.email === lead.workingEmail));
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("cancelled");
    // No cancellation email to a lead that may no longer be emailed.
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === events[0].id).map((x) => x.kind)).toEqual(["invite"]);
    expect(await db().select().from(meetings).where(eq(meetings.leadId, lead.id))).toHaveLength(0);
    expect((await leadRow(lead.id)).status).toBe("interested");
  });
});

// --- Rule 3: changes ------------------------------------------------------------------------

describe("rescheduling and cancelling from the CRM (rule 3)", () => {
  it("reschedule moves the Google event, Google tells the guests, the lead logs Meeting booked again with the new time", async () => {
    const { lead, meeting, row, start } = await booked();
    const slots = await getBookingSlots(lead.id, { meetingId: meeting.id }, at(NOW));
    const all = slots.days.flatMap((d) => d.slots.map((s) => s.start));
    // Its own time is still offered for itself.
    expect(all).toContain(start);
    const next = all.find((s) => s !== start)!;
    const moved = await rescheduleMeeting(meeting.id, { start: next }, at(NOW));
    expect(moved.startsAt).toBe(next);
    const event = cal.calendar("sehar@properlypr.com").events.find((e) => e.id === row.calendarEventId)!;
    expect(event.start.dateTime).toBe(next);
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === event.id).map((x) => x.kind)).toEqual(["invite", "update"]);
    const after = await leadRow(lead.id);
    expect(after.status).toBe("meeting_booked");
    expect(after.agreedTime?.toISOString()).toBe(next);
    expect((await history(lead.id))[0].note).toContain("Meeting moved from");
    await expect(rescheduleMeeting(meeting.id, { start: next }, at(NOW))).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("only the organizer may move or cancel it; an admin can't change a rep's calendar", async () => {
    const { meeting } = await booked();
    session.user = admin;
    await expect(rescheduleMeeting(meeting.id, { start: "2027-01-08T16:00:00.000Z" }, at(NOW))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelMeeting(meeting.id, { answer: "keep" }, at(NOW))).rejects.toBeInstanceOf(ForbiddenError);
    session.user = eman;
    await expect(cancelMeeting(meeting.id, { answer: "keep" }, at(NOW))).rejects.toBeInstanceOf(NotFoundError);
  });

  it("cancel deletes the event, Google tells the guests, and the rep's answer is logged: Missed meeting", async () => {
    const { lead, meeting, row } = await booked();
    await expect(cancelMeeting(meeting.id, { answer: "meeting_booked" }, at(NOW))).rejects.toBeInstanceOf(InvalidInputError);
    await cancelMeeting(meeting.id, { answer: "missed_meeting", note: "They asked to cancel." }, at(NOW));
    const event = cal.calendar("sehar@properlypr.com").events.find((e) => e.id === row.calendarEventId)!;
    expect(event.status).toBe("cancelled");
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === event.id).map((x) => x.kind)).toEqual(["invite", "cancel"]);
    expect(await meetingRow(meeting.id)).toMatchObject({ status: "cancelled", cancelledBy: "crm", cancelledById: sehar.id });
    expect((await leadRow(lead.id)).status).toBe("missed_meeting");
    expect((await history(lead.id))[0].note).toContain("They asked to cancel.");
    await expect(cancelMeeting(meeting.id, { answer: "keep" }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
  });

  it("cancel keeping the status logs a meeting row; a lead that may no longer be emailed gets no cancellation", async () => {
    const { lead, meeting, row } = await booked();
    await db().update(leads).set({ doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date() }).where(eq(leads.id, lead.id));
    await cancelMeeting(meeting.id, { answer: "keep" }, at(NOW));
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === row.calendarEventId).map((x) => x.kind)).toEqual(["invite"]);
    expect((await leadRow(lead.id)).status).toBe("meeting_booked");
    const [last] = await history(lead.id);
    expect(last).toMatchObject({ kind: "meeting", toStatus: "meeting_booked" });
    expect(last.note).toContain("sent no cancellation");
  });
});

describe("guests who may no longer be emailed, and picks outside the offered days (all-features 2)", () => {
  it("a guest whose address became a do-not-call lead's: moving is refused before Google is asked, and cancelling emails nobody", async () => {
    const guest = `${unique("guest")}@example.org`;
    const { meeting, row } = await booked({}, [guest]);
    // Later the guest's address turns out to be a lead's, and that lead becomes do not call.
    const guestLead = (await makeLead({ email: guest, repId: null })).lead;
    await db().update(leads).set({ doNotCall: true }).where(eq(leads.id, guestLead.id));
    const patches = cal.calls.filter((c) => c.method === "patchEvent").length;
    const slots = await getBookingSlots(meeting.leadId, { meetingId: meeting.id }, at(NOW));
    const next = slots.days.flatMap((d) => d.slots.map((s) => s.start)).find((s) => s !== row.startsAt.toISOString())!;
    await expect(rescheduleMeeting(meeting.id, { start: next }, at(NOW))).rejects.toThrow(new RegExp(`The guest ${guest.replace(/\./g, "\\.")} on this meeting may not be emailed now`));
    await expect(rescheduleMeeting(meeting.id, { start: next }, at(NOW))).rejects.toBeInstanceOf(DoNotCallError);
    expect(cal.calls.filter((c) => c.method === "patchEvent").length).toBe(patches);
    await cancelMeeting(meeting.id, { answer: "keep" }, at(NOW));
    const event = cal.calendar("sehar@properlypr.com").events.find((e) => e.id === row.calendarEventId)!;
    expect(event.status).toBe("cancelled");
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === event.id).map((x) => x.kind)).toEqual(["invite"]);
  });

  it("a guest whose address became a Trash lead's: cancelling emails nobody", async () => {
    const guest = `${unique("trashguest")}@example.org`;
    const { meeting, row } = await booked({}, [guest]);
    await makeLead({ email: guest, repId: null, deleted: true });
    await cancelMeeting(meeting.id, { answer: "keep" }, at(NOW));
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === row.calendarEventId).map((x) => x.kind)).toEqual(["invite"]);
  });

  it("a hand-made pick on a weekend or past the ten working days is refused", async () => {
    const { lead } = await makeLead();
    const before = insertCalls();
    // Saturday 9 January 2027, 10:00 AM in Austin.
    await expect(bookMeeting(lead.id, { start: "2027-01-09T16:00:00.000Z" }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    // Monday 15 February 2027, 10:00 AM in Austin: weeks past the offered days.
    await expect(bookMeeting(lead.id, { start: "2027-02-15T16:00:00.000Z" }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    expect(insertCalls()).toBe(before);
  });

  it("the lead's address on the invite is checked too, even after the lead's working email changed", async () => {
    const { lead, meeting, row } = await booked();
    const old = lead.workingEmail!;
    await db().update(leads).set({ workingEmail: `${unique("newaddr")}@example.org` }).where(eq(leads.id, lead.id));
    // The old address, still on the Google event, unsubscribed through another lead.
    await makeLead({ email: old, doNotEmail: true, repId: null });
    const slots = await getBookingSlots(lead.id, { meetingId: meeting.id }, at(NOW));
    const next = slots.days.flatMap((d) => d.slots.map((s) => s.start)).find((s) => s !== row.startsAt.toISOString())!;
    await expect(rescheduleMeeting(meeting.id, { start: next }, at(NOW))).rejects.toBeInstanceOf(DoNotEmailError);
    await cancelMeeting(meeting.id, { answer: "keep" }, at(NOW));
    expect(cal.calendar("sehar@properlypr.com").notices.filter((x) => x.eventId === row.calendarEventId).map((x) => x.kind)).toEqual(["invite"]);
  });

  it("the meeting's own time is cut out of a merged busy range when moving it", () => {
    const busy = [
      { start: "2027-01-05T15:00:00.000Z", end: "2027-01-05T17:00:00.000Z" },
      { start: "2027-01-06T15:00:00.000Z", end: "2027-01-06T16:00:00.000Z" },
    ];
    expect(withoutRange(busy, { start: new Date("2027-01-05T15:30:00.000Z"), end: new Date("2027-01-05T16:00:00.000Z") })).toEqual([
      { start: "2027-01-05T15:00:00.000Z", end: "2027-01-05T15:30:00.000Z" },
      { start: "2027-01-05T16:00:00.000Z", end: "2027-01-05T17:00:00.000Z" },
      { start: "2027-01-06T15:00:00.000Z", end: "2027-01-06T16:00:00.000Z" },
    ]);
    expect(withoutRange(busy.slice(1), { start: new Date("2027-01-06T15:00:00.000Z"), end: new Date("2027-01-06T16:00:00.000Z") })).toEqual([]);
  });
});

describe("changes made in Google Calendar, read by the meetings job (rule 3)", () => {
  it("a Meet link Google made after the insert is picked up", async () => {
    const { meeting, row } = await booked();
    await db().update(meetings).set({ meetLink: null }).where(eq(meetings.id, meeting.id));
    await syncMeetings({ db: db(), now: new Date(NOW) });
    expect((await meetingRow(meeting.id)).meetLink).toBe(row.meetLink);
  });

  it("is a registered scheduled job, every few minutes", () => {
    const job = scheduledJob(MEETINGS_SYNC_JOB)!;
    expect(job).not.toBeNull();
    const from = new Date(NOW);
    expect(job.next(from).getTime() - NOW).toBeLessThanOrEqual(5 * 60_000);
  });

  it("a move: the meeting and the agreed time take the new time; the status doesn't change", async () => {
    const { lead, meeting, row } = await booked();
    const before = (await history(lead.id)).length;
    expect(fakeMoveEvent(cal.calendar("sehar@properlypr.com"), row.calendarEventId, "2027-01-14T20:00:00.000Z", "2027-01-14T20:30:00.000Z")).toBe(true);
    const result = await syncMeetings({ db: db(), now: new Date(NOW) });
    expect(result.moved).toBeGreaterThanOrEqual(1);
    expect(await meetingRow(meeting.id)).toMatchObject({ startsAt: new Date("2027-01-14T20:00:00.000Z"), status: "scheduled" });
    const after = await leadRow(lead.id);
    expect(after.status).toBe("meeting_booked");
    expect(after.agreedTime?.toISOString()).toBe("2027-01-14T20:00:00.000Z");
    const rows = await history(lead.id);
    expect(rows.length).toBe(before + 1);
    expect(rows[0]).toMatchObject({ kind: "meeting", source: "calendar", changedById: null });
    expect(rows[0].note).toContain("moved in Google Calendar");
    // Running again changes nothing.
    await syncMeetings({ db: db(), now: new Date(NOW) });
    expect((await history(lead.id)).length).toBe(before + 1);
  });

  it("the lead's answer to the invite is kept", async () => {
    const { lead, meeting, row } = await booked();
    fakeRespond(cal.calendar("sehar@properlypr.com"), row.calendarEventId, lead.workingEmail!, "accepted");
    await syncMeetings({ db: db(), now: new Date(NOW) });
    expect((await meetingRow(meeting.id)).leadResponse).toBe("accepted");
  });

  it("a cancellation changes no status by itself: the CRM asks, and the rep's answer is logged once", async () => {
    const { lead, meeting, row } = await booked();
    expect(fakeCancelInGoogle(cal.calendar("sehar@properlypr.com"), row.calendarEventId)).toBe(true);
    const result = await syncMeetings({ db: db(), now: new Date(NOW) });
    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    expect(await meetingRow(meeting.id)).toMatchObject({ status: "cancelled", cancelledBy: "google", cancelAnsweredAt: null });
    expect((await leadRow(lead.id)).status).toBe("meeting_booked");
    const [last] = await history(lead.id);
    expect(last).toMatchObject({ kind: "meeting", source: "calendar", toStatus: "meeting_booked" });
    expect(last.note).toContain("cancelled in Google Calendar");

    // The question shows on the Meetings page (first) and on Today.
    const upcoming = await listMeetings({ tab: "upcoming", organizer: null });
    expect(upcoming[0]).toMatchObject({ id: meeting.id, cancelQuestionOpen: true, canAnswer: true });
    expect((await getTodayMeetings({ now: new Date(NOW) })).map((m) => m.id)).toContain(meeting.id);

    await answerCancelledMeeting(meeting.id, { answer: "missed_meeting" });
    expect((await leadRow(lead.id)).status).toBe("missed_meeting");
    expect((await activeTrack(lead.id))?.kind).toBe("missed_meeting");
    await expect(answerCancelledMeeting(meeting.id, { answer: "keep" })).rejects.toBeInstanceOf(ConflictError);
    expect((await listMeetings({ tab: "upcoming", organizer: null })).map((m) => m.id)).not.toContain(meeting.id);
    expect((await listMeetings({ tab: "past", organizer: null })).map((m) => m.id)).toContain(meeting.id);
  });

  it("an event Google forgot altogether counts as cancelled; keeping the status is an answer too", async () => {
    const { lead, meeting, row } = await booked();
    fakePurgeEvent(cal.calendar("sehar@properlypr.com"), row.calendarEventId);
    await syncMeetings({ db: db(), now: new Date(NOW) });
    expect((await meetingRow(meeting.id)).cancelledBy).toBe("google");
    await answerCancelledMeeting(meeting.id, { answer: "keep", note: "Will call to rebook." });
    expect((await leadRow(lead.id)).status).toBe("meeting_booked");
    expect((await meetingRow(meeting.id)).cancelAnsweredById).toBe(sehar.id);
  });

  it("a meeting cancelled from the CRM can't be answered as a Google cancellation", async () => {
    const { meeting } = await booked();
    await cancelMeeting(meeting.id, { answer: "keep" }, at(NOW));
    await expect(answerCancelledMeeting(meeting.id, { answer: "keep" })).rejects.toBeInstanceOf(ConflictError);
  });
});

// --- Rule 4: where meetings show, and the outcome ----------------------------------------------

describe("the Meetings page, Today and the outcome (rule 4)", () => {
  it("reps see the meetings they booked, admins everyone's (or one organizer's)", async () => {
    const mine = await booked();
    session.user = eman;
    const emans = await makeLead({ repId: eman.id });
    const start = await firstFree(emans.lead.id);
    const hers = await bookMeeting(emans.lead.id, { start }, at(NOW));
    const emanSees = (await listMeetings({ tab: "upcoming", organizer: null })).map((m) => m.id);
    expect(emanSees).toContain(hers.id);
    expect(emanSees).not.toContain(mine.meeting.id);
    session.user = sehar;
    expect((await listMeetings({ tab: "upcoming", organizer: eman.id })).map((m) => m.id)).not.toContain(hers.id);
    session.user = admin;
    const all = (await listMeetings({ tab: "upcoming", organizer: null })).map((m) => m.id);
    expect(all).toEqual(expect.arrayContaining([hers.id, mine.meeting.id]));
    const onlyEman = (await listMeetings({ tab: "upcoming", organizer: eman.id })).map((m) => m.id);
    expect(onlyEman).toContain(hers.id);
    expect(onlyEman).not.toContain(mine.meeting.id);
  });

  it("Today lists the person's meetings that day", async () => {
    const { meeting, start } = await booked();
    const sameDay = new Date(Date.parse(start) - 2 * 60 * 60_000);
    expect((await getTodayMeetings({ now: sameDay })).map((m) => m.id)).toContain(meeting.id);
    const dayBefore = new Date(Date.parse(start) - 30 * 60 * 60_000);
    expect((await getTodayMeetings({ now: dayBefore })).map((m) => m.id)).not.toContain(meeting.id);
    session.user = admin;
    expect((await getTodayMeetings({ now: sameDay })).map((m) => m.id)).not.toContain(meeting.id);
  });

  it("the outcome is logged once the meeting has started: held, or a no-show with Missed meeting", async () => {
    const held = await booked();
    await expect(logMeetingOutcome(held.meeting.id, { outcome: "held" }, at(NOW))).rejects.toBeInstanceOf(ConflictError);
    const later = Date.parse(held.start) + 40 * 60_000;
    await expect(logMeetingOutcome(held.meeting.id, { outcome: "great" }, at(later))).rejects.toBeInstanceOf(InvalidInputError);
    await logMeetingOutcome(held.meeting.id, { outcome: "held", note: "Went well." }, at(later));
    expect(await meetingRow(held.meeting.id)).toMatchObject({ outcome: "held", outcomeById: sehar.id });
    expect((await leadRow(held.lead.id)).status).toBe("meeting_booked");

    const missed = await booked();
    const after = Date.parse(missed.start) + 40 * 60_000;
    session.user = admin;
    await logMeetingOutcome(missed.meeting.id, { outcome: "no_show", missedMeeting: true }, at(after));
    expect(await meetingRow(missed.meeting.id)).toMatchObject({ outcome: "no_show", outcomeById: admin.id });
    expect((await leadRow(missed.lead.id)).status).toBe("missed_meeting");
    session.user = eman;
    await expect(logMeetingOutcome(missed.meeting.id, { outcome: "held" }, at(after))).rejects.toBeInstanceOf(NotFoundError);

    // Once held, deleting the past event in Google Calendar asks nothing.
    fakeCancelInGoogle(cal.calendar("sehar@properlypr.com"), held.row.calendarEventId);
    await syncMeetings({ db: db(), now: new Date(later) });
    expect(await meetingRow(held.meeting.id)).toMatchObject({ status: "scheduled", outcome: "held", cancelledBy: null });
  });
});
