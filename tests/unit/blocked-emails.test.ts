import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadEmails, leadStatusHistory, leadTracks, leads, meetings, organizations, reviewItems, sharedMailbox, tasks } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { deriveEmailBlock, promiseOfTemplate, promiseOfTrack, type EmailBlock } from "@/lib/email-blockers";
import { trackStep, type TrackKind } from "@/lib/follow-up";
import { easternDate } from "@/lib/time";
import { completeTask, INVITE_STEP_COMPLETE_MESSAGE, SEND_STEP_COMPLETE_MESSAGE } from "@/server/tasks";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { leadEmailBlock, loadEmailSystem } from "@/server/email-blockers";
import { ConflictError, DoNotCallError, DoNotEmailError, OutreachPausedError } from "@/server/errors";
import { GmailNotConnectedError } from "@/server/gmail-connect";
import { GoogleApiError, setGoogleClientForTests } from "@/server/google-api";
import { setCalendarClientForTests } from "@/server/google-calendar";
import { runJob } from "@/server/jobs";
import { SCHEDULED_JOBS } from "@/server/job-list";
import { changeLeadStatus, loadLeadDetail, markLeadDoNotCall } from "@/server/leads";
import { sendMeetingInvite } from "@/server/meetings";
import { addWorkingEmail, promoteEmailCandidate, updateOrganizationDetails } from "@/server/organizations";
import { assertEmailAllowed, EMAIL_NOT_ALLOWED_MESSAGE } from "@/server/outreach";
import { listEmailsDue } from "@/server/sales-inbox";
import { STEP_ALREADY_SENT } from "@/server/step-email";
import { getTodayTasks } from "@/server/task-summary";
import { loadTodayWork } from "@/server/today-work";
import { startJustCallCall } from "@/server/click-to-call";
import { connectCalendar, createFakeCalendarApi, type FakeCalendarApi } from "../helpers/fake-calendar";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Unit 8.3 (docs/done/rep-workflow-fixes.md section 3, checks 3A–3C): a
 * blocked email gets one accurate explanation and action everywhere, against
 * a seeded in-memory database, the real server functions, an in-memory Google
 * (Gmail) and Google Calendar that record every call. Nothing leaves the test.
 *
 * - 3A: a missed-meeting email due 5:27 AM ET with only a published address
 *   and Email allowed = No. Today, Emails due, the lead panel (Work and its
 *   task) and Today's tasks all lead with the permission block and offer the
 *   same resolution; promoting the address leaves the permission No; zero
 *   sends and zero sent credit.
 * - 3B: a permitted email request and a permitted future invite, both
 *   without a working email. Each is repaired; the draft opens with the owner
 *   and deadline kept and the task open; a failed send, a retry and a replay
 *   deliver once and complete once.
 * - 3C: permission revoked between the draft and the dispatch (the direct
 *   service path, the retry, and every scheduled job through the real job
 *   engine); an all-channel stop (no email, no call, no invite); a missing
 *   sender; an unknown permission (allowed, as the server allows it); an
 *   eligible control that sends.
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

/** The default test clock (Working rules): January 1, 2027, 11:50 AM ET. */
const NOW = new Date("2027-01-01T16:50:00Z");
/** 3A's deadline: 5:27 AM ET on the same day. */
const DUE_527 = new Date("2027-01-01T10:27:00Z");

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let hunza: User;
let google: FakeGoogle;
let cal: FakeCalendarApi;
let n = 0;

function unique(label: string): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/**
 * A lead with a running follow-up whose open step is `step` of `kind`, due
 * `dueAt`, owned by the rep: as the engine leaves it (the same rows the e2e
 * fixture `/api/test/fixtures/blocked-email` writes).
 */
async function owedLead(values: {
  kind: TrackKind;
  step: number;
  dueAt: Date;
  status: "missed_meeting" | "email_requested" | "meeting_booked" | "interested";
  emailAllowed?: "yes" | "no" | "unknown";
  email?: string | null;
  published?: string | null;
  agreedTime?: Date | null;
  repId?: string;
}) {
  const repId = values.repId ?? sehar.id;
  const name = `Blocked Email Org ${unique("o")}`;
  const [org] = await db().insert(organizations).values({ name, assignedRepId: repId, mailingAddress: "1 TEST ST, TRENTON, NJ 08608" }).returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria López",
      phone: "6095550100",
      workingEmail: values.email === undefined ? `${unique("maria")}@example.org` : values.email,
      publishedEmailCandidate: values.published ?? null,
      emailAllowed: values.emailAllowed ?? "yes",
      status: values.status,
      assignedRepId: repId,
      agreedTime: values.agreedTime ?? null,
    })
    .returning();
  const def = trackStep(values.kind, null, values.step)!;
  const [track] = await db()
    .insert(leadTracks)
    .values({ leadId: lead.id, kind: values.kind, dayOne: easternDate(new Date(values.dueAt.getTime() - 86_400_000)), stepIndex: def.index, startedById: repId })
    .returning();
  const [task] = await db()
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: org.id,
      ownerId: repId,
      createdById: repId,
      type: def.taskType,
      title: def.title,
      note: def.note,
      dueAt: values.dueAt,
      trackId: track.id,
      trackStep: def.index,
    })
    .returning();
  return { org, lead, task, name };
}

async function taskRow(id: string) {
  const [row] = await db().select().from(tasks).where(eq(tasks.id, id)).limit(1);
  return row;
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id)).limit(1);
  return row;
}

/** Sent credit: the emails recorded as sent to the lead, and the completions of its steps. */
async function sentCredit(leadId: string) {
  const emails = await db().select().from(leadEmails).where(eq(leadEmails.leadId, leadId));
  const history = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId));
  return {
    emails: emails.length,
    emailSentRows: history.filter((r) => r.kind === "email_sent").length,
    completions: history.filter((r) => r.kind === "task_completed").length,
  };
}

/** Gmail sends the fake recorded to this address (its To header). */
function sentTo(address: string): number {
  const to = (m: (typeof google.sent)[number]) => Object.entries(m.headers).find(([k]) => k.toLowerCase() === "to")?.[1] ?? "";
  return google.sent.filter((m) => to(m).toLowerCase().includes(address.toLowerCase())).length;
}

function codes(block: EmailBlock | null | undefined): string[] {
  return (block?.blockers ?? []).map((b) => b.code);
}

/** A block without the viewer-dependent corrections' labels: what must be the same on every screen. */
function shape(block: EmailBlock | null | undefined) {
  return {
    blockers: (block?.blockers ?? []).map((b) => ({ code: b.code, text: b.text, resolver: b.resolver, fix: b.fix?.kind ?? null })),
    action: block?.action,
  };
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  hunza = await sharedSenderUser(db(), "admin");
  google = createFakeGoogle();
  cal = createFakeCalendarApi(google);
  setGoogleClientForTests(() => google);
  setCalendarClientForTests(() => cal);
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
  // The company calendar (admins connect it), so invites can go.
  expect((await connectCalendar(db(), google, cal, hunza)).result).toBe("connected");
});

afterAll(() => {
  setGoogleClientForTests(null);
  setCalendarClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(() => {
  session.user = sehar;
});

// --- 3A ----------------------------------------------------------------------------------

describe("3A: a missed-meeting email due 5:27 AM, published address only, Email allowed = No", () => {
  it("every surface leads with the permission block and offers the same resolution; promoting the address changes nothing; zero sends, zero credit", async () => {
    const { lead, task, org } = await owedLead({
      kind: "missed_meeting",
      step: 1,
      dueAt: DUE_527,
      status: "missed_meeting",
      emailAllowed: "no",
      email: null,
      published: "info@fictional-food-bank.org",
    });
    const system = await loadEmailSystem(db(), sehar);
    expect(system).toEqual({ sender: "connected", calendar: "connected", viewer: { admin: false, sharedSender: false } });

    // Today (the row is the lead's obligation).
    const today = await loadTodayWork(db(), sehar, { now: NOW });
    const todayRow = today.sections.emails.find((r) => r.taskId === task.id)!;
    expect(todayRow).toBeDefined();
    const ob = todayRow.lead.obligation!;
    const fromToday = deriveEmailBlock({ lead: todayRow.lead, promise: todayRow.invite ? "invitation" : promiseOfTrack(ob.trackKind, ob.trackStep), appointmentAt: todayRow.appointmentAt, now: NOW, system });

    // Sales inbox → Emails due.
    const due = await listEmailsDue({ now: NOW });
    const dueItem = due.items.find((i) => i.taskId === task.id)!;
    expect(dueItem).toBeDefined();
    const fromDue = deriveEmailBlock({ lead: dueItem.lead, promise: dueItem.promise, appointmentAt: dueItem.appointmentAt, now: NOW, system });

    // The lead panel: Work (the obligation) and the task in its Tasks.
    const detail = await loadLeadDetail(db(), sehar, lead.id);
    const work = detail.obligation!;
    const fromPanel = deriveEmailBlock({ lead: detail, promise: work.kind === "invite" ? "invitation" : promiseOfTrack(work.trackKind, work.trackStep), appointmentAt: work.appointmentAt, now: NOW, system });
    const panelTask = detail.tasks!.find((t) => t.id === task.id)!;
    const fromTask = deriveEmailBlock({ lead: detail, promise: promiseOfTemplate(panelTask.step?.templateKey), now: NOW, system });

    // Today's tasks.
    const todayTasks = await getTodayTasks({ now: NOW });
    const listed = todayTasks.tasks.find((t) => t.task.id === task.id)!;
    expect(listed).toBeDefined();
    const fromTodayTask = deriveEmailBlock({ lead: { ...listed.lead, outreachBlock: null }, promise: promiseOfTemplate(listed.task.step?.templateKey), now: NOW, system });

    // The server's own reading, from the guards' columns.
    const fromServer = await leadEmailBlock(db(), sehar, lead.id, { promise: "missed_meeting_email", now: NOW, system });

    for (const block of [fromToday, fromDue, fromPanel, fromTask, fromTodayTask, fromServer]) {
      expect(codes(block)).toEqual(["email_not_allowed", "published_only"]);
      expect(block!.primary!.fix).toEqual({ kind: "edit_permission", label: "Review Email allowed" });
      expect(block!.action).toBe("none");
      expect(shape(block)).toEqual(shape(fromDue));
    }
    expect(dueItem.promise).toBe("missed_meeting_email");
    // Owner and deadline are kept while blocked, the same on every surface.
    expect(todayRow).toMatchObject({ dueAt: DUE_527.toISOString(), ownerId: sehar.id, overdue: true });
    expect(dueItem).toMatchObject({ dueAt: DUE_527.toISOString(), ownerId: sehar.id });
    expect(work).toMatchObject({ dueAt: DUE_527.toISOString(), ownerId: sehar.id });
    expect(panelTask).toMatchObject({ dueAt: DUE_527.toISOString(), ownerId: sehar.id, status: "open" });

    // Send is refused at the server, before Google; Complete by hand is refused (only a sent email counts).
    const sendsBefore = google.sent.length;
    await expect(sendLeadEmail(lead.id, { subject: "New times", body: "Hi Maria" }, { step: { taskId: task.id, complete: true } })).rejects.toThrow(
      EMAIL_NOT_ALLOWED_MESSAGE,
    );
    await expect(completeTask(task.id)).rejects.toThrow(SEND_STEP_COMPLETE_MESSAGE);

    // Promote the published address (the confirmed repair): the permission stays No, and the email still can't go.
    const promoted = await promoteEmailCandidate(lead.id, "info@fictional-food-bank.org");
    expect(promoted.lead.workingEmail).toBe("info@fictional-food-bank.org");
    expect((await leadRow(lead.id)).emailAllowed).toBe("no");
    const after = await leadEmailBlock(db(), sehar, lead.id, { promise: "missed_meeting_email", now: NOW, system });
    expect(codes(after)).toEqual(["email_not_allowed"]);
    expect(after!.action).toBe("none");
    await expect(sendLeadEmail(lead.id, { subject: "New times", body: "Hi Maria" }, { step: { taskId: task.id, complete: true } })).rejects.toBeInstanceOf(
      DoNotEmailError,
    );
    // A typed address does not grant it either.
    const other = await owedLead({ kind: "email", step: 0, dueAt: DUE_527, status: "email_requested", emailAllowed: "no", email: null });
    await addWorkingEmail(other.lead.id, "director@fictional-shelter.org");
    expect((await leadRow(other.lead.id)).emailAllowed).toBe("no");

    // Zero outbound requests and zero sent credit; the task is still open with its owner and deadline.
    expect(google.sent.length).toBe(sendsBefore);
    expect(sentTo("info@fictional-food-bank.org")).toBe(0);
    expect(await sentCredit(lead.id)).toEqual({ emails: 0, emailSentRows: 0, completions: 0 });
    expect(await taskRow(task.id)).toMatchObject({ status: "open", ownerId: sehar.id, dueAt: DUE_527 });
    expect(org.id).toBeTruthy();
  });

  it("the guard and the derivation agree on every permission case (the screens never offer what the server refuses)", async () => {
    const cases = [
      { label: "permitted", set: {}, refusal: null },
      { label: "Email allowed No", set: { emailAllowed: "no" as const }, refusal: DoNotEmailError },
      { label: "Not known yet", set: { emailAllowed: "unknown" as const }, refusal: null },
      { label: "do not email", set: { doNotEmail: true }, refusal: DoNotEmailError },
      { label: "do not call", set: { doNotCall: true }, refusal: DoNotCallError },
    ];
    for (const c of cases) {
      const { lead } = await owedLead({ kind: "email", step: 0, dueAt: DUE_527, status: "email_requested" });
      if (Object.keys(c.set).length) await db().update(leads).set(c.set).where(eq(leads.id, lead.id));
      const block = await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: NOW });
      const refused = await assertEmailAllowed(db(), lead.id).then(
        () => null,
        (error: unknown) => error,
      );
      if (c.refusal) expect(refused, c.label).toBeInstanceOf(c.refusal);
      else expect(refused, c.label).toBeNull();
      expect(Boolean(block!.primary), c.label).toBe(Boolean(c.refusal));
    }
    // Paused by a do-not-call phone match: an open dnc_phone Review item.
    const { lead, org } = await owedLead({ kind: "email", step: 0, dueAt: DUE_527, status: "email_requested" });
    await db().insert(reviewItems).values({ organizationId: org.id, leadId: lead.id, reason: "dnc_phone", details: {} });
    await expect(assertEmailAllowed(db(), lead.id)).rejects.toBeInstanceOf(OutreachPausedError);
    expect((await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: NOW }))!.primary).toMatchObject({
      code: "contact_stop",
      fix: { kind: "resolve_review" },
    });
    // Another rep's lead: not theirs to send from (the send path answers not found).
    const theirs = await owedLead({ kind: "email", step: 0, dueAt: DUE_527, status: "email_requested", repId: eman.id });
    expect(codes(await leadEmailBlock(db(), sehar, theirs.lead.id, { promise: "request", now: NOW }))[0]).toBe("other_rep");
  });
});

// --- 3B ----------------------------------------------------------------------------------

describe("3B: two repair paths, a request and a future invite, both permitted and missing a working email", () => {
  it("the request: Add email, then Compose with the owner and original deadline; a draft leaves it open; fail, retry, replay deliver once", async () => {
    const dueAt = new Date(Date.now() - 20 * 60_000);
    const { lead, task } = await owedLead({ kind: "email", step: 0, dueAt, status: "email_requested", email: null });
    const before = await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: new Date() });
    expect(codes(before)).toEqual(["no_email"]);
    expect(before!.action).toBe("add_email");

    await addWorkingEmail(lead.id, "director@fictional-arts-council.org");
    const repaired = await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: new Date() });
    expect(repaired).toMatchObject({ blockers: [], action: "compose" });

    // The draft: the step's template, to the new address; opening it (and keeping it) writes nothing.
    const info = await getEmailComposeInfo(lead.id, null, task.id);
    expect(info.step).toMatchObject({ taskId: task.id });
    expect(info.toEmail).toBe("director@fictional-arts-council.org");
    expect(await taskRow(task.id)).toMatchObject({ status: "open", ownerId: sehar.id, dueAt });

    // Gmail fails: nothing recorded, the step stays open with its deadline.
    google.failNextSend(new GoogleApiError("server", "Gmail had a problem", 503));
    await expect(sendLeadEmail(lead.id, { subject: "The info you asked for", body: "Hi Maria" }, { step: { taskId: task.id, complete: true } })).rejects.toThrow();
    expect(await taskRow(task.id)).toMatchObject({ status: "open", dueAt });
    expect(await sentCredit(lead.id)).toMatchObject({ emails: 0, completions: 0 });

    // The retry goes once and completes the step once.
    const sent = await sendLeadEmail(lead.id, { subject: "The info you asked for", body: "Hi Maria" }, { step: { taskId: task.id, complete: true } });
    expect(sent.step).toMatchObject({ completed: true });
    // The replayed confirmation sends nothing and completes nothing more.
    await expect(sendLeadEmail(lead.id, { subject: "The info you asked for", body: "Hi Maria" }, { step: { taskId: task.id, complete: true } })).rejects.toThrow(
      STEP_ALREADY_SENT,
    );
    // And two at once: one delivery.
    expect(sentTo("director@fictional-arts-council.org")).toBe(1);
    expect(await sentCredit(lead.id)).toEqual({ emails: 1, emailSentRows: 1, completions: 1 });
    expect(await taskRow(task.id)).toMatchObject({ status: "done", completedById: sehar.id });
  });

  it("only its email completes an email step: a logged unanswered call keeps it open, so a later send isn't taken for a replay", async () => {
    const { lead, task } = await owedLead({ kind: "email", step: 0, dueAt: new Date(), status: "email_requested", email: "called@fictional-food-pantry.org" });
    await changeLeadStatus(lead.id, "no_answer", "Rang out");
    expect(await taskRow(task.id)).toMatchObject({ status: "open" });
    const sent = await sendLeadEmail(lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: task.id, complete: true } });
    expect(sent.step).toMatchObject({ completed: true });
    expect(sentTo("called@fictional-food-pantry.org")).toBe(1);
  });

  it("two Sends of one step at the same moment deliver once", async () => {
    const { lead, task } = await owedLead({ kind: "email", step: 0, dueAt: new Date(), status: "email_requested", email: "twice@fictional-museum.org" });
    const send = () => sendLeadEmail(lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: task.id, complete: true } });
    const results = await Promise.allSettled([send(), send()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictError);
    expect(sentTo("twice@fictional-museum.org")).toBe(1);
    expect(await sentCredit(lead.id)).toMatchObject({ emails: 1, completions: 1 });
  });

  it("the invite: Confirm this address, then Prepare invite at the agreed slot with the owner and deadline; fail, retry, replay make one event", async () => {
    const agreed = new Date(Date.now() + 2 * 86_400_000);
    agreed.setUTCMinutes(0, 0, 0);
    const inviteDue = new Date(Date.now() + 10 * 60_000);
    const { lead, task } = await owedLead({
      kind: "meeting",
      step: 0,
      dueAt: inviteDue,
      status: "meeting_booked",
      email: null,
      published: "hello@fictional-garden-club.org",
      agreedTime: agreed,
    });
    const before = await leadEmailBlock(db(), sehar, lead.id, { promise: "invitation", appointmentAt: agreed.toISOString(), now: new Date() });
    expect(codes(before)).toEqual(["published_only"]);
    expect(before!.action).toBe("confirm_address");
    await expect(completeTask(task.id)).rejects.toThrow(INVITE_STEP_COMPLETE_MESSAGE);

    await promoteEmailCandidate(lead.id, "hello@fictional-garden-club.org");
    const repaired = await leadEmailBlock(db(), sehar, lead.id, { promise: "invitation", appointmentAt: agreed.toISOString(), now: new Date() });
    expect(repaired).toMatchObject({ blockers: [], action: "prepare_invite" });
    expect(await taskRow(task.id)).toMatchObject({ status: "open", ownerId: sehar.id, dueAt: inviteDue });

    const company = cal.calendar("hunza.k@properlypr.com");
    const eventsBefore = company.events.length;
    cal.failNext(new GoogleApiError("server", "Calendar had a problem", 503));
    await expect(sendMeetingInvite(lead.id, {})).rejects.toThrow();
    expect(company.events.length).toBe(eventsBefore);
    expect(await taskRow(task.id)).toMatchObject({ status: "open", dueAt: inviteDue });

    const first = await sendMeetingInvite(lead.id, {});
    expect(first.already).toBe(false);
    expect(new Date(first.meeting.startsAt).getTime()).toBe(agreed.getTime());
    const replay = await sendMeetingInvite(lead.id, {});
    expect(replay.already).toBe(true);
    expect(company.events.length).toBe(eventsBefore + 1);
    // One meeting on the calendar and in the CRM, the invite step done once, at the agreed slot.
    expect(await taskRow(task.id)).toMatchObject({ status: "done", completedById: sehar.id });
    expect(await db().select().from(meetings).where(eq(meetings.leadId, lead.id))).toHaveLength(1);
    const meetingRows = (await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, lead.id))).filter((r) => r.kind === "meeting");
    expect(meetingRows).toHaveLength(1);
  });
});

// --- 3C ----------------------------------------------------------------------------------

describe("3C: a stale tab", () => {
  it("permission revoked between the draft and the dispatch: the UI's block, the direct service path, the retry and every scheduled job send nothing", async () => {
    const { lead, task, org } = await owedLead({ kind: "email", step: 0, dueAt: new Date(Date.now() - 60_000), status: "email_requested", email: "stale@fictional-library.org" });
    // The tab opened the draft while it was allowed.
    const info = await getEmailComposeInfo(lead.id, null, task.id);
    expect(info.step).toMatchObject({ taskId: task.id });
    expect((await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: new Date() }))!.action).toBe("compose");
    // A first try fails at Gmail, leaving a retry to make.
    google.failNextSend(new GoogleApiError("timeout", "slow", null));
    await expect(sendLeadEmail(lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: task.id, complete: true } })).rejects.toThrow();

    // Another session (an admin) records Email allowed = No.
    session.user = admin;
    await updateOrganizationDetails(org.id, { emailAllowed: "no" });
    session.user = sehar;

    // The screens now lead with the permission; the service path and the retry are refused.
    expect(codes(await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: new Date() }))).toEqual(["email_not_allowed"]);
    await expect(sendLeadEmail(lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: task.id, complete: true } })).rejects.toThrow(EMAIL_NOT_ALLOWED_MESSAGE);
    await expect(sendLeadEmail(lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: task.id, complete: true } })).rejects.toBeInstanceOf(DoNotEmailError);

    // Every scheduled job, through the real engine (as the timer or Run now would): nothing goes to the lead.
    const calendarWrites = cal.calls.filter((c) => c.method === "insertEvent" || c.method === "patchEvent").length;
    for (const job of SCHEDULED_JOBS) await runJob(db(), job, { trigger: "manual", force: true });
    expect(sentTo("stale@fictional-library.org")).toBe(0);
    expect(cal.calls.filter((c) => c.method === "insertEvent" || c.method === "patchEvent").length).toBe(calendarWrites);
    expect(await sentCredit(lead.id)).toMatchObject({ emails: 0, completions: 0 });
    expect(await taskRow(task.id)).toMatchObject({ status: "open" });
  });

  it("an all-channel stop: no email, no call, no invite; the stop leads and only an admin is offered the correction", async () => {
    const agreed = new Date(Date.now() + 3 * 86_400_000);
    const { lead, task } = await owedLead({ kind: "meeting", step: 0, dueAt: new Date(Date.now() + 5 * 60_000), status: "meeting_booked", email: "stopped@fictional-choir.org", agreedTime: agreed });
    expect((await leadEmailBlock(db(), sehar, lead.id, { promise: "invitation", appointmentAt: agreed.toISOString(), now: new Date() }))!.action).toBe("prepare_invite");
    await markLeadDoNotCall(lead.id, "Asked us to stop");
    const forRep = await leadEmailBlock(db(), sehar, lead.id, { promise: "invitation", appointmentAt: agreed.toISOString(), now: new Date() });
    expect(forRep!.primary).toMatchObject({ code: "contact_stop", fix: null });
    expect(forRep!.action).toBe("none");
    const forAdmin = await leadEmailBlock(db(), admin, lead.id, { promise: "invitation", appointmentAt: agreed.toISOString(), now: new Date() });
    expect(forAdmin!.primary!.fix).toMatchObject({ kind: "clear_do_not_call", href: "/do-not-call" });

    const events = cal.calls.filter((c) => c.method === "insertEvent").length;
    await expect(sendLeadEmail(lead.id, { subject: "Info", body: "Hi" })).rejects.toBeInstanceOf(DoNotCallError);
    await expect(sendMeetingInvite(lead.id, {})).rejects.toBeInstanceOf(DoNotCallError);
    await expect(startJustCallCall(lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    expect(sentTo("stopped@fictional-choir.org")).toBe(0);
    expect(cal.calls.filter((c) => c.method === "insertEvent").length).toBe(events);
    // Marking do not call ends the follow-up: the invite step is no longer owed.
    expect((await taskRow(task.id)).status).not.toBe("open");
  });

  it("a missing sender: the email lists it and offers the fix only to the mailbox's owner; the send is refused", async () => {
    const { lead, task } = await owedLead({ kind: "email", step: 0, dueAt: new Date(), status: "email_requested", email: "nosender@fictional-zoo.org" });
    // The mailbox forgotten (as after Disconnect, or Google refusing it); connected again at the end.
    await db().delete(sharedMailbox);
    try {
      const forRep = await leadEmailBlock(db(), sehar, lead.id, { promise: "request", now: new Date() });
      expect(forRep).toMatchObject({ action: "none", primary: { code: "sender", fix: null } });
      const forOwner = await leadEmailBlock(db(), hunza, lead.id, { promise: "request", now: new Date() });
      expect(forOwner!.primary!.fix).toMatchObject({ kind: "connect_sender", href: "/settings#mailbox-card" });
      // An invite doesn't need the mailbox.
      expect(codes(await leadEmailBlock(db(), sehar, lead.id, { promise: "invitation", appointmentAt: new Date(Date.now() + 86_400_000).toISOString(), now: new Date() }))).toEqual([]);
      await expect(sendLeadEmail(lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: task.id, complete: true } })).rejects.toBeInstanceOf(GmailNotConnectedError);
      expect(sentTo("nosender@fictional-zoo.org")).toBe(0);
    } finally {
      expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
    }
  });

  it("an unknown permission is allowed, as the server allows it, and an eligible control sends once", async () => {
    const unknown = await owedLead({ kind: "email", step: 0, dueAt: new Date(), status: "email_requested", emailAllowed: "unknown", email: "unknown@fictional-theatre.org" });
    expect(await leadEmailBlock(db(), sehar, unknown.lead.id, { promise: "request", now: new Date() })).toMatchObject({ blockers: [], action: "compose" });
    await sendLeadEmail(unknown.lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: unknown.task.id, complete: true } });
    expect(sentTo("unknown@fictional-theatre.org")).toBe(1);

    const control = await owedLead({ kind: "email", step: 0, dueAt: new Date(), status: "email_requested", email: "control@fictional-orchestra.org" });
    expect(await leadEmailBlock(db(), sehar, control.lead.id, { promise: "request", now: new Date() })).toMatchObject({ blockers: [], action: "compose" });
    const sent = await sendLeadEmail(control.lead.id, { subject: "Info", body: "Hi" }, { step: { taskId: control.task.id, complete: true } });
    expect(sent.step).toMatchObject({ completed: true });
    expect(sentTo("control@fictional-orchestra.org")).toBe(1);
    expect(await sentCredit(control.lead.id)).toEqual({ emails: 1, emailSentRows: 1, completions: 1 });
    expect(await taskRow(control.task.id)).toMatchObject({ status: "done" });
    const [track] = await db().select().from(leadTracks).where(and(eq(leadTracks.leadId, control.lead.id)));
    expect(track.stepIndex).toBeGreaterThan(0);
  });
});
