import { readFileSync } from "node:fs";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, emailTemplates, leadStatusHistory, leadTracks, leads, organizations, tasks, type CallTranscriptLine } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { isFollowUpDraftKey } from "@/lib/ai-draft";
import {
  DEFAULT_FOLLOW_UP_TEMPLATES,
  fillTemplate,
  FOLLOW_UP_TEMPLATE_INFO,
  FOLLOW_UP_TEMPLATE_KEYS,
  parseTemplateInput,
  templateValues,
  unfilledMessage,
  type FollowUpTemplateKey,
} from "@/lib/email-templates";
import {
  decideOutcome,
  DEFAULT_FOLLOW_UP_TIMES,
  followUpHint,
  MEETING_MORNING_LEAD_MINUTES,
  outcomeClass,
  REPEATABLE_OUTCOMES,
  stepDueAt,
  stepNote,
  stepWhenText,
  TRACK_STOP_STATUSES,
  trackEndStatus,
  trackEndText,
  trackForOutcome,
  trackLength,
  trackStep,
  type DueContext,
} from "@/lib/follow-up";
import { easternInputValue } from "@/lib/lead-work";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { AI_DRAFT_TEMPLATE_KEY, runAiDrafts, type AiDraftClient } from "@/server/ai-draft";
import { loadAiDraftForStep, runFollowUpDrafts } from "@/server/ai-draft-follow-up";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { listFollowUpTemplates, saveFollowUpTemplate, saveMyPhone } from "@/server/email-templates";
import { DoNotCallError, ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { loadLeadFollowUp } from "@/server/follow-up-view";
import { setGoogleClientForTests } from "@/server/google-api";
import { changeLeadStatus, markLeadDoNotCall } from "@/server/leads";
import { completeTask } from "@/server/tasks";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Unit 3.7c, track 2 of the follow-up system (docs/done/follow-up.md rule 10,
 * on the 3.7a/3.7b engine; rules 7, 9a, 11 and all-features 2 and 5 still
 * hold):
 *
 * - Meeting booked → "Within 15 min: Invite and email" → "Day before: Email
 *   to confirm" → "Morning of: Call, then email the link" → the meeting. The
 *   steps go by the meeting time (the lead's agreed time); a step whose time
 *   has passed (a meeting less than a day away) is due at once, not skipped;
 *   the track ends with its last step and moves the lead nowhere.
 * - Missed meeting → "After 5 min: Call" → "After 15 min: Email new times" →
 *   "Next day: Call" → "Day 3: Email" → "Day 7: Final call" → Nurture; a lead
 *   that answers during it returns to an active track.
 * - The five new emails have admin-editable templates and are never drafted
 *   by AI (rule 9a names exactly five other emails); nothing is sent unless
 *   the rep sends it.
 *
 * The real server functions against a seeded in-memory database and an
 * in-memory Google (nothing reaches Google or Anthropic).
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

const MEETING_KEYS = [
  "follow_up.meeting.invite",
  "follow_up.meeting.confirm",
  "follow_up.meeting.link",
  "follow_up.missed_meeting.new_times",
  "follow_up.missed_meeting.day3",
] as const satisfies readonly FollowUpTemplateKey[];

// --- Pure rules ---------------------------------------------------------------------

describe("which outcome starts track 2 (rule 10)", () => {
  it("Meeting booked and Missed meeting start their own tracks; set without an outcome they still stop the running one", () => {
    expect(outcomeClass("meeting_booked")).toBe("meeting");
    expect(outcomeClass("missed_meeting")).toBe("missed_meeting");
    expect(trackForOutcome("meeting_booked")).toEqual({ kind: "meeting", variant: null });
    expect(trackForOutcome("missed_meeting")).toEqual({ kind: "missed_meeting", variant: null });
    expect(TRACK_STOP_STATUSES.has("meeting_booked")).toBe(true);
    expect(TRACK_STOP_STATUSES.has("missed_meeting")).toBe(true);
    // Either can be logged again (a new meeting time; the CRM and JustCall).
    expect(REPEATABLE_OUTCOMES.has("meeting_booked")).toBe(true);
    expect(REPEATABLE_OUTCOMES.has("missed_meeting")).toBe(true);
    expect(followUpHint("meeting_booked")).toMatch(/starts the Meeting booked follow-up/);
    expect(followUpHint("missed_meeting")).toMatch(/starts the Missed meeting follow-up.*then Nurture/);
  });

  it("Meeting booked: invite and email within 15 min, confirm the day before, call then email the link the morning of; no status move", () => {
    expect(trackLength("meeting")).toBe(3);
    expect(trackStep("meeting", null, 0)).toMatchObject({
      title: "Meeting booked: Invite and email within 15 min",
      action: "email",
      taskType: "send_info",
      timing: { at: "soon", minutes: 15 },
      templateKey: "follow_up.meeting.invite",
    });
    // The calendar invite is the rep's to make ("Sales can manually create meeting and send invite").
    expect(trackStep("meeting", null, 0)?.note).toMatch(/send them the invite yourself \(the CRM doesn't send invites\)/);
    expect(trackStep("meeting", null, 1)).toMatchObject({
      title: "Meeting booked: Email to confirm, the day before",
      action: "email",
      timing: { at: "meeting", when: "before" },
      templateKey: "follow_up.meeting.confirm",
    });
    expect(trackStep("meeting", null, 2)).toMatchObject({
      title: "Meeting booked: Call, then email the link, the morning of",
      action: "call_email",
      timing: { at: "meeting", when: "morning" },
      templateKey: "follow_up.meeting.link",
    });
    expect(trackStep("meeting", null, 3)).toBeNull();
    expect(trackEndStatus("meeting")).toBeNull();
    expect(trackEndText("meeting")).toMatch(/held by Hunza.*doesn't move the lead/);
  });

  it("Missed meeting: call after 5 min, email new times after 15, next-day call, Day 3 email, Day 7 final call, then Nurture", () => {
    expect(trackLength("missed_meeting")).toBe(5);
    const steps = [0, 1, 2, 3, 4].map((i) => trackStep("missed_meeting", null, i));
    expect(steps.map((s) => [s?.title, s?.action, s?.timing, s?.templateKey])).toEqual([
      ["Missed meeting: Call after 5 min", "call", { at: "after_start", minutes: 5 }, null],
      ["Missed meeting: Email new times after 15 min", "email", { at: "after_start", minutes: 15 }, "follow_up.missed_meeting.new_times"],
      ["Missed meeting: Call the next day", "call", { at: "day", day: 2, slot: "default" }, null],
      ["Missed meeting: Day 3 email", "email", { at: "day", day: 3, slot: "default" }, "follow_up.missed_meeting.day3"],
      ["Missed meeting: Day 7 final call", "call", { at: "day", day: 7, slot: "default" }, null],
    ]);
    expect(trackStep("missed_meeting", null, 5)).toBeNull();
    expect(trackEndStatus("missed_meeting")).toBe("nurture");
    expect(trackEndText("missed_meeting")).toMatch(/final call.*Nurture/);
  });
});

describe("track 2's due times (rules 2 and 10)", () => {
  const times = DEFAULT_FOLLOW_UP_TIMES; // 11:00 AM and 3:00 PM Eastern
  const at = (date: string, h: number, m = 0) => easternInstant(date, h, m);
  const ctx = (extra: Partial<DueContext>): DueContext => ({
    dayOne: "2027-01-01",
    times,
    lastAttemptAt: null,
    agreedTime: null,
    now: at("2027-01-01", 15),
    ...extra,
  });
  const due = (index: number, c: DueContext) => stepDueAt(trackStep("meeting", null, index)!, c).toISOString();

  it("a meeting far ahead: 15 minutes after logging, 11 AM the day before, 11 AM the morning of", () => {
    const c = ctx({ agreedTime: at("2027-01-10", 14, 30) });
    expect(due(0, c)).toBe(at("2027-01-01", 15, 15).toISOString());
    expect(due(1, c)).toBe(at("2027-01-09", 11).toISOString());
    expect(due(2, c)).toBe(at("2027-01-10", 11).toISOString());
    // Admins' own first time of day is the one used.
    const own = ctx({ agreedTime: at("2027-01-10", 14, 30), times: { firstSlotMinutes: 9 * 60 + 30, secondSlotMinutes: 16 * 60 } });
    expect(due(1, own)).toBe(at("2027-01-09", 9, 30).toISOString());
    expect(due(2, own)).toBe(at("2027-01-10", 9, 30).toISOString());
  });

  it("an early meeting: the morning call is an hour before it, not after it", () => {
    expect(MEETING_MORNING_LEAD_MINUTES).toBe(60);
    expect(due(2, ctx({ agreedTime: at("2027-01-10", 10, 30) }))).toBe(at("2027-01-10", 9, 30).toISOString());
    expect(due(2, ctx({ agreedTime: at("2027-01-10", 12) }))).toBe(at("2027-01-10", 11).toISOString());
  });

  it("a meeting less than a day ahead: steps whose time has passed are due at once, never skipped", () => {
    // Logged at 3 PM for 10 AM tomorrow: the day before (today, 11 AM) has passed; the morning call is 9 AM.
    const tomorrow = ctx({ agreedTime: at("2027-01-02", 10) });
    expect(due(1, tomorrow)).toBe(tomorrow.now.toISOString());
    expect(due(2, tomorrow)).toBe(at("2027-01-02", 9).toISOString());
    // Logged at 3 PM for 5 PM today: both are due at once.
    const today = ctx({ agreedTime: at("2027-01-01", 17) });
    expect(due(1, today)).toBe(today.now.toISOString());
    expect(due(2, today)).toBe(today.now.toISOString());
  });

  it("no meeting time ahead: the meeting's steps are due now and say how to fix it; the first step only says so", () => {
    for (const agreedTime of [null, at("2026-12-31", 10)]) {
      const c = ctx({ agreedTime });
      expect(due(1, c)).toBe(c.now.toISOString());
      expect(due(2, c)).toBe(c.now.toISOString());
      expect(stepNote(trackStep("meeting", null, 1)!, c)).toMatch(/No meeting time ahead is saved on the lead, so this step is due now: set the lead's Agreed time \(ET\)/);
      expect(stepNote(trackStep("meeting", null, 0)!, c)).toMatch(/No meeting time ahead is saved on the lead: set the lead's Agreed time/);
    }
    expect(stepNote(trackStep("meeting", null, 1)!, ctx({ agreedTime: at("2027-01-10", 14) }))).not.toMatch(/No meeting time/);
  });

  it("Missed meeting: 5 and 15 minutes after it was logged, then Day 2, 3 and 7 at 11 AM, Sundays counted", () => {
    // Fri Jan 1 is Day 1: Day 2 is Sat, Day 3 is Sun (not skipped), Day 7 is Thu.
    const startedAt = at("2027-01-01", 15);
    const d = (index: number, now: Date) => stepDueAt(trackStep("missed_meeting", null, index)!, ctx({ startedAt, now })).toISOString();
    expect(d(0, startedAt)).toBe(at("2027-01-01", 15, 5).toISOString());
    expect(d(1, at("2027-01-01", 15, 6))).toBe(at("2027-01-01", 15, 15).toISOString());
    // The call before it logged late: the email is due at once.
    expect(d(1, at("2027-01-01", 16))).toBe(at("2027-01-01", 16).toISOString());
    expect(d(2, startedAt)).toBe(at("2027-01-02", 11).toISOString());
    expect(d(3, startedAt)).toBe(at("2027-01-03", 11).toISOString());
    expect(d(4, startedAt)).toBe(at("2027-01-07", 11).toISOString());
  });

  it("the panel says when each step to come is due", () => {
    const meetingAt = at("2027-01-10", 14, 30);
    expect(stepWhenText(trackStep("meeting", null, 1)!, "2027-01-01", { meetingAt })).toBe("The day before the meeting, Jan 9");
    expect(stepWhenText(trackStep("meeting", null, 2)!, "2027-01-01", { meetingAt })).toBe("The morning of the meeting, Jan 10");
    expect(stepWhenText(trackStep("meeting", null, 2)!, "2027-01-01")).toBe("The morning of the meeting (no meeting time saved yet)");
    expect(stepWhenText(trackStep("missed_meeting", null, 1)!, "2027-01-01")).toBe("15 minutes after it was logged");
    expect(stepWhenText(trackStep("missed_meeting", null, 4)!, "2027-01-01")).toBe("Day 7, Jan 7");
  });
});

describe("what an outcome does with track 2 (rules 3 and 10)", () => {
  const at = new Date("2027-01-05T15:00:00Z");
  const state = (kind: "meeting" | "missed_meeting" | "no_answer", stepIndex: number, due = "2027-01-05T15:05:00Z") => ({
    kind,
    variant: null,
    stepIndex,
    stepDueAt: new Date(due),
  });

  it("Meeting booked replaces any track (a yes); on its own track it keeps unless the meeting moved", () => {
    expect(decideOutcome(null, "meeting_booked", at)).toEqual({ type: "start", kind: "meeting", variant: null });
    expect(decideOutcome(state("no_answer", 1), "meeting_booked", at)).toEqual({ type: "start", kind: "meeting", variant: null });
    expect(decideOutcome(state("missed_meeting", 3), "meeting_booked", at)).toEqual({ type: "start", kind: "meeting", variant: null });
    expect(decideOutcome(state("meeting", 1), "meeting_booked", at)).toEqual({ type: "keep" });
    expect(decideOutcome(state("meeting", 2), "meeting_booked", at, { newAgreedTime: true })).toEqual({ type: "start", kind: "meeting", variant: null });
  });

  it("an unanswered call doesn't move the Meeting booked track on; Missed meeting replaces it", () => {
    for (const i of [0, 1, 2]) {
      expect(decideOutcome(state("meeting", i, "2027-01-04T16:00:00Z"), "no_answer", at)).toEqual({ type: "keep" });
    }
    expect(decideOutcome(state("meeting", 2), "missed_meeting", at)).toEqual({ type: "start", kind: "missed_meeting", variant: null });
  });

  it("on the Missed meeting track: missed calls move it on, its emails wait to be sent, Missed meeting twice on step 1 keeps it", () => {
    expect(decideOutcome(state("missed_meeting", 0), "no_answer", at)).toEqual({ type: "advance" });
    expect(decideOutcome(state("missed_meeting", 1), "voicemail", at)).toEqual({ type: "keep" });
    expect(decideOutcome(state("missed_meeting", 2, "2027-01-06T16:00:00Z"), "no_answer", at)).toEqual({ type: "keep" });
    expect(decideOutcome(state("missed_meeting", 2, "2027-01-05T16:00:00Z"), "no_answer", at)).toEqual({ type: "advance" });
    expect(decideOutcome(state("missed_meeting", 4, "2027-01-05T16:00:00Z"), "no_answer", at)).toEqual({ type: "advance" });
    expect(decideOutcome(state("missed_meeting", 0), "missed_meeting", at)).toEqual({ type: "keep" });
    expect(decideOutcome(state("missed_meeting", 2), "missed_meeting", at)).toEqual({ type: "start", kind: "missed_meeting", variant: null });
  });

  it("a lead that answers during Missed meeting returns to an active track; Interested stops it", () => {
    const missed = state("missed_meeting", 2);
    expect(decideOutcome(missed, "callback_requested", at)).toEqual({ type: "start", kind: "callback", variant: null });
    expect(decideOutcome(missed, "email_requested", at)).toEqual({ type: "start", kind: "email", variant: null });
    expect(decideOutcome(missed, "meeting_booked", at)).toEqual({ type: "start", kind: "meeting", variant: null });
    expect(decideOutcome(missed, "not_interested", at)).toEqual({ type: "start", kind: "nurture", variant: "after_not_interested" });
    expect(decideOutcome(missed, "nurture", at)).toEqual({ type: "start", kind: "nurture", variant: null });
    expect(decideOutcome(missed, "interested", at)).toEqual({ type: "stop" });
    expect(decideOutcome(missed, "do_not_call", at)).toEqual({ type: "stop" });
  });
});

describe("track 2's templates (rules 7 and 10)", () => {
  it("five new keys, named on Settings, with defaults that use only known placeholders", () => {
    for (const key of MEETING_KEYS) {
      expect(FOLLOW_UP_TEMPLATE_KEYS).toContain(key);
      expect(FOLLOW_UP_TEMPLATE_INFO[key].name).toEqual(expect.any(String));
      expect(parseTemplateInput(DEFAULT_FOLLOW_UP_TEMPLATES[key])).toEqual({ ok: true, template: DEFAULT_FOLLOW_UP_TEMPLATES[key] });
      expect(DEFAULT_FOLLOW_UP_TEMPLATES[key].body).toContain("{first_name}");
      // Unit 5.2 (rule 9b): signed ProperlyPR with the company phone, never the rep.
      expect(DEFAULT_FOLLOW_UP_TEMPLATES[key].body).toContain("\nProperlyPR\n{company_phone}");
      expect(DEFAULT_FOLLOW_UP_TEMPLATES[key].body).not.toMatch(/rep_name|rep_phone/);
    }
    // The meeting's own emails name the meeting time; the link email leaves a place for the link.
    for (const key of ["follow_up.meeting.invite", "follow_up.meeting.confirm", "follow_up.meeting.link"] as const) {
      expect(`${DEFAULT_FOLLOW_UP_TEMPLATES[key].subject} ${DEFAULT_FOLLOW_UP_TEMPLATES[key].body}`).toContain("{agreed_time}");
    }
    expect(DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.meeting.link"].body).toContain("{meeting_link}");
  });

  it("fill from the lead (meeting time in the lead's zone, Eastern when unknown); the meeting link is never filled, so Send waits", () => {
    const values = templateValues({
      personName: "Maria López",
      organizationName: "Acme Press",
      companyPhone: "4155550100",
      agreedTime: new Date("2027-01-05T19:30:00Z"),
      zone: { zone: "America/Chicago", label: "CT" },
    });
    expect(values.meeting_link).toBeNull();
    const invite = fillTemplate(DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.meeting.invite"], values);
    expect(invite.subject).toBe("Our meeting: Tuesday, January 5 at 1:30 PM CT");
    expect(invite.body).toContain("Hi Maria,");
    expect(invite.body).toContain("we'll meet on Tuesday, January 5 at 1:30 PM CT");
    expect(invite.body).toContain("Acme Press");
    expect(invite.body).toContain("(415) 555-0100");
    expect(invite.missing).toEqual([]);
    const eastern = fillTemplate(DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.meeting.confirm"], { ...values, agreed_time: null });
    expect(eastern.missing).toEqual(["agreed_time"]);
    const link = fillTemplate(DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.meeting.link"], values);
    expect(link.missing).toEqual(["meeting_link"]);
    expect(link.body).toContain("{meeting_link}");
    expect(unfilledMessage(link.missing)).toBe("Replace {meeting_link} before sending: the CRM had nothing to fill it with.");
  });

  it("are not AI-drafted: rule 9a's five emails are the only drafted keys", () => {
    for (const key of MEETING_KEYS) {
      expect(isFollowUpDraftKey(key)).toBe(false);
      expect(key).not.toBe(AI_DRAFT_TEMPLATE_KEY);
    }
  });
});

// --- The engine ---------------------------------------------------------------------

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let google: FakeGoogle;
let n = 0;
let callIds = 937_000;

async function makeLead(values: { repId?: string | null } = {}) {
  n++;
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Meeting Org ${n}`, assignedRepId: values.repId === undefined ? sehar.id : values.repId })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria López",
      workingEmail: `maria.meeting${n}@example.org`,
      emailAllowed: "yes",
      phone: `332555${String(1000 + n).padStart(4, "0")}`,
      status: "new",
      assignedRepId: values.repId === undefined ? sehar.id : values.repId,
    })
    .returning();
  return { org, lead };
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
async function openStep(leadId: string) {
  const open = (await stepsOf(leadId)).filter((t) => t.status === "open" && t.trackId !== null);
  expect(open.length).toBeLessThanOrEqual(1);
  return open[0];
}
async function trackRows(leadId: string) {
  return (await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(asc(leadStatusHistory.createdAt))).filter((r) =>
    r.kind.startsWith("track_"),
  );
}
/** Makes the open step due yesterday, so the next missed call is that step's outcome. */
async function stepDayCame(leadId: string) {
  const step = await openStep(leadId);
  await db()
    .update(tasks)
    .set({ dueAt: new Date(Date.now() - 24 * 3600_000) })
    .where(eq(tasks.id, step.id));
}
const today = () => easternDate(new Date());
/** An Eastern "YYYY-MM-DDTHH:mm" as the status form sends it, and the instant it is. */
function easternTime(date: string, h: number, m = 0) {
  return { input: `${date}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`, at: easternInstant(date, h, m) };
}
const near = (a: Date, b: number, slackMs = 30_000) => Math.abs(a.getTime() - b) < slackMs;

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  const hunza = await sharedSenderUser(db(), "admin");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(() => {
  session.db = db();
  session.user = sehar;
});

describe("the Meeting booked track (rule 10)", () => {
  it("Meeting booked with a note and the meeting time: the time is saved, the invite step is due in 15 minutes, then the day before, the morning of, and the track ends with no status move", async () => {
    const { lead } = await makeLead();
    const meeting = easternTime(addDays(today(), 4), 14, 30);
    const before = Date.now();
    await changeLeadStatus(lead.id, "meeting_booked", "Booked for Thursday afternoon", undefined, meeting.input);
    expect(await leadRow(lead.id)).toMatchObject({ status: "meeting_booked", agreedTime: meeting.at });
    const track = await active(lead.id);
    expect(track).toMatchObject({ kind: "meeting", stepIndex: 0, startedById: sehar.id, dayOne: today() });

    const invite = await openStep(lead.id);
    expect(invite).toMatchObject({ title: "Meeting booked: Invite and email within 15 min", type: "send_info", ownerId: sehar.id, trackStep: 0 });
    expect(invite.dueAt.getTime()).toBeGreaterThanOrEqual(before + 15 * 60_000 - 1000);
    expect(invite.dueAt.getTime()).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 1000);
    expect(invite.note).not.toMatch(/No meeting time/);
    const [started] = await trackRows(lead.id);
    expect(started).toMatchObject({ kind: "track_started", source: "crm", changedById: null });
    expect(started.note).toMatch(/^Meeting booked follow-up started\. The meeting is .+ ET\. First step: Meeting booked: Invite and email within 15 min/);

    await completeTask(invite.id);
    const confirm = await openStep(lead.id);
    expect(confirm).toMatchObject({ title: "Meeting booked: Email to confirm, the day before", type: "send_info", trackStep: 1 });
    expect(confirm.dueAt.toISOString()).toBe(easternInstant(addDays(today(), 3), 11).toISOString());

    await completeTask(confirm.id);
    const morning = await openStep(lead.id);
    expect(morning).toMatchObject({ title: "Meeting booked: Call, then email the link, the morning of", type: "follow_up", trackStep: 2 });
    expect(morning.dueAt.toISOString()).toBe(easternInstant(addDays(today(), 4), 11).toISOString());

    await completeTask(morning.id);
    expect(await openStep(lead.id)).toBeUndefined();
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["finished"]);
    // The meeting's outcome is the rep's to log: the CRM moves the lead nowhere.
    expect((await leadRow(lead.id)).status).toBe("meeting_booked");
    const end = (await trackRows(lead.id)).at(-1)!;
    expect(end).toMatchObject({ kind: "track_ended", fromStatus: "meeting_booked", toStatus: "meeting_booked" });
    expect(end.note).toMatch(/^Meeting booked follow-up finished: .+ done \(completed by Sehar\)\.$/);
  });

  it("a meeting less than a day ahead: the day-before step is due at once, the morning call before the meeting", async () => {
    const { lead } = await makeLead();
    const soon = new Date(Date.now() + 3 * 3600_000);
    await changeLeadStatus(lead.id, "meeting_booked", "Can talk this afternoon", undefined, easternInputValue(soon));
    const meetingAt = (await leadRow(lead.id)).agreedTime!;
    await completeTask((await openStep(lead.id)).id);
    const confirm = await openStep(lead.id);
    expect(confirm.trackStep).toBe(1);
    expect(near(confirm.dueAt, Date.now())).toBe(true);
    await completeTask(confirm.id);
    const morning = await openStep(lead.id);
    expect(morning.trackStep).toBe(2);
    expect(morning.dueAt.getTime()).toBeLessThanOrEqual(meetingAt.getTime() - 60 * 60_000);
    expect(morning.dueAt.getTime()).toBeGreaterThanOrEqual(Date.now() - 30_000);
  });

  it("Meeting booked with no time (a JustCall disposition, the board's Move to): the steps say to set it; setting it is followed by the next step", async () => {
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "meeting_booked", "Booked, time to follow");
    const invite = await openStep(lead.id);
    expect(invite.note).toMatch(/No meeting time ahead is saved on the lead: set the lead's Agreed time \(ET\)/);
    const view = await loadLeadFollowUp(db(), sehar, lead.id);
    expect(view.state === "active" && view.track.meetingAt).toBeNull();
    expect(view.state === "active" && view.steps[1].when).toBe("The day before the meeting (no meeting time saved yet)");

    // The rep sets the agreed time afterwards; the next step goes by it.
    const meeting = easternTime(addDays(today(), 6), 10, 0);
    await db().update(leads).set({ agreedTime: meeting.at }).where(eq(leads.id, lead.id));
    await completeTask(invite.id);
    const confirm = await openStep(lead.id);
    expect(confirm.dueAt.toISOString()).toBe(easternInstant(addDays(today(), 5), 11).toISOString());
    expect(confirm.note).not.toMatch(/No meeting time/);
  });

  it("the record's panel: the meeting time, the three steps with their days, and how it ends", async () => {
    const { lead } = await makeLead();
    const meetingDay = addDays(today(), 5);
    const meeting = easternTime(meetingDay, 15, 0);
    await changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, meeting.input);
    const view = await loadLeadFollowUp(db(), sehar, lead.id);
    if (view.state !== "active") throw new Error(`expected an active track, got ${view.state}`);
    expect(view.track).toMatchObject({ kind: "meeting", label: "Meeting booked", meetingAt: meeting.at.toISOString() });
    expect(view.steps.map((s) => [s.state, s.name, s.templateKey])).toEqual([
      ["open", "Invite and email within 15 min", "follow_up.meeting.invite"],
      ["upcoming", "Email to confirm, the day before", "follow_up.meeting.confirm"],
      ["upcoming", "Call, then email the link, the morning of", "follow_up.meeting.link"],
    ]);
    expect(view.steps[1].when).toMatch(/^The day before the meeting, /);
    expect(view.steps[2].when).toMatch(/^The morning of the meeting, /);
    expect(view.endStatus).toBeNull();
    // Not drafted by AI: no AI line on the open email step.
    expect(view.steps[0].aiDraft).toBeUndefined();
    // Only its owner or an admin may act on the step; another rep can't open the lead's compose at all.
    expect(view.steps[0].canManage).toBe(true);
    const asEman = await loadLeadFollowUp(db(), eman, lead.id);
    expect(asEman.state === "active" && asEman.steps[0].canManage).toBe(false);
    session.user = eman;
    await expect(getEmailComposeInfo(lead.id, null, view.steps[0].taskId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("replaces the running track (a yes): its open step is cancelled with a row; set without an outcome it only stops it", async () => {
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    const old = await openStep(lead.id);
    await changeLeadStatus(lead.id, "meeting_booked", "Picked up on the second try, booked", undefined, easternTime(addDays(today(), 3), 13).input);
    const [first, second] = await tracksOf(lead.id);
    expect(first).toMatchObject({ kind: "no_answer", status: "replaced", endReason: "Replaced by the Meeting booked follow-up" });
    expect(second).toMatchObject({ kind: "meeting", status: "active" });
    expect((await stepsOf(lead.id)).find((t) => t.id === old.id)).toMatchObject({ status: "cancelled", cancelReason: "follow_up_replaced" });
    expect((await trackRows(lead.id)).some((r) => r.note?.startsWith("No answer follow-up replaced by the Meeting booked follow-up."))).toBe(true);

    // Unit 3.7e (rule 1a): the board's Move to with no note is the person's log, so it replaces the track too.
    const { lead: board } = await makeLead();
    await changeLeadStatus(board.id, "no_answer", "Rang out");
    await changeLeadStatus(board.id, "meeting_booked");
    expect((await tracksOf(board.id)).map((t) => [t.kind, t.status])).toEqual([
      ["no_answer", "replaced"],
      ["meeting", "active"],
    ]);

    // Set without a logged outcome (Undo here; Instantly in follow-up-status-log.test.ts) it only stops it.
    const { lead: quiet } = await makeLead();
    await changeLeadStatus(quiet.id, "no_answer", "Rang out");
    await changeLeadStatus(quiet.id, "meeting_booked", null, null, null, { undo: true });
    expect((await tracksOf(quiet.id)).map((t) => [t.kind, t.status])).toEqual([["no_answer", "stopped"]]);
    expect(await openStep(quiet.id)).toBeUndefined();
  });

  it("logged again: the same meeting keeps the track; a new time reschedules it; a missed call keeps it", async () => {
    const { lead } = await makeLead();
    const meeting = easternTime(addDays(today(), 3), 13);
    await changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, meeting.input);
    const invite = await openStep(lead.id);
    await changeLeadStatus(lead.id, "meeting_booked", "Same meeting, logged from JustCall too", undefined, meeting.input);
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["active"]);
    expect((await openStep(lead.id)).id).toBe(invite.id);

    await changeLeadStatus(lead.id, "no_answer", "Tried to confirm, no answer");
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["active"]);
    expect((await openStep(lead.id)).id).toBe(invite.id);

    const moved = easternTime(addDays(today(), 8), 10);
    await changeLeadStatus(lead.id, "meeting_booked", "They moved it to next week", undefined, moved.input);
    expect((await tracksOf(lead.id)).map((t) => [t.kind, t.status])).toEqual([
      ["meeting", "replaced"],
      ["meeting", "active"],
    ]);
    expect((await leadRow(lead.id)).agreedTime).toEqual(moved.at);
    expect((await openStep(lead.id)).title).toBe("Meeting booked: Invite and email within 15 min");
  });

  it("an invalid meeting time is refused and nothing changes", async () => {
    const { lead } = await makeLead();
    await expect(changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, "next tuesday")).rejects.toThrow(/meeting time must be a date and a time/);
    expect((await leadRow(lead.id)).status).toBe("new");
    expect(await tracksOf(lead.id)).toHaveLength(0);
  });
});

describe("the Missed meeting track (rule 10)", () => {
  it("call after 5 min, email new times after 15, next-day call, Day 3 email, Day 7 final call, then Nurture", async () => {
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, easternTime(addDays(today(), 1), 12).input);
    await changeLeadStatus(lead.id, "missed_meeting", "Didn't join the call");
    const [meeting, missed] = await tracksOf(lead.id);
    expect(meeting).toMatchObject({ kind: "meeting", status: "replaced" });
    expect(missed).toMatchObject({ kind: "missed_meeting", status: "active", dayOne: today() });
    const startedAt = missed.createdAt.getTime();

    const call = await openStep(lead.id);
    expect(call).toMatchObject({ title: "Missed meeting: Call after 5 min", type: "call_back", trackStep: 0 });
    expect(near(call.dueAt, startedAt + 5 * 60_000)).toBe(true);

    // Nobody answers the call: the email with new times is next, 15 minutes after the missed meeting was logged.
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    const email = await openStep(lead.id);
    expect(email).toMatchObject({ title: "Missed meeting: Email new times after 15 min", type: "send_info", trackStep: 1 });
    expect(near(email.dueAt, startedAt + 15 * 60_000)).toBe(true);
    // A missed call doesn't do an email step.
    await changeLeadStatus(lead.id, "no_answer", "Tried once more");
    expect((await openStep(lead.id)).id).toBe(email.id);

    await completeTask(email.id);
    const nextDay = await openStep(lead.id);
    expect(nextDay).toMatchObject({ title: "Missed meeting: Call the next day", trackStep: 2 });
    expect(nextDay.dueAt.toISOString()).toBe(easternInstant(addDays(today(), 1), 11).toISOString());

    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "voicemail", "Left a message");
    const day3 = await openStep(lead.id);
    expect(day3).toMatchObject({ title: "Missed meeting: Day 3 email", type: "send_info", trackStep: 3 });
    expect(day3.dueAt.toISOString()).toBe(easternInstant(addDays(today(), 2), 11).toISOString());

    await completeTask(day3.id);
    const final = await openStep(lead.id);
    expect(final).toMatchObject({ title: "Missed meeting: Day 7 final call", trackStep: 4 });
    expect(final.dueAt.toISOString()).toBe(easternInstant(addDays(today(), 6), 11).toISOString());

    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer", "Nothing again");
    expect((await leadRow(lead.id)).status).toBe("nurture");
    expect((await tracksOf(lead.id)).map((t) => [t.kind, t.status])).toEqual([
      ["meeting", "replaced"],
      ["missed_meeting", "finished"],
      ["nurture", "active"],
    ]);
    const rows = await trackRows(lead.id);
    const end = rows.find((r) => r.kind === "track_ended" && r.note?.startsWith("Missed meeting follow-up finished"))!;
    expect(end).toMatchObject({ fromStatus: "no_answer", toStatus: "nurture", source: "crm" });
    expect(end.note).toMatch(/Moved to Nurture\.$/);
    expect((await openStep(lead.id)).title).toBe("Nurture: Call and email after 30 days");
  });

  it("a lead that answers returns to an active track: Callback requested, Meeting booked; Interested stops it", async () => {
    const { lead: callback } = await makeLead();
    await changeLeadStatus(callback.id, "missed_meeting", "No show");
    const missedStep = await openStep(callback.id);
    await changeLeadStatus(callback.id, "callback_requested", "Answered, call back Friday", undefined, easternTime(addDays(today(), 2), 16).input);
    expect((await tracksOf(callback.id)).map((t) => [t.kind, t.status])).toEqual([
      ["missed_meeting", "replaced"],
      ["callback", "active"],
    ]);
    expect((await stepsOf(callback.id)).find((t) => t.id === missedStep.id)).toMatchObject({ status: "cancelled", cancelReason: "follow_up_replaced" });
    expect((await openStep(callback.id)).title).toBe("Callback requested: Call at the agreed time");

    const { lead: rebooked } = await makeLead();
    await changeLeadStatus(rebooked.id, "missed_meeting", "No show");
    await completeTask((await openStep(rebooked.id)).id);
    await changeLeadStatus(rebooked.id, "meeting_booked", "Rebooked for Monday", undefined, easternTime(addDays(today(), 4), 11).input);
    expect((await tracksOf(rebooked.id)).map((t) => [t.kind, t.status])).toEqual([
      ["missed_meeting", "replaced"],
      ["meeting", "active"],
    ]);
    expect((await leadRow(rebooked.id)).status).toBe("meeting_booked");

    const { lead: yes } = await makeLead();
    await changeLeadStatus(yes.id, "missed_meeting", "No show");
    await changeLeadStatus(yes.id, "interested", "Called back, wants a proposal");
    expect((await tracksOf(yes.id)).map((t) => [t.kind, t.status])).toEqual([["missed_meeting", "stopped"]]);
    expect(await openStep(yes.id)).toBeUndefined();
  });

  it("logged twice for one missed meeting (the CRM and JustCall) keeps one track; unit 3.7e: without a note it starts too", async () => {
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "missed_meeting", "No show");
    const step = await openStep(lead.id);
    await changeLeadStatus(lead.id, "missed_meeting", "Same miss, from JustCall");
    expect(await tracksOf(lead.id)).toHaveLength(1);
    expect((await openStep(lead.id)).id).toBe(step.id);

    const { lead: quiet } = await makeLead();
    await changeLeadStatus(quiet.id, "missed_meeting");
    expect((await tracksOf(quiet.id)).map((t) => [t.kind, t.status])).toEqual([["missed_meeting", "active"]]);
  });
});

describe("track 2 and do not call (all-features rules 2 and 5)", () => {
  it("do not call stops the track; Meeting booked on a do-not-call lead starts nothing; a step's email is refused on the server", async () => {
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, easternTime(addDays(today(), 3), 13).input);
    const invite = await openStep(lead.id);
    // The flag set behind the engine's back: sending from the step is still refused.
    await db().update(leads).set({ doNotCall: true }).where(eq(leads.id, lead.id));
    const sentBefore = google.sent.length;
    await expect(sendLeadEmail(lead.id, { subject: "Our meeting", body: "Hi" }, { step: { taskId: invite.id, complete: true } })).rejects.toBeInstanceOf(
      DoNotCallError,
    );
    expect(google.sent.length).toBe(sentBefore);
    await db().update(leads).set({ doNotCall: false }).where(eq(leads.id, lead.id));

    await markLeadDoNotCall(lead.id, "Asked us to stop");
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["stopped"]);
    expect(await openStep(lead.id)).toBeUndefined();
    await changeLeadStatus(lead.id, "meeting_booked", "Logged by mistake", undefined, easternTime(addDays(today(), 3), 13).input);
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["stopped"]);
    expect(await openStep(lead.id)).toBeUndefined();
  });
});

describe("track 2's emails from their steps (rules 7 and 10)", () => {
  it("“Email new times” opens its template filled in; sending from the step completes it and the next step follows", async () => {
    const { lead, org } = await makeLead();
    await saveMyPhone("4155550100");
    await changeLeadStatus(lead.id, "missed_meeting", "No show");
    await completeTask((await openStep(lead.id)).id);
    const step = await openStep(lead.id);
    expect(step.title).toBe("Missed meeting: Email new times after 15 min");

    const info = await getEmailComposeInfo(lead.id, null, step.id);
    expect(info.step).toMatchObject({ taskId: step.id, source: "template", templateName: "Missed meeting: new times", missing: [] });
    expect(info.step!.ai).toBeUndefined();
    expect(info.step!.subject).toBe("Finding a new time for our meeting");
    expect(info.step!.body).toContain("Hi Maria,");
    expect(info.step!.body).toContain(org.name);
    // Unit 5.2 (rule 9b): signed ProperlyPR (no company phone set here), never with the rep's own saved phone.
    expect(info.step!.body).not.toContain("(415) 555-0100");
    expect(info.step!.body.endsWith("\nProperlyPR")).toBe(true);

    const before = google.sent.length;
    await sendLeadEmail(lead.id, { subject: info.step!.subject, body: info.step!.body }, { step: { taskId: step.id, complete: true } });
    expect(google.sent.length).toBe(before + 1);
    expect((await stepsOf(lead.id)).find((t) => t.id === step.id)).toMatchObject({ status: "done", completedById: sehar.id });
    expect((await openStep(lead.id)).title).toBe("Missed meeting: Call the next day");
  });

  it("the link email waits for the link: Send refuses {meeting_link} until the rep pastes it", async () => {
    const { lead } = await makeLead();
    await saveMyPhone("4155550100");
    await changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, easternTime(addDays(today(), 2), 14).input);
    await completeTask((await openStep(lead.id)).id);
    await completeTask((await openStep(lead.id)).id);
    const step = await openStep(lead.id);
    expect(step.title).toBe("Meeting booked: Call, then email the link, the morning of");
    const info = await getEmailComposeInfo(lead.id, null, step.id);
    expect(info.step).toMatchObject({ templateName: "Meeting booked: the link, the morning of", missing: ["meeting_link"] });
    expect(info.step!.body).toContain("{meeting_link}");

    const before = google.calls.length;
    await expect(
      sendLeadEmail(lead.id, { subject: info.step!.subject, body: info.step!.body }, { step: { taskId: step.id, complete: true } }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    expect(google.calls.length).toBe(before);
    expect((await openStep(lead.id)).id).toBe(step.id);

    const body = info.step!.body.replace("{meeting_link}", "https://meet.example.com/abc-defg-hij");
    await sendLeadEmail(lead.id, { subject: info.step!.subject, body }, { step: { taskId: step.id, complete: true } });
    expect(await openStep(lead.id)).toBeUndefined();
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["finished"]);
    expect((await leadRow(lead.id)).status).toBe("meeting_booked");
  });

  it("nothing is sent by the CRM itself: starting and moving the tracks sends no email", async () => {
    const before = google.sent.length;
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "meeting_booked", "Booked", undefined, easternTime(addDays(today(), 3), 13).input);
    await changeLeadStatus(lead.id, "missed_meeting", "No show");
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    expect(google.sent.length).toBe(before);
  });
});

describe("track 2's templates on Settings (rule 7)", () => {
  it("ship in migration 0033 exactly as the code's defaults; admins edit them, reps can't", async () => {
    const rows = await db().select().from(emailTemplates);
    for (const key of MEETING_KEYS) {
      const row = rows.find((r) => r.key === key);
      expect({ subject: row?.subject, body: row?.body }, key).toEqual(DEFAULT_FOLLOW_UP_TEMPLATES[key]);
    }
    const sql = readFileSync(path.join(process.cwd(), "drizzle/0033_meeting_tracks.sql"), "utf8");
    for (const key of MEETING_KEYS) expect(sql).toContain(`E'${key}'`);
    expect(sql).toMatch(/ON CONFLICT \("key"\) DO NOTHING;\s*$/);

    session.user = admin;
    const listed = await listFollowUpTemplates();
    expect(listed.filter((t) => (MEETING_KEYS as readonly string[]).includes(t.key)).map((t) => t.name)).toEqual(
      MEETING_KEYS.map((key) => FOLLOW_UP_TEMPLATE_INFO[key].name),
    );
    const saved = await saveFollowUpTemplate("follow_up.missed_meeting.new_times", { subject: "New time, {first_name}?", body: "Hi {first_name}" });
    expect(saved).toMatchObject({ isDefault: false, updatedByName: "Waleed" });
    session.user = sehar;
    await expect(saveFollowUpTemplate("follow_up.missed_meeting.new_times", { subject: "x", body: "y" })).rejects.toBeInstanceOf(ForbiddenError);
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "missed_meeting", "No show");
    await completeTask((await openStep(lead.id)).id);
    const info = await getEmailComposeInfo(lead.id, null, (await openStep(lead.id)).id);
    expect(info.step).toMatchObject({ subject: "New time, Maria?", body: "Hi Maria" });
    session.user = admin;
    await saveFollowUpTemplate("follow_up.missed_meeting.new_times", DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.missed_meeting.new_times"]);
  });
});

describe("track 2's emails are never AI-drafted (rule 9a)", () => {
  const TRANSCRIPT: CallTranscriptLine[] = [
    { speaker: 0, text: "Hi Maria, this is Sehar from ProperlyPR.", start: 0, end: 4 },
    { speaker: 1, text: "Sorry I missed the meeting. Send me some new times.", start: 5, end: 9 },
  ];

  it("the drafting jobs skip their steps even with a transcript, and the steps have no draft", async () => {
    const { lead } = await makeLead();
    await db()
      .insert(calls)
      .values({
        source: "justcall",
        justcallCallId: String(++callIds),
        direction: "outgoing",
        leadId: lead.id,
        matchStatus: "matched",
        startedAt: new Date(Date.now() - 3600_000),
        agentUserId: sehar.id,
        missed: false,
        aiTranscript: TRANSCRIPT,
        aiReportAt: new Date(),
      });
    await changeLeadStatus(lead.id, "missed_meeting", "No show");
    await completeTask((await openStep(lead.id)).id);
    const newTimes = await openStep(lead.id);
    expect(newTimes.title).toBe("Missed meeting: Email new times after 15 min");
    expect(await loadAiDraftForStep(db(), { taskId: newTimes.id, leadId: lead.id, key: "follow_up.missed_meeting.new_times" })).toBeNull();

    const requests: unknown[] = [];
    const client: AiDraftClient = {
      async createMessage(params) {
        requests.push(params);
        throw new Error("Claude must not be asked for a track 2 email");
      },
    };
    const first = await runAiDrafts({ db: db(), client });
    const others = await runFollowUpDrafts({ db: db(), client });
    expect(requests).toHaveLength(0);
    expect(others).toMatchObject({ state: "ran", steps: 0, drafted: 0 });
    expect(first).toMatchObject({ state: "ran" });
    for (const key of MEETING_KEYS) {
      expect(await loadAiDraftForStep(db(), { taskId: newTimes.id, leadId: lead.id, key })).toBeNull();
    }
  });
});
