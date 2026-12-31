import { and, asc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { followUpSettings, leadStatusHistory, leadTracks, leads, organizations, tasks, users, type User } from "@/db/schema";
import {
  decideOutcome,
  DEFAULT_FOLLOW_UP_TIMES,
  easternMinuteOfDay,
  followUpHint,
  formatTimeOfDay,
  missedCallAlreadyCounted,
  nurtureDay,
  outcomeClass,
  parseFollowUpTimes,
  parseTimeOfDay,
  slotMinutes,
  stepDueAt,
  timeInputValue,
  trackDayOne,
  trackEndStatus,
  trackForOutcome,
  trackStep,
  type DueContext,
} from "@/lib/follow-up";
import { LEAD_STATUSES } from "@/lib/status-values";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { ConflictError, ForbiddenError, InvalidInputError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { getFollowUpTimes, loadFollowUpTimes, saveFollowUpTimes } from "@/server/follow-up";
import { assignRep, changeLeadStatus, changeLeadStatusReporting, markLeadDoNotCall } from "@/server/leads";
import { getTodayTasks, loadNotificationSummary } from "@/server/task-summary";
import { completeTask, createTask, deleteTask, reopenTask, updateTask } from "@/server/tasks";
import { trashOrganization } from "@/server/trash";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * The follow-up system, unit 3.7a-1 (done rules docs/done/follow-up.md 1, 2,
 * 3, 4, 6 and 8): the pure rules in src/lib/follow-up.ts, then the engine in
 * src/server/follow-up.ts through the real paths that drive it (a status
 * change with a note, completing and deleting a step, the stops) against an
 * in-memory database. JustCall dispositions are covered in
 * justcall-dispositions-missed.test.ts.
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

// --- Pure rules ---------------------------------------------------------------------

describe("which outcome starts which track (rule 1)", () => {
  it("maps every status: missed calls, callback, email, nurture, not interested, the stops, the rest neutral", () => {
    expect(outcomeClass("no_answer")).toBe("missed");
    expect(outcomeClass("voicemail")).toBe("missed");
    expect(outcomeClass("callback_requested")).toBe("callback");
    expect(outcomeClass("email_requested")).toBe("email");
    expect(outcomeClass("nurture")).toBe("nurture");
    expect(outcomeClass("not_interested")).toBe("not_interested");
    for (const s of ["interested", "do_not_call", "closed_for_now"] as const) {
      expect(outcomeClass(s)).toBe("stop");
    }
    // Unit 3.7c: track 2 (follow-up-meeting.test.ts).
    expect(outcomeClass("meeting_booked")).toBe("meeting");
    expect(outcomeClass("missed_meeting")).toBe("missed_meeting");
    // Wrong number lands on Not connected: no track (rule 1); nor New or Requested more info.
    for (const s of ["new", "not_connected", "requested_more_info"] as const) expect(outcomeClass(s)).toBe("neutral");
    // Every status is classed.
    for (const s of LEAD_STATUSES) expect(outcomeClass(s)).toBeTypeOf("string");
  });

  it("starts the matching track; Not interested starts Nurture's 90-day variant", () => {
    expect(trackForOutcome("no_answer")).toEqual({ kind: "no_answer", variant: null });
    expect(trackForOutcome("voicemail")).toEqual({ kind: "no_answer", variant: null });
    expect(trackForOutcome("callback_requested")).toEqual({ kind: "callback", variant: null });
    expect(trackForOutcome("email_requested")).toEqual({ kind: "email", variant: null });
    expect(trackForOutcome("nurture")).toEqual({ kind: "nurture", variant: null });
    expect(trackForOutcome("not_interested")).toEqual({ kind: "nurture", variant: "after_not_interested" });
    expect(trackForOutcome("not_connected")).toBeNull();
    expect(trackForOutcome("interested")).toBeNull();
  });
});

describe("the tracks' steps (rules 1 and 4)", () => {
  it("No answer: Day 3 and Day 6 calls at a new time of day, then Closed for now", () => {
    expect(trackStep("no_answer", null, 0)).toMatchObject({
      title: "No answer: Day 3 call, new time of day",
      taskType: "call_back",
      timing: { at: "day", day: 3, slot: "new" },
    });
    expect(trackStep("no_answer", null, 1)).toMatchObject({ title: "No answer: Day 6 call, new time of day", timing: { at: "day", day: 6, slot: "new" } });
    expect(trackStep("no_answer", null, 2)).toBeNull();
    expect(trackEndStatus("no_answer")).toBe("closed_for_now");
  });

  it("Callback: the agreed time, Day 3, Day 6, then Nurture", () => {
    expect(trackStep("callback", null, 0)).toMatchObject({ title: "Callback requested: Call at the agreed time", timing: { at: "agreed" } });
    expect(trackStep("callback", null, 1)).toMatchObject({ timing: { at: "day", day: 3, slot: "default" } });
    expect(trackStep("callback", null, 2)).toMatchObject({ title: "Callback requested: Day 6 final call", timing: { at: "day", day: 6 } });
    expect(trackStep("callback", null, 3)).toBeNull();
    expect(trackEndStatus("callback")).toBe("nurture");
  });

  it("Email requested: email within 15 min, Day 3 call, email right after, Day 5 final call, then Nurture", () => {
    expect(trackStep("email", null, 0)).toMatchObject({ taskType: "send_info", timing: { at: "soon", minutes: 15 } });
    expect(trackStep("email", null, 1)).toMatchObject({ taskType: "call_back", timing: { at: "day", day: 3 } });
    expect(trackStep("email", null, 2)).toMatchObject({ taskType: "send_info", timing: { at: "now" } });
    expect(trackStep("email", null, 3)).toMatchObject({ title: "Email requested: Day 5 final call", timing: { at: "day", day: 5 } });
    expect(trackStep("email", null, 4)).toBeNull();
    expect(trackEndStatus("email")).toBe("nurture");
  });

  it("Nurture: after 30 days, after 60 days, then every 90 days, and never ends; after Not interested, every 90 days", () => {
    expect([0, 1, 2, 3, 10].map((i) => nurtureDay(null, i))).toEqual([31, 61, 151, 241, 871]);
    expect([0, 1, 2].map((i) => nurtureDay("after_not_interested", i))).toEqual([91, 181, 271]);
    expect(trackStep("nurture", null, 0)).toMatchObject({ title: "Nurture: Call and email after 30 days", taskType: "follow_up" });
    expect(trackStep("nurture", null, 1)?.title).toBe("Nurture: Call and email after 60 days");
    expect(trackStep("nurture", null, 50)?.title).toBe("Nurture: Call and email, every 90 days");
    expect(trackStep("nurture", "after_not_interested", 0)?.title).toBe("Nurture: First check-in after 90 days");
    expect(trackEndStatus("nurture")).toBeNull();
    expect(trackStep("nurture", null, -1)).toBeNull();
    expect(trackStep("nurture", null, 1.5)).toBeNull();
  });
});

describe("day counting and due times (rule 2)", () => {
  const times = DEFAULT_FOLLOW_UP_TIMES;
  const ctx = (extra: Partial<DueContext> = {}): DueContext => ({
    dayOne: "2027-01-01",
    times,
    lastAttemptAt: null,
    agreedTime: null,
    now: new Date("2027-01-01T15:00:00Z"),
    ...extra,
  });

  it("Day 1 is the first day and every calendar day counts, Sundays included", () => {
    // Fri Jan 1 is Day 1, so Day 3 is Sunday Jan 3 (not skipped) at 11:00 AM Eastern.
    expect(stepDueAt({ timing: { at: "day", day: 3, slot: "default" } }, ctx()).toISOString()).toBe("2027-01-03T16:00:00.000Z");
    expect(stepDueAt({ timing: { at: "day", day: 6, slot: "default" } }, ctx()).toISOString()).toBe("2027-01-06T16:00:00.000Z");
  });

  it("days are Eastern calendar days, across the change to summer time", () => {
    // Mar 14, 2027 is the switch; Day 3 from Mar 13 is Mar 15 at 11:00 EDT (15:00 UTC).
    const due = stepDueAt({ timing: { at: "day", day: 3, slot: "default" } }, ctx({ dayOne: "2027-03-13", now: new Date("2027-03-13T15:00:00Z") }));
    expect(due.toISOString()).toBe("2027-03-15T15:00:00.000Z");
    // An outcome at 10 PM Eastern on Dec 31 (3 AM UTC on Jan 1) starts on Dec 31.
    expect(trackDayOne("no_answer", new Date("2027-01-01T03:00:00Z"), null, new Date("2027-01-01T03:00:00Z"))).toBe("2026-12-31");
  });

  it("a new time of day is the default time further from the call before it (a tie goes to the second)", () => {
    const at = (h: number, m = 0) => easternInstant("2027-01-01", h, m);
    expect(slotMinutes(times, "new", at(11, 5))).toBe(15 * 60);
    expect(slotMinutes(times, "new", at(16))).toBe(11 * 60);
    expect(slotMinutes(times, "new", at(13))).toBe(15 * 60);
    expect(slotMinutes(times, "new", at(8))).toBe(15 * 60);
    expect(slotMinutes(times, "new", null)).toBe(11 * 60);
    expect(slotMinutes(times, "default", at(11))).toBe(11 * 60);
    expect(easternMinuteOfDay(at(14, 45))).toBe(14 * 60 + 45);
    const due = stepDueAt({ timing: { at: "day", day: 3, slot: "new" } }, ctx({ lastAttemptAt: at(10, 30) }));
    expect(due.toISOString()).toBe(easternInstant("2027-01-03", 15, 0).toISOString());
    // Admins' own times.
    const own = { firstSlotMinutes: 9 * 60 + 30, secondSlotMinutes: 17 * 60 };
    expect(stepDueAt({ timing: { at: "day", day: 3, slot: "new" } }, ctx({ times: own, lastAttemptAt: at(17) })).toISOString()).toBe(
      easternInstant("2027-01-03", 9, 30).toISOString(),
    );
  });

  it("a step whose time has passed is due now; the agreed time, soon and right after", () => {
    const now = new Date("2027-01-10T15:00:00Z");
    expect(stepDueAt({ timing: { at: "day", day: 3, slot: "default" } }, ctx({ now }))).toEqual(now);
    const agreed = new Date("2027-01-12T19:30:00Z");
    expect(stepDueAt({ timing: { at: "agreed" } }, ctx({ now, agreedTime: agreed }))).toEqual(agreed);
    expect(stepDueAt({ timing: { at: "agreed" } }, ctx({ now, agreedTime: new Date("2027-01-09T00:00:00Z") }))).toEqual(now);
    expect(stepDueAt({ timing: { at: "agreed" } }, ctx({ now }))).toEqual(now);
    expect(stepDueAt({ timing: { at: "soon", minutes: 15 } }, ctx({ now })).toISOString()).toBe("2027-01-10T15:15:00.000Z");
    expect(stepDueAt({ timing: { at: "now" } }, ctx({ now }))).toEqual(now);
  });

  it("a callback's Day 1 is the agreed day when it is still ahead", () => {
    const now = new Date("2027-01-01T15:00:00Z");
    expect(trackDayOne("callback", now, new Date("2027-01-04T20:00:00Z"), now)).toBe("2027-01-04");
    expect(trackDayOne("callback", now, new Date("2026-12-20T20:00:00Z"), now)).toBe("2027-01-01");
    expect(trackDayOne("email", now, new Date("2027-01-04T20:00:00Z"), now)).toBe("2027-01-01");
  });
});

describe("what an outcome does to the active track (rules 1 and 3)", () => {
  const at = new Date("2027-01-05T15:00:00Z");
  const onNoAnswer = (due: string) => ({ kind: "no_answer" as const, variant: null, stepIndex: 0, stepDueAt: new Date(due) });

  it("starts a track when there is none; a stop with none does nothing; neutral outcomes do nothing", () => {
    expect(decideOutcome(null, "voicemail", at)).toEqual({ type: "start", kind: "no_answer", variant: null });
    expect(decideOutcome(null, "interested", at)).toEqual({ type: "none" });
    expect(decideOutcome(onNoAnswer("2027-01-05T16:00:00Z"), "requested_more_info", at)).toEqual({ type: "none" });
    expect(decideOutcome(onNoAnswer("2027-01-05T16:00:00Z"), "not_connected", at)).toEqual({ type: "none" });
  });

  it("a missed call on the step's Eastern day (or later) advances; before it, the track keeps", () => {
    expect(decideOutcome(onNoAnswer("2027-01-05T23:00:00Z"), "no_answer", at)).toEqual({ type: "advance" });
    expect(decideOutcome(onNoAnswer("2027-01-04T16:00:00Z"), "no_answer", at)).toEqual({ type: "advance" });
    expect(decideOutcome(onNoAnswer("2027-01-07T16:00:00Z"), "voicemail", at)).toEqual({ type: "keep" });
    // An email step is done by sending the email, not by a call.
    expect(decideOutcome({ kind: "email", variant: null, stepIndex: 0, stepDueAt: new Date("2027-01-04T00:00:00Z") }, "no_answer", at)).toEqual({ type: "keep" });
  });

  it("a yes or a stop ends it; a different outcome replaces it; the same callback starts again", () => {
    for (const s of ["interested", "do_not_call", "closed_for_now"] as const) {
      expect(decideOutcome(onNoAnswer("2027-01-07T16:00:00Z"), s, at)).toEqual({ type: "stop" });
    }
    // Unit 3.7c: Meeting booked and Missed meeting end it by starting their own track (follow-up-meeting.test.ts).
    expect(decideOutcome(onNoAnswer("2027-01-07T16:00:00Z"), "meeting_booked", at)).toEqual({ type: "start", kind: "meeting", variant: null });
    expect(decideOutcome(onNoAnswer("2027-01-07T16:00:00Z"), "email_requested", at)).toEqual({ type: "start", kind: "email", variant: null });
    expect(decideOutcome({ kind: "callback", variant: null, stepIndex: 1, stepDueAt: at }, "callback_requested", at)).toEqual({
      type: "start",
      kind: "callback",
      variant: null,
    });
  });

  it("the same email or callback logged twice on the first step keeps the track; a new agreed time or a later step starts again", () => {
    const email = { kind: "email" as const, variant: null, stepIndex: 0, stepDueAt: new Date("2027-01-05T15:15:00Z") };
    expect(decideOutcome(email, "email_requested", at)).toEqual({ type: "keep" });
    expect(decideOutcome({ ...email, stepIndex: 1 }, "email_requested", at)).toEqual({ type: "start", kind: "email", variant: null });
    const callback = { kind: "callback" as const, variant: null, stepIndex: 0, stepDueAt: new Date("2027-01-06T19:00:00Z") };
    expect(decideOutcome(callback, "callback_requested", at)).toEqual({ type: "keep" });
    expect(decideOutcome(callback, "callback_requested", at, { newAgreedTime: true })).toEqual({ type: "start", kind: "callback", variant: null });
    // A different kind still replaces it.
    expect(decideOutcome(email, "callback_requested", at)).toEqual({ type: "start", kind: "callback", variant: null });
  });

  it("on Nurture, Nurture or Not interested is the check-in's outcome; elsewhere they start Nurture", () => {
    const nurture = { kind: "nurture" as const, variant: null, stepIndex: 0, stepDueAt: new Date("2027-01-05T16:00:00Z") };
    const after = { ...nurture, variant: "after_not_interested" as const };
    expect(decideOutcome(after, "not_interested", at)).toEqual({ type: "advance" });
    expect(decideOutcome(nurture, "nurture", at)).toEqual({ type: "advance" });
    // Not interested on the 30/60-day cadence moves to the 90-day one.
    expect(decideOutcome(nurture, "not_interested", at)).toEqual({ type: "start", kind: "nurture", variant: "after_not_interested" });
    expect(decideOutcome({ ...nurture, stepDueAt: new Date("2027-02-05T16:00:00Z") }, "nurture", at)).toEqual({ type: "keep" });
    expect(decideOutcome(onNoAnswer("2027-01-07T16:00:00Z"), "not_interested", at)).toEqual({
      type: "start",
      kind: "nurture",
      variant: "after_not_interested",
    });
  });
});

describe("a missed call after the No answer track finished (rules 1 and 3)", () => {
  const ended = { kind: "no_answer" as const, status: "finished" as const, endedAt: new Date("2027-01-06T20:00:00Z") };
  it("counts as already logged on a Closed for now lead the day the track finished, not on a later day", () => {
    expect(missedCallAlreadyCounted(ended, "no_answer", "closed_for_now", new Date("2027-01-06T19:00:00Z"))).toBe(true);
    expect(missedCallAlreadyCounted(ended, "voicemail", "closed_for_now", new Date("2027-01-06T23:30:00Z"))).toBe(true);
    // The next Eastern day reopens it (11 PM ET on the 6th is still the 6th; 1 AM ET on the 7th isn't).
    expect(missedCallAlreadyCounted(ended, "no_answer", "closed_for_now", new Date("2027-01-07T06:00:00Z"))).toBe(false);
  });
  it("only on a lead still Closed for now, after a finished No answer track, for a missed call", () => {
    const at = new Date("2027-01-06T21:00:00Z");
    expect(missedCallAlreadyCounted(ended, "no_answer", "interested", at)).toBe(false);
    expect(missedCallAlreadyCounted(ended, "email_requested", "closed_for_now", at)).toBe(false);
    expect(missedCallAlreadyCounted({ ...ended, status: "stopped" }, "no_answer", "closed_for_now", at)).toBe(false);
    expect(missedCallAlreadyCounted({ ...ended, kind: "callback" }, "no_answer", "closed_for_now", at)).toBe(false);
    expect(missedCallAlreadyCounted(null, "no_answer", "closed_for_now", at)).toBe(false);
  });
});

describe("Settings' two times of day (rule 2)", () => {
  it("reads HH:MM Eastern times, at least an hour apart", () => {
    expect(parseFollowUpTimes({ first: "11:00", second: "15:00" })).toEqual({ ok: true, times: { firstSlotMinutes: 660, secondSlotMinutes: 900 } });
    expect(parseFollowUpTimes({ first: "9:30", second: "10:30" })).toEqual({ ok: true, times: { firstSlotMinutes: 570, secondSlotMinutes: 630 } });
    expect(parseFollowUpTimes({ first: "11:00", second: "11:59" })).toMatchObject({ ok: false, field: "second" });
    expect(parseFollowUpTimes({ first: "25:00", second: "15:00" })).toMatchObject({ ok: false, field: "first" });
    expect(parseFollowUpTimes({ first: "11:00" })).toMatchObject({ ok: false, field: "second" });
    expect(parseFollowUpTimes(null)).toMatchObject({ ok: false, field: "first" });
    expect(parseTimeOfDay("7:61")).toBeNull();
    expect(timeInputValue(570)).toBe("09:30");
    expect(formatTimeOfDay(0)).toBe("12:00 AM");
    expect(formatTimeOfDay(900)).toBe("3:00 PM");
  });

  it("the status form says what a note does to the follow-up", () => {
    expect(followUpHint("no_answer")).toMatch(/No answer follow-up/);
    expect(followUpHint("not_interested")).toMatch(/90 days/);
    expect(followUpHint("interested")).toMatch(/stops/);
    expect(followUpHint("requested_more_info")).toBeNull();
  });
});

// --- The engine ---------------------------------------------------------------------

const db = setupTestDb();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

async function makeUser(email: string, values: Partial<Pick<User, "name" | "role" | "status" | "canAssignReps">> = {}) {
  await db()
    .insert(users)
    .values({ email, name: values.name ?? null, role: "rep", status: "approved", ...values });
  return userByEmail(db(), email);
}

async function makeLead(repId: string | null, values: Partial<typeof leads.$inferInsert> = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Follow-up test ${++n}`, assignedRepId: repId })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({ organizationId: org.id, assignedRepId: repId, phone: `646555${String(1000 + n).padStart(4, "0")}`, status: "new", ...values })
    .returning();
  return lead;
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}
async function tracksOf(leadId: string) {
  return db().select().from(leadTracks).where(eq(leadTracks.leadId, leadId)).orderBy(asc(leadTracks.createdAt));
}
async function active(leadId: string) {
  const [track] = await db()
    .select()
    .from(leadTracks)
    .where(and(eq(leadTracks.leadId, leadId), eq(leadTracks.status, "active")));
  return track;
}
async function stepsOf(leadId: string) {
  return db().select().from(tasks).where(eq(tasks.leadId, leadId)).orderBy(asc(tasks.createdAt));
}
async function openSteps(leadId: string) {
  return (await stepsOf(leadId)).filter((t) => t.status === "open" && t.trackId !== null);
}
async function trackRows(leadId: string) {
  return (await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(asc(leadStatusHistory.createdAt))).filter((r) =>
    r.kind.startsWith("track_"),
  );
}
/** Makes the open step due yesterday, so the next missed call is that step's outcome. */
async function stepDayCame(leadId: string) {
  const [step] = await openSteps(leadId);
  await db()
    .update(tasks)
    .set({ dueAt: new Date(Date.now() - 24 * 3600_000) })
    .where(eq(tasks.id, step.id));
  return step;
}
const today = () => easternDate(new Date());

beforeAll(async () => {
  session.db = db();
  admin = await makeUser("waleed@properlypr.com", { name: "Waleed", role: "admin" });
  sehar = await makeUser("sehar@properlypr.com", { name: "Sehar" });
  eman = await makeUser("eman@properlypr.com", { name: "Eman" });
});

beforeEach(() => {
  session.db = db();
  session.user = sehar;
});

describe("No answer track (rules 1, 2, 3 and 6)", () => {
  it("a No answer with a note starts the track: one dated step for the lead's rep, and the CRM's own row", async () => {
    const lead = await makeLead(sehar.id);
    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      await changeLeadStatus(lead.id, "no_answer", "Rang out");
    } finally {
      stop();
    }
    expect((await leadRow(lead.id)).status).toBe("no_answer");
    const track = await active(lead.id);
    expect(track).toMatchObject({ kind: "no_answer", stepIndex: 0, dayOne: today(), startedById: sehar.id });
    const [step] = await openSteps(lead.id);
    expect(step).toMatchObject({
      title: "No answer: Day 3 call, new time of day",
      type: "call_back",
      ownerId: sehar.id,
      createdById: null,
      assignedById: null,
      trackId: track.id,
      trackStep: 0,
    });
    // Day 3, Eastern, at the default time further from the call that just went unanswered.
    expect(easternDate(step.dueAt)).toBe(addDays(today(), 2));
    expect(easternMinuteOfDay(step.dueAt)).toBe(slotMinutes(DEFAULT_FOLLOW_UP_TIMES, "new", track.lastAttemptAt));
    // The rep's own row says No answer; the CRM writes only the track row (rule 6).
    const [row] = await trackRows(lead.id);
    expect(row).toMatchObject({ kind: "track_started", source: "crm", changedById: null, actorLabel: "CRM (automatic)" });
    expect(row.note).toMatch(/^No answer follow-up started\. Day 1 is .+\. First step: No answer: Day 3 call, new time of day \(due .+ PKT\)\.$/);
    // The step's owner hears about it live.
    expect(events.some((e) => e.type === "task.changed")).toBe(true);
  });

  it("unit 3.7e (rule 1a): a status chosen without a note logs the outcome too, so the track starts", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "no_answer");
    expect(await active(lead.id)).toMatchObject({ kind: "no_answer", startedById: sehar.id });
    expect((await openSteps(lead.id)).map((s) => s.title)).toEqual(["No answer: Day 3 call, new time of day"]);
  });

  it("another missed call before the step's day keeps the step; on its day it is the step's outcome; the third ends in Closed for now", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    const [first] = await openSteps(lead.id);
    // A second try on Day 1 changes nothing ("logged again").
    await changeLeadStatus(lead.id, "no_answer", "Tried again after lunch");
    expect((await openSteps(lead.id)).map((s) => s.id)).toEqual([first.id]);

    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "voicemail", "Left a message");
    const steps = await stepsOf(lead.id);
    expect(steps.find((s) => s.id === first.id)).toMatchObject({ status: "done", completedById: sehar.id });
    const [second] = await openSteps(lead.id);
    expect(second).toMatchObject({ title: "No answer: Day 6 call, new time of day", trackStep: 1 });
    expect(easternDate(second.dueAt)).toBe(addDays(today(), 5));
    expect((await trackRows(lead.id)).at(-1)).toMatchObject({ kind: "track_step" });

    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer", "Nothing again");
    expect((await leadRow(lead.id)).status).toBe("closed_for_now");
    expect(await openSteps(lead.id)).toHaveLength(0);
    expect((await tracksOf(lead.id))[0]).toMatchObject({ status: "finished" });
    const end = (await trackRows(lead.id)).at(-1)!;
    expect(end).toMatchObject({ kind: "track_ended", fromStatus: "no_answer", toStatus: "closed_for_now", source: "crm" });
    expect(end.note).toMatch(/Moved to Closed for now\.$/);
  });

  it("the final call logged again the same day (or another try that day) leaves the lead in Closed for now; a later day reopens it", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer", "Day 3, nothing");
    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer", "Day 6, nothing");
    expect((await leadRow(lead.id)).status).toBe("closed_for_now");

    await changeLeadStatus(lead.id, "voicemail", "Same call, left a message");
    expect((await leadRow(lead.id)).status).toBe("closed_for_now");
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["finished"]);
    expect(await openSteps(lead.id)).toHaveLength(0);
    const row = (await trackRows(lead.id)).at(-1)!;
    expect(row).toMatchObject({ kind: "track_step", fromStatus: "voicemail", toStatus: "closed_for_now", source: "crm" });
    expect(row.note).toMatch(/counts as that day's try/);

    // The next day, a call reopens it on a new No answer track.
    const [finished] = await tracksOf(lead.id);
    await db().update(leadTracks).set({ endedAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(leadTracks.id, finished.id));
    await changeLeadStatus(lead.id, "no_answer", "Trying again");
    expect((await leadRow(lead.id)).status).toBe("no_answer");
    expect(await active(lead.id)).toMatchObject({ kind: "no_answer" });
  });

  it("tells the status controls when the follow-up changed (the toast then offers no Undo)", async () => {
    const lead = await makeLead(sehar.id);
    expect((await changeLeadStatusReporting(lead.id, "no_answer", "Rang out")).followUpChanged).toBe(true);
    // The same outcome again the same day changes no step.
    expect((await changeLeadStatusReporting(lead.id, "no_answer", "Again")).followUpChanged).toBe(false);
    expect((await changeLeadStatusReporting(lead.id, "requested_more_info", "Wants a one-pager")).followUpChanged).toBe(false);
    // A plain select that stops the track changed it too.
    expect((await changeLeadStatusReporting(lead.id, "interested")).followUpChanged).toBe(true);
    // Unit 3.7e: a plain select of an outcome starts its track, so it changed the follow-up too…
    const other = await makeLead(sehar.id);
    const plain = await changeLeadStatusReporting(other.id, "voicemail");
    expect(plain).toMatchObject({ followUpChanged: true, lead: { id: other.id, status: "voicemail" } });
    // …while a status with no follow-up doesn't, and nor does Undo putting the status back.
    const neutral = await makeLead(sehar.id);
    expect((await changeLeadStatusReporting(neutral.id, "requested_more_info")).followUpChanged).toBe(false);
    expect((await changeLeadStatusReporting(neutral.id, "new", null, null, null, { undo: true })).followUpChanged).toBe(false);

    // A step for nobody (an unassigned lead whose JustCall agent isn't a CRM user): stopping its track still counts.
    const nobody = await makeLead(sehar.id);
    await changeLeadStatus(nobody.id, "no_answer", "Rang out");
    const [step] = await openSteps(nobody.id);
    await db().update(tasks).set({ ownerId: null }).where(eq(tasks.id, step.id));
    expect((await changeLeadStatusReporting(nobody.id, "interested")).followUpChanged).toBe(true);
    expect((await tracksOf(nobody.id))[0].status).toBe("stopped");
  });

  it("Closed for now hides the lead's tasks from Today and the bell; a new outcome reopens it on its track", async () => {
    const lead = await makeLead(sehar.id);
    await createTask(lead.id, { type: "custom", title: "Look them up", due: "2026-01-01T10:00" });
    const visible = async () => ({
      today: (await getTodayTasks()).tasks.some((t) => t.lead.id === lead.id),
      bell: (await loadNotificationSummary(db(), sehar)).items.some((i) => i.leadId === lead.id),
    });
    expect(await visible()).toEqual({ today: true, bell: true });
    await changeLeadStatus(lead.id, "closed_for_now");
    expect(await visible()).toEqual({ today: false, bell: false });

    session.user = sehar;
    await changeLeadStatus(lead.id, "email_requested", "Picked up, wants the deck");
    expect((await leadRow(lead.id)).status).toBe("email_requested");
    expect(await active(lead.id)).toMatchObject({ kind: "email" });
    expect(await visible()).toEqual({ today: true, bell: true });
  });
});

describe("Callback track (rules 1 and 8)", () => {
  it("saves the agreed time on the lead and calls then; Day 3 and Day 6 after it; then Nurture", async () => {
    const lead = await makeLead(sehar.id);
    await expect(changeLeadStatus(lead.id, "callback_requested", "Call me Tuesday", null, "Tuesday")).rejects.toBeInstanceOf(InvalidInputError);
    expect((await leadRow(lead.id)).status).toBe("new");
    const day = addDays(today(), 4);
    await changeLeadStatus(lead.id, "callback_requested", "Call me back", null, `${day} 14:30`);
    const agreed = easternInstant(day, 14, 30);
    expect((await leadRow(lead.id))).toMatchObject({ status: "callback_requested", agreedTime: agreed });
    expect(await active(lead.id)).toMatchObject({ kind: "callback", dayOne: day });
    const [call] = await openSteps(lead.id);
    expect(call).toMatchObject({ title: "Callback requested: Call at the agreed time", dueAt: agreed });

    // Completing a call step by hand counts as a try that didn't connect.
    await completeTask(call.id);
    const [third] = await openSteps(lead.id);
    expect(third).toMatchObject({ title: "Callback requested: Day 3 call again" });
    expect(third.dueAt.toISOString()).toBe(easternInstant(addDays(day, 2), 11, 0).toISOString());
    await completeTask(third.id);
    const [sixth] = await openSteps(lead.id);
    expect(sixth.dueAt.toISOString()).toBe(easternInstant(addDays(day, 5), 11, 0).toISOString());
    await completeTask(sixth.id);

    expect((await leadRow(lead.id)).status).toBe("nurture");
    const tracks = await tracksOf(lead.id);
    expect(tracks.map((t) => [t.kind, t.status])).toEqual([
      ["callback", "finished"],
      ["nurture", "active"],
    ]);
    const [check] = await openSteps(lead.id);
    expect(check).toMatchObject({ title: "Nurture: Call and email after 30 days", type: "follow_up" });
    expect(easternDate(check.dueAt)).toBe(addDays(today(), 30));
  });

  it.each([
    ["a past agreed time", "2026-01-01 10:00"],
    ["no agreed time (the board's Move to with a note)", null],
  ])("a callback logged with %s is due now, and says so", async (_label, agreed) => {
    const lead = await makeLead(sehar.id);
    const before = Date.now();
    await changeLeadStatus(lead.id, "callback_requested", "Call back", null, agreed);
    const [call] = await openSteps(lead.id);
    expect(call.dueAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(call.dueAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(call.note).toMatch(/No agreed time ahead/);
  });
});

describe("Email requested track (rules 1 and 7's task half)", () => {
  it("email within 15 min, Day 3 call, email again right after a missed call, Day 5 final call, then Nurture", async () => {
    const lead = await makeLead(sehar.id);
    const before = Date.now();
    await changeLeadStatus(lead.id, "email_requested", "Send the pricing");
    const [email] = await openSteps(lead.id);
    expect(email).toMatchObject({ type: "send_info", title: "Email requested: Send the email within 15 min" });
    expect(email.dueAt.getTime() - before).toBeGreaterThanOrEqual(15 * 60_000 - 1000);
    expect(email.dueAt.getTime() - before).toBeLessThanOrEqual(15 * 60_000 + 5000);

    // A missed call doesn't send the email: the step stays.
    await changeLeadStatus(lead.id, "no_answer", "Called to confirm the address");
    expect((await openSteps(lead.id)).map((s) => s.id)).toEqual([email.id]);
    expect(await active(lead.id)).toMatchObject({ kind: "email" });

    await completeTask(email.id);
    const [call] = await openSteps(lead.id);
    expect(call).toMatchObject({ type: "call_back", title: "Email requested: Day 3 call back" });
    expect(easternDate(call.dueAt)).toBe(addDays(today(), 2));

    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "voicemail", "Voicemail on the Day 3 call");
    const [again] = await openSteps(lead.id);
    expect(again).toMatchObject({ type: "send_info", title: "Email requested: Email again, right after the missed call" });
    expect(Math.abs(again.dueAt.getTime() - Date.now())).toBeLessThan(10_000);

    await completeTask(again.id);
    const [final] = await openSteps(lead.id);
    expect(final.title).toBe("Email requested: Day 5 final call");
    expect(easternDate(final.dueAt)).toBe(addDays(today(), 4));
    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer", "No answer on the final call");
    expect((await leadRow(lead.id)).status).toBe("nurture");
    expect(await active(lead.id)).toMatchObject({ kind: "nurture", variant: null });
  });
});

describe("Nurture (rules 1 and 4)", () => {
  it("Not interested moves the lead to Nurture with a first check-in after 90 days", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "not_interested", "Has an agency");
    expect((await leadRow(lead.id)).status).toBe("nurture");
    expect(await active(lead.id)).toMatchObject({ kind: "nurture", variant: "after_not_interested" });
    const [check] = await openSteps(lead.id);
    expect(check.title).toBe("Nurture: First check-in after 90 days");
    expect(easternDate(check.dueAt)).toBe(addDays(today(), 90));
    const [row] = await trackRows(lead.id);
    expect(row).toMatchObject({ kind: "track_started", fromStatus: "not_interested", toStatus: "nurture" });
  });

  it("the CRM's row moving the lead to Nurture is published live after the change's own", async () => {
    const lead = await makeLead(sehar.id);
    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      await changeLeadStatus(lead.id, "not_interested", "Has an agency");
    } finally {
      stop();
    }
    const changes = events.flatMap((e) => (e.type === "lead.changed" && e.lead.id === lead.id ? [e] : []));
    expect(changes.map((e) => e.change?.kind)).toEqual(["status_change", "track_started"]);
    expect(changes[1]).toMatchObject({ lead: { status: "nurture" }, change: { source: "crm", toStatus: "nurture", actorName: "CRM (automatic)" } });
  });

  it("Not interested on the 30/60-day cadence moves the lead to the 90-day one", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "nurture", "Busy until spring");
    await changeLeadStatus(lead.id, "not_interested", "Now they say no");
    expect((await leadRow(lead.id)).status).toBe("nurture");
    expect((await tracksOf(lead.id)).map((t) => [t.variant, t.status])).toEqual([
      [null, "replaced"],
      ["after_not_interested", "active"],
    ]);
    const [check] = await openSteps(lead.id);
    expect(easternDate(check.dueAt)).toBe(addDays(today(), 90));
  });

  it("Nurture (bad timing) checks in after 30 days, then 60; a missed call on a check-in keeps the lead in Nurture", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "nurture", "Busy until spring");
    const [first] = await openSteps(lead.id);
    expect(easternDate(first.dueAt)).toBe(addDays(today(), 30));
    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer", "Check-in call, no answer");
    expect((await leadRow(lead.id)).status).toBe("nurture");
    const [second] = await openSteps(lead.id);
    expect(second.title).toBe("Nurture: Call and email after 60 days");
    expect(easternDate(second.dueAt)).toBe(addDays(today(), 60));
    // Completing a check-in by hand sets the next, every 90 days.
    await completeTask(second.id);
    const [third] = await openSteps(lead.id);
    expect(easternDate(third.dueAt)).toBe(addDays(today(), 150));
  });
});

describe("ending and replacing a track (rule 3)", () => {
  async function onTrack() {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    const [step] = await openSteps(lead.id);
    return { lead, step };
  }

  // Unit 3.7e: Meeting booked and Missed meeting set by a person start their own track (follow-up-status-log.test.ts);
  // set without a logged outcome (Instantly, or here Undo) they only stop it.
  it.each([
    ["interested", false],
    ["closed_for_now", false],
    ["meeting_booked", true],
    ["missed_meeting", true],
  ] as const)(
    "%s, set by any path (even without a note or an outcome), stops it and cancels the open step with a row",
    async (status, withoutOutcome) => {
      const { lead, step } = await onTrack();
      await changeLeadStatus(lead.id, status, null, null, null, withoutOutcome ? { undo: true } : null);
      expect((await tracksOf(lead.id))[0]).toMatchObject({ status: "stopped" });
      expect((await stepsOf(lead.id)).find((s) => s.id === step.id)).toMatchObject({ status: "cancelled", cancelReason: "follow_up_stopped" });
      const end = (await trackRows(lead.id)).at(-1)!;
      expect(end.kind).toBe("track_ended");
      expect(end.note).toMatch(/^No answer follow-up stopped: the lead is now .+\. Cancelled its open step: No answer: Day 3 call/);
    },
  );

  it("do not call stops it", async () => {
    const { lead, step } = await onTrack();
    await markLeadDoNotCall(lead.id, "Asked us to stop");
    expect((await tracksOf(lead.id))[0]).toMatchObject({ status: "stopped" });
    expect((await stepsOf(lead.id)).find((s) => s.id === step.id)?.status).toBe("cancelled");
    expect(await openSteps(lead.id)).toHaveLength(0);
  });

  it("Trash stops it", async () => {
    const { lead } = await onTrack();
    await trashOrganization(lead.organizationId);
    expect((await tracksOf(lead.id))[0]).toMatchObject({ status: "stopped", endReason: "the lead was moved to Trash" });
    expect(await openSteps(lead.id)).toHaveLength(0);
  });

  it("the same email or callback logged twice keeps its first step; a callback with a new agreed time starts again", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "email_requested", "Send the deck");
    const [email] = await openSteps(lead.id);
    await changeLeadStatus(lead.id, "email_requested", "Logged again by mistake");
    expect((await openSteps(lead.id)).map((s) => s.id)).toEqual([email.id]);
    expect(await tracksOf(lead.id)).toHaveLength(1);

    const other = await makeLead(sehar.id);
    const day = addDays(today(), 3);
    await changeLeadStatus(other.id, "callback_requested", "Call Thursday", null, `${day} 10:00`);
    const [call] = await openSteps(other.id);
    await changeLeadStatus(other.id, "callback_requested", "Same time, logged again", null, `${day} 10:00`);
    expect((await openSteps(other.id)).map((s) => s.id)).toEqual([call.id]);
    await changeLeadStatus(other.id, "callback_requested", "Moved to Friday", null, `${addDays(day, 1)} 10:00`);
    const [moved] = await openSteps(other.id);
    expect(moved.id).not.toBe(call.id);
    expect(moved.dueAt.toISOString()).toBe(easternInstant(addDays(day, 1), 10, 0).toISOString());
    expect((await tracksOf(other.id)).map((t) => t.status)).toEqual(["replaced", "active"]);
  });

  it("a different outcome replaces the track with its own; a neutral one leaves it alone", async () => {
    const { lead, step } = await onTrack();
    await changeLeadStatus(lead.id, "requested_more_info", "Wants a one-pager");
    expect(await active(lead.id)).toMatchObject({ kind: "no_answer" });
    await changeLeadStatus(lead.id, "email_requested", "Email the one-pager");
    expect((await stepsOf(lead.id)).find((s) => s.id === step.id)).toMatchObject({ status: "cancelled", cancelReason: "follow_up_replaced" });
    expect((await tracksOf(lead.id)).map((t) => [t.kind, t.status])).toEqual([
      ["no_answer", "replaced"],
      ["email", "active"],
    ]);
    expect(await openSteps(lead.id)).toHaveLength(1);
  });

  it("deleting the open step stops the track; a done step can't be reopened; editing a step keeps its title", async () => {
    const { lead, step } = await onTrack();
    const edited = await updateTask(step.id, { type: "call_back", due: "2027-02-01T21:00" });
    expect(edited.title).toBe("No answer: Day 3 call, new time of day");
    expect(edited.followUp).toBe(true);

    await completeTask(step.id);
    await expect(reopenTask(step.id)).rejects.toBeInstanceOf(ConflictError);
    const [next] = await openSteps(lead.id);
    await deleteTask(next.id);
    expect((await tracksOf(lead.id))[0]).toMatchObject({ status: "stopped" });
    expect((await trackRows(lead.id)).at(-1)?.note).toMatch(/its open step was deleted by Sehar/);
  });
});

describe("whose step it is (rule 1) and the bell", () => {
  it("the open step follows the lead to its new rep", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    session.user = admin;
    await assignRep([lead.id], eman.id);
    const [step] = await openSteps(lead.id);
    expect(step).toMatchObject({ ownerId: eman.id, assignedById: admin.id });
  });

  it("on an unassigned lead the step goes to whoever logged the outcome", async () => {
    const lead = await makeLead(null);
    await changeLeadStatus(lead.id, "voicemail", "Left a message");
    const [step] = await openSteps(lead.id);
    expect(step.ownerId).toBe(sehar.id);
  });

  it("a due step is in the bell as a due task, not as one somebody gave the rep", async () => {
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    const step = await stepDayCame(lead.id);
    const summary = await loadNotificationSummary(db(), sehar);
    const item = summary.items.find((i) => i.id === step.id);
    expect(item).toMatchObject({ isNew: false, title: "No answer: Day 3 call, new time of day" });
  });
});

describe("Settings: the default times of day (rule 2)", () => {
  it("admins save them; new steps use them; reps can't; bad times are refused", async () => {
    session.user = sehar;
    await expect(saveFollowUpTimes({ first: "09:00", second: "16:00" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getFollowUpTimes()).rejects.toBeInstanceOf(ForbiddenError);

    session.user = admin;
    expect(await getFollowUpTimes()).toEqual(DEFAULT_FOLLOW_UP_TIMES);
    await expect(saveFollowUpTimes({ first: "09:00", second: "09:30" })).rejects.toBeInstanceOf(InvalidInputError);
    expect(await saveFollowUpTimes({ first: "09:00", second: "16:00" })).toEqual({ firstSlotMinutes: 540, secondSlotMinutes: 960 });
    expect(await loadFollowUpTimes(db())).toEqual({ firstSlotMinutes: 540, secondSlotMinutes: 960 });
    const [row] = await db().select().from(followUpSettings);
    expect(row).toMatchObject({ id: "default", updatedById: admin.id });

    session.user = sehar;
    const lead = await makeLead(sehar.id);
    await changeLeadStatus(lead.id, "email_requested", "Send it");
    const [email] = await openSteps(lead.id);
    await completeTask(email.id);
    const [call] = await openSteps(lead.id);
    expect(easternMinuteOfDay(call.dueAt)).toBe(540);

    // Back to the defaults for the rest of the file.
    session.user = admin;
    await saveFollowUpTimes({ first: "11:00", second: "15:00" });
  });
});
