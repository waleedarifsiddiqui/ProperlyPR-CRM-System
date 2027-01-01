import { and, asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLog, leadStatusHistory, leadTracks, leads, meetings, organizations, tasks, users } from "@/db/schema";
import { meetingStateOf, needsRecovery } from "@/lib/meeting-state";
import { easternInstant } from "@/lib/time";
import { ConflictError, NotFoundError } from "@/server/errors";
import { fakeFaults } from "@/server/fake-google-calendar";
import { setGoogleClientForTests } from "@/server/google-api";
import { setCalendarClientForTests } from "@/server/google-calendar";
import { changeLeadStatusReporting, loadLeadDetail } from "@/server/leads";
import { calendarEventIdFor } from "@/server/meeting-calendar-write";
import { changeStatusWithMeeting, listPendingSlots, rescheduleMeeting, sendMeetingInvite, verifyMeetingCalendar } from "@/server/meetings";
import { recordMissedInvitations } from "@/server/missed-invitations";
import { loadTodayWork } from "@/server/today-work";
import { loadEmailsDue } from "@/server/sales-inbox";
import { loadSummary } from "@/server/lead-summary";
import { connectCalendar, createFakeCalendarApi, type FakeCalendarApi } from "../helpers/fake-calendar";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 8.4, docs/done/rep-workflow-fixes.md section 4 ("Match meeting labels,
 * deadlines and recovery to calendar reality"), checks 4B and 4C: the real
 * server functions (status change, invite dispatch, the meetings job's missed
 * invitations, Today, Meetings, Emails due, the calendar check) against an
 * in-memory database and the fake Google Calendar (tests/helpers/fake-calendar.ts),
 * on the fixed clock (src/lib/clock.ts) moved to each instant the check names.
 * Nothing reaches Google.
 *
 * The rep walkthrough (4A, and 4B's 3:27 PM screens) is tests/e2e/rep-workflow/meeting-state-84.spec.ts.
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
let omar: User;
let google: FakeGoogle;
let cal: FakeCalendarApi;
const HOST = "hunza.k@properlypr.com";
let n = 0;

/** An instant on Friday, January 1, 2027, US Eastern. */
const jan1 = (h: number, m: number) => easternInstant("2027-01-01", h, m);
/** Monday, January 4, 2027, US Eastern. */
const jan4 = (h: number, m: number) => easternInstant("2027-01-04", h, m);

/**
 * The clock at `instant`: the process's Date, which the server's `now()`
 * (src/lib/clock.ts) reads outside the e2e test routes.
 */
function setNow(instant: Date) {
  vi.setSystemTime(instant);
}

async function makeLead(values: { email?: string | null } = {}) {
  n++;
  const name = `Calendar Reality Org ${n}`;
  const [org] = await db()
    .insert(organizations)
    .values({ name, mailingAddress: "1 TEST ST, TRENTON, NJ 08608", assignedRepId: sehar.id })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Dana Reyes",
      workingEmail: values.email === undefined ? `dana${n}@example.org` : values.email,
      emailAllowed: "yes",
      status: "interested",
      assignedRepId: sehar.id,
    })
    .returning();
  return { lead, org, name };
}

/** "2027-01-01 14:35": the agreed-time input, in Eastern. */
function input(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

async function openTasks(leadId: string) {
  return db().select().from(tasks).where(and(eq(tasks.leadId, leadId), eq(tasks.status, "open"))).orderBy(asc(tasks.dueAt));
}

async function leadTasks(leadId: string) {
  return db().select().from(tasks).where(eq(tasks.leadId, leadId)).orderBy(asc(tasks.createdAt));
}

async function timeline(leadId: string) {
  return db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(asc(leadStatusHistory.createdAt));
}

function hostCalendar() {
  return cal.calendar(HOST);
}

function eventsFor(leadId: string, start: Date) {
  const ids = [0, 1, 2, 3, 4].map((a) => calendarEventIdFor(leadId, start, a));
  return hostCalendar().events.filter((e) => ids.includes(e.id));
}

function invitesFor(leadId: string, start: Date) {
  const ids = new Set(eventsFor(leadId, start).map((e) => e.id));
  return hostCalendar().notices.filter((x) => x.kind === "invite" && ids.has(x.eventId));
}

async function slotOf(leadId: string) {
  const summary = await loadSummary(db(), leadId);
  return summary!.meetingSlot;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  setNow(jan1(11, 50));
  session.db = db();
  const made = await db()
    .insert(users)
    .values([
      { email: "cr.admin@properlypr.com", name: "Cr Admin", role: "admin", status: "approved" },
      { email: "cr.sehar@properlypr.com", name: "Sehar", role: "rep", status: "approved" },
      { email: "cr.omar@properlypr.com", name: "Omar", role: "rep", status: "approved" },
    ])
    .returning();
  expect(made).toHaveLength(3);
  admin = await userByEmail(db(), "cr.admin@properlypr.com");
  sehar = await userByEmail(db(), "cr.sehar@properlypr.com");
  omar = await userByEmail(db(), "cr.omar@properlypr.com");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  cal = createFakeCalendarApi(google);
  setCalendarClientForTests(() => cal);
  const connected = await connectCalendar(db(), google, cal, admin, { as: HOST });
  expect(connected).toMatchObject({ result: "connected" });
});

afterEach(() => {
  fakeFaults(hostCalendar()).afterWrite = [];
  fakeFaults(hostCalendar()).reads = 0;
  session.user = null;
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  setGoogleClientForTests(null);
  setCalendarClientForTests(null);
});

// --- 4B: five-minute notice ---------------------------------------------------------------

describe("4B: logged at 2:30 PM for 2:35 PM", () => {
  /** A lead with no working email, Meeting booked logged at 2:30 PM for 2:35 PM by Sehar. */
  async function shortNotice() {
    setNow(jan1(14, 30));
    session.user = sehar;
    const made = await makeLead({ email: null });
    const result = await changeStatusWithMeeting(made.lead.id, "meeting_booked", null, null, input(jan1(14, 35)));
    return { ...made, result };
  }

  it("4B-1: immediate action, effective due 2:35 PM, policy due 2:45 PM kept in history, zero retroactive reminders", async () => {
    const { lead, result } = await shortNotice();
    expect(result.meeting).toMatchObject({ state: "pending" });
    const open = await openTasks(lead.id);
    expect(open).toHaveLength(1);
    expect(open[0].dueAt.toISOString()).toBe(jan1(14, 35).toISOString());
    expect(open[0].trackStep).toBe(0);
    // The day-before and morning-of reminders were never made (their times had passed).
    expect((await leadTasks(lead.id)).map((t) => t.trackStep)).toEqual([0]);
    const started = (await timeline(lead.id)).find((r) => r.kind === "track_started");
    expect(started?.note).toMatch(/Invite due by .*2:35 PM.*the meeting's start.*15-minute policy deadline, .*2:45 PM/);
    expect(await slotOf(lead.id)).toBe("none");
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: jan1(14, 35), slot: "none", now: jan1(14, 30) })).toBe("invite_pending");
    // The Meetings page shows the pending slot with both deadlines.
    const [slot] = (await listPendingSlots({ organizer: null })).filter((p) => p.leadId === lead.id);
    expect(slot).toMatchObject({ inviteDueAt: jan1(14, 35).toISOString(), policyDueAt: jan1(14, 45).toISOString(), started: false, slot: "none" });
    expect(eventsFor(lead.id, jan1(14, 35))).toHaveLength(0);
  });

  it.each([
    { label: "2:34 PM", at: jan1(14, 34), sends: true },
    { label: "exactly 2:35 PM", at: jan1(14, 35), sends: false },
    { label: "2:36 PM", at: jan1(14, 36), sends: false },
  ])("4B-2: dispatched at $label: only 2:34 PM can send", async ({ at, sends }) => {
    const { lead } = await shortNotice();
    // The address is repaired at 2:31 PM.
    setNow(jan1(14, 31));
    await db().update(leads).set({ workingEmail: `dana.fixed${n}@example.org` }).where(eq(leads.id, lead.id));
    setNow(at);
    if (sends) {
      const sent = await sendMeetingInvite(lead.id, { durationMinutes: 30 });
      expect(sent.already).toBe(false);
      expect(sent.meeting.startsAt).toBe(jan1(14, 35).toISOString());
      expect(eventsFor(lead.id, jan1(14, 35))).toHaveLength(1);
      expect(invitesFor(lead.id, jan1(14, 35))).toHaveLength(1);
      expect(await slotOf(lead.id)).toBe("confirmed");
      // No reminder after the invite: the day-before and morning-of times have passed (skipped, not created).
      expect(await openTasks(lead.id)).toHaveLength(0);
    } else {
      await expect(sendMeetingInvite(lead.id, { durationMinutes: 30 })).rejects.toThrow(ConflictError);
      await expect(sendMeetingInvite(lead.id, { durationMinutes: 30 })).rejects.toThrow(/has started, so its invite can't be sent any more/);
      expect(eventsFor(lead.id, jan1(14, 35))).toHaveLength(0);
      expect(invitesFor(lead.id, jan1(14, 35))).toHaveLength(0);
    }
  });

  it("4B-3: at 3:27 PM the two missed-invite runs offer Verify outcome and Reschedule on Today and Meetings, no stale send, no automatic no-show, history kept", async () => {
    const runs = [];
    for (const at of [jan1(14, 35), jan1(14, 36)]) {
      const { lead } = await shortNotice();
      setNow(jan1(14, 31));
      await db().update(leads).set({ workingEmail: `dana.late${n}@example.org` }).where(eq(leads.id, lead.id));
      setNow(at);
      await expect(sendMeetingInvite(lead.id, { durationMinutes: 30 })).rejects.toThrow(ConflictError);
      runs.push(lead.id);
    }
    setNow(jan1(15, 27));
    // The meetings job, twice (a replay writes nothing more).
    await recordMissedInvitations({ db: db(), now: jan1(15, 27) });
    await recordMissedInvitations({ db: db(), now: jan1(15, 27) });
    session.user = sehar;
    const work = await loadTodayWork(db(), sehar, { now: jan1(15, 27) });
    const rows = Object.values(work.sections).flat();
    const pending = await listPendingSlots({ organizer: null });
    for (const leadId of runs) {
      const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
      expect(row.status).toBe("meeting_booked");
      const missed = (await leadTasks(leadId)).filter((t) => t.cancelReason === "invite_missed");
      expect(missed).toHaveLength(1);
      expect(missed[0].dueAt.toISOString()).toBe(jan1(14, 35).toISOString());
      expect(await openTasks(leadId)).toHaveLength(0);
      expect(await db().select().from(meetings).where(eq(meetings.leadId, leadId))).toHaveLength(0);
      expect(eventsFor(leadId, jan1(14, 35))).toHaveLength(0);
      const notes = (await timeline(leadId)).map((r) => r.note ?? "");
      expect(notes.filter((t) => /^Missed invitation/.test(t))).toHaveLength(1);
      expect(notes.some((t) => /15-minute policy deadline, .*2:45 PM/.test(t))).toBe(true);
      expect(notes.some((t) => /no-show/i.test(t) && !/doesn't assume a no-show/.test(t))).toBe(false);
      // Today: one row for the lead, labelled Missed invitation, whose action is Verify outcome / Reschedule.
      const todayRows = rows.filter((r) => r.lead.id === leadId);
      expect(todayRows).toHaveLength(1);
      const lead = todayRows[0].lead;
      const state = meetingStateOf({ status: lead.status, agreedTime: lead.agreedTime, slot: lead.meetingSlot, now: jan1(15, 27) });
      expect(state).toBe("missed_invitation");
      expect(needsRecovery(state, lead.agreedTime, jan1(15, 27))).toBe(true);
      // Meetings: the slot is a missed invitation (started), still listed for the rep to verify or reschedule.
      const slot = pending.find((p) => p.leadId === leadId);
      expect(slot).toMatchObject({ started: true, slot: "none" });
    }
  });
});

// --- 4C: recovery and retry ---------------------------------------------------------------

describe("4C: a future agreement, an unclear answer, the retry and the duplicate confirmation", () => {
  async function agreedMonday(email?: string | null) {
    setNow(jan1(11, 50));
    session.user = sehar;
    const made = await makeLead({ email });
    return made;
  }

  it("4C-1: a future agreement keeps the normal 15-minute deadline", async () => {
    const { lead } = await agreedMonday(null);
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(jan4(15, 30)));
    expect(result.meeting).toMatchObject({ state: "pending" });
    const [invite] = await openTasks(lead.id);
    expect(invite.dueAt.toISOString()).toBe(jan1(12, 5).toISOString());
    const started = (await timeline(lead.id)).find((r) => r.kind === "track_started");
    expect(started?.note).toMatch(/Invite due by .*12:05 PM ET \(15 minutes after the meeting was agreed\)/);
  });

  it("4C-2: write made, answer lost, read-back failing: Needs verification; the retry reconciles first and adopts: one event, one invitation; a duplicate confirmation changes nothing", async () => {
    const { lead } = await agreedMonday();
    const start = jan4(15, 30);
    fakeFaults(hostCalendar()).afterWrite.push("timeout");
    fakeFaults(hostCalendar()).reads = 1;
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(start));
    expect(result.meeting?.state).toBe("needs_verification");
    expect(result.meeting?.message).not.toMatch(/no invite went out/);
    expect(eventsFor(lead.id, start)).toHaveLength(1);
    expect(invitesFor(lead.id, start)).toHaveLength(1);
    expect(await slotOf(lead.id)).toBe("uncertain");
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: start, slot: await slotOf(lead.id), now: jan1(11, 51) })).toBe("needs_verification");
    const [note] = await db().select().from(auditLog).where(and(eq(auditLog.action, "meeting.calendar_uncertain"), eq(auditLog.targetId, lead.id)));
    expect(note.details).toMatchObject({ startsMs: start.getTime(), eventId: calendarEventIdFor(lead.id, start, 0) });
    // The invite step stays open meanwhile (nothing is counted as sent without evidence).
    expect((await openTasks(lead.id)).map((t) => t.trackStep)).toEqual([0]);
    // Emails due shows the invitation as Needs verification too.
    const due = await loadEmailsDue(db(), sehar, { now: jan1(11, 52) });
    expect(due.items.find((i) => i.lead.id === lead.id)?.meetingSlot).toBe("uncertain");

    // The retry (Prepare invite again): the earlier write is read back first and adopted, nothing new is made.
    const insertsBefore = cal.calls.filter((c) => c.method === "insertEvent").length;
    const sent = await sendMeetingInvite(lead.id, { durationMinutes: 30 });
    expect(sent.already).toBe(true);
    expect(cal.calls.filter((c) => c.method === "insertEvent").length).toBe(insertsBefore);
    expect(eventsFor(lead.id, start)).toHaveLength(1);
    expect(invitesFor(lead.id, start)).toHaveLength(1);
    const rows = await db().select().from(meetings).where(eq(meetings.leadId, lead.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ calendarEventId: calendarEventIdFor(lead.id, start, 0), organizerEmail: HOST, organizerId: sehar.id });
    expect(await slotOf(lead.id)).toBe("confirmed");
    expect(await openTasks(lead.id).then((t) => t.every((x) => x.trackStep !== 0))).toBe(true);

    // Duplicate confirmations: the same send again, and a calendar check, write nothing more.
    const again = await sendMeetingInvite(lead.id, { durationMinutes: 30 });
    expect(again.already).toBe(true);
    expect(await verifyMeetingCalendar(lead.id)).toMatchObject({ result: "nothing" });
    expect(await db().select().from(meetings).where(eq(meetings.leadId, lead.id))).toHaveLength(1);
    expect(eventsFor(lead.id, start)).toHaveLength(1);
    expect(invitesFor(lead.id, start)).toHaveLength(1);
  });

  it("4C-3: answer lost but the read-back works: adopted at once, confirmed; Google's 409 on a replayed id is adopted, not duplicated", async () => {
    const { lead } = await agreedMonday();
    const start = jan4(10, 0);
    fakeFaults(hostCalendar()).afterWrite.push(503);
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(start));
    expect(result.meeting?.state).toBe("confirmed");
    expect(eventsFor(lead.id, start)).toHaveLength(1);
    expect(invitesFor(lead.id, start)).toHaveLength(1);
    expect(await db().select().from(meetings).where(eq(meetings.leadId, lead.id))).toHaveLength(1);
    expect(await slotOf(lead.id)).toBe("confirmed");
  });

  it("4C-4: still uncertain: the calendar check confirms from the event tied to the lead and slot; checked twice, one meeting", async () => {
    const { lead } = await agreedMonday();
    const start = jan4(11, 0);
    fakeFaults(hostCalendar()).afterWrite.push("timeout");
    fakeFaults(hostCalendar()).reads = 2;
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(start));
    expect(result.meeting?.state).toBe("needs_verification");
    // Google still not answering the check: still Needs verification.
    expect(await verifyMeetingCalendar(lead.id)).toMatchObject({ result: "uncertain" });
    expect(await slotOf(lead.id)).toBe("uncertain");
    // Answering now: the event for this lead and slot is the evidence.
    expect(await verifyMeetingCalendar(lead.id)).toMatchObject({ result: "confirmed" });
    expect(await verifyMeetingCalendar(lead.id)).toMatchObject({ result: "nothing" });
    expect(await db().select().from(meetings).where(eq(meetings.leadId, lead.id))).toHaveLength(1);
    expect(eventsFor(lead.id, start)).toHaveLength(1);
    expect(invitesFor(lead.id, start)).toHaveLength(1);
    expect(await slotOf(lead.id)).toBe("confirmed");
  });

  it("4C-4b: a second rep can neither check nor confirm another rep's uncertain meeting; the server refuses and writes nothing", async () => {
    const { lead } = await agreedMonday();
    const start = jan4(13, 0);
    fakeFaults(hostCalendar()).afterWrite.push("timeout");
    fakeFaults(hostCalendar()).reads = 1;
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(start));
    expect(result.meeting?.state).toBe("needs_verification");
    session.user = omar;
    await expect(verifyMeetingCalendar(lead.id)).rejects.toThrow(NotFoundError);
    await expect(sendMeetingInvite(lead.id, { durationMinutes: 30 })).rejects.toThrow();
    expect(await db().select().from(meetings).where(eq(meetings.leadId, lead.id))).toHaveLength(0);
    expect(await slotOf(lead.id)).toBe("uncertain");
    // Omar's Meetings page doesn't list it either.
    expect((await listPendingSlots({ organizer: null })).some((p) => p.leadId === lead.id)).toBe(false);
    // Sehar still can.
    session.user = sehar;
    expect(await verifyMeetingCalendar(lead.id)).toMatchObject({ result: "confirmed" });
  });

  it("4C-5: an uncertain slot whose start passes is not recorded as a missed invitation; Today offers Verify outcome / Reschedule", async () => {
    setNow(jan1(14, 0));
    session.user = sehar;
    const { lead } = await makeLead();
    const start = jan1(15, 0);
    fakeFaults(hostCalendar()).afterWrite.push("timeout");
    fakeFaults(hostCalendar()).reads = 1;
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(start));
    expect(result.meeting?.state).toBe("needs_verification");
    setNow(jan1(15, 27));
    await recordMissedInvitations({ db: db(), now: jan1(15, 27) });
    expect((await leadTasks(lead.id)).filter((t) => t.cancelReason === "invite_missed")).toHaveLength(0);
    const work = await loadTodayWork(db(), sehar, { now: jan1(15, 27) });
    const row = Object.values(work.sections)
      .flat()
      .find((r) => r.lead.id === lead.id);
    expect(row).toBeTruthy();
    const state = meetingStateOf({ status: row!.lead.status, agreedTime: row!.lead.agreedTime, slot: row!.lead.meetingSlot, now: jan1(15, 27) });
    expect(state).toBe("needs_verification");
    expect(needsRecovery(state, row!.lead.agreedTime, jan1(15, 27))).toBe(true);
  });

  it("4C-6: rescheduled once: the prior slot's reminders retire, one event moved, one current slot, the credit kept", async () => {
    const { lead } = await agreedMonday();
    const start = jan4(15, 30);
    const result = await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(start));
    expect(result.meeting?.state).toBe("confirmed");
    const before = await openTasks(lead.id);
    expect(before.length).toBeGreaterThan(0);
    const [meeting] = await db().select().from(meetings).where(eq(meetings.leadId, lead.id));
    const next = easternInstant("2027-01-05", 11, 0);
    await rescheduleMeeting(meeting.id, { start: next.toISOString() });
    const old = await db().select().from(tasks).where(and(eq(tasks.leadId, lead.id)));
    for (const t of before) expect(old.find((x) => x.id === t.id)?.status).toBe("cancelled");
    const open = await openTasks(lead.id);
    // The reminders now belong to the new slot's follow-up (none for the old time).
    const [track] = await db().select().from(leadTracks).where(and(eq(leadTracks.leadId, lead.id), eq(leadTracks.status, "active")));
    for (const t of open) expect(t.trackId).toBe(track.id);
    const rows = await db().select().from(meetings).where(eq(meetings.leadId, lead.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].startsAt.toISOString()).toBe(next.toISOString());
    expect(rows[0].organizerId).toBe(sehar.id);
    expect(hostCalendar().events.filter((e) => e.id === meeting.calendarEventId)).toHaveLength(1);
    expect(invitesFor(lead.id, start)).toHaveLength(1);
    const [row] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(row.agreedTime?.toISOString()).toBe(next.toISOString());
    expect(await slotOf(lead.id)).toBe("confirmed");
  });

  it("4C-7: the missed-invite action records the outcome once (a double click) and keeps an unrelated follow-up intact", async () => {
    setNow(jan1(14, 30));
    session.user = sehar;
    const { lead } = await makeLead({ email: null });
    await changeStatusWithMeeting(lead.id, "meeting_booked", null, null, input(jan1(14, 35)));
    const [manual] = await db()
      .insert(tasks)
      .values({ leadId: lead.id, organizationId: lead.organizationId, type: "custom", title: "Send the board packet", dueAt: jan4(9, 0), status: "open", ownerId: sehar.id, createdById: sehar.id })
      .returning();
    setNow(jan1(15, 27));
    await recordMissedInvitations({ db: db(), now: jan1(15, 27) });
    const detail = await loadLeadDetail(db(), sehar, lead.id);
    expect(meetingStateOf({ status: detail.status, agreedTime: detail.agreedTime, slot: detail.meetingSlot, now: jan1(15, 27) })).toBe("missed_invitation");
    // Verify outcome → they met (Interested), clicked twice with the same request key.
    const key = "8a4f5c1e-0f7b-4a52-9d1e-5b3c2a1d0e84";
    const first = await changeLeadStatusReporting(lead.id, "interested", "Met on the phone at 2:35 PM.", null, null, { requestKey: key });
    const second = await changeLeadStatusReporting(lead.id, "interested", "Met on the phone at 2:35 PM.", null, null, { requestKey: key });
    expect(first.duplicate ?? false).toBe(false);
    expect(second.duplicate).toBe(true);
    const outcomes = (await timeline(lead.id)).filter((r) => r.kind === "status_change" && r.toStatus === "interested");
    expect(outcomes).toHaveLength(1);
    const [still] = await db().select().from(tasks).where(eq(tasks.id, manual.id));
    expect(still.status).toBe("open");
  });
});
