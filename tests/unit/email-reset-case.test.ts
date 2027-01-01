import { and, asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { auditLog, calls, leadEmails, leadStatusHistory, leadTracks, leads, notifications, organizations, tasks, users } from "@/db/schema";
import { DEFAULT_TEST_NOW as DEFAULT_TEST_NOW_ISO, now as clockNow, setTestNow } from "@/lib/clock";
import { parseLeadQuery } from "@/lib/lead-query";
import { describeDueAt } from "@/lib/obligation";
import { EMAIL_REQUESTED_NEEDS_ADDRESS } from "@/lib/statuses";
import { EMAIL_RESET_TIMES, seedEmailResetScenario, type EmailResetScenario } from "@/server/email-reset-scenario";
import { ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { SCHEDULED_JOBS } from "@/server/job-list";
import { runJob, type JobRunOutcome } from "@/server/jobs";
import { handleJustCallWebhook, type WebhookLog } from "@/server/justcall";
import { assignRep, bulkChangeLeadStatus, changeLeadStatusReporting, getLead, listLeads } from "@/server/leads";
import { loadEmailsDue } from "@/server/sales-inbox";
import { createTask, deleteTask, listLeadTasks } from "@/server/tasks";
import { loadTodayWork } from "@/server/today-work";
import { sendLeadEmail } from "@/server/email";
import { setGoogleClientForTests } from "@/server/google-api";
import { addWorkingEmail } from "@/server/organizations";
import { setupTestDb } from "../helpers/db";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";
import { callCompletedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 8.5 (done rules docs/done/rep-workflow-fixes.md section 5: 5A, 5B,
 * 5C; second-walkthrough-runs.md R01): the email-reset case, at the service
 * and database level, on the fixed clock (src/lib/clock.ts), with the
 * fixture src/server/email-reset-scenario.ts: a stale December 4 cold call,
 * no working email, and an email request started Thursday, December 31, at
 * 1:38 PM ET, due 1:53 PM, owned by rep A. The browser walkthrough of 5A is
 * tests/e2e/rep-workflow/email-reset-case.spec.ts.
 *
 * The real services run throughout: the status change is the outcome
 * buttons' `changeLeadStatusReporting`, the transfer the table's
 * `assignRep`, a repeated outcome JustCall's webhook (`handleJustCallWebhook`)
 * or a list's bulk change, the scheduler `runJob` over every scheduled job,
 * and the reads are Today (`loadTodayWork`), Sales inbox → Emails due
 * (`loadEmailsDue`), Organizations and Interested Leads (`listLeads`), the
 * panel (`getLead`) and its Tasks (`listLeadTasks`).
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

const db = setupTestDb();
const T = EMAIL_RESET_TIMES;
/** The Working rules' default test clock: January 1, 2027, 11:50 AM ET (src/lib/clock.ts). */
const DEFAULT_TEST_NOW = new Date(DEFAULT_TEST_NOW_ISO);
const SECRET = "test-justcall-secret-email-reset";
const WEBHOOK_URL = "https://crm.example.test/api/justcall/webhook";
const ENV = { JUSTCALL_WEBHOOK_SECRET: SECRET, JUSTCALL_WEBHOOK_URL: WEBHOOK_URL };
const quiet: WebhookLog = { info: () => {}, warn: () => {}, error: () => {} };

type User = Awaited<ReturnType<typeof userByEmail>>;
let repA: User;
let repB: User;
let admin: User;
let n = 0;
let reps = 0;
let callIds = 880_000;
let google: FakeGoogle;

const at = (iso: string) => new Date(iso);
/** Minutes after the reset (2:15 PM ET), on December 31. */
const afterReset = (minutes: number) => new Date(T.resetAt.getTime() + minutes * 60_000);

async function makeUser(email: string, name: string, role: "rep" | "admin") {
  await db().insert(users).values({ email, name, role, status: "approved", approvedAt: new Date("2026-12-01T00:00:00Z") });
  return userByEmail(db(), email);
}

function as(user: User) {
  session.user = user;
}

/** Sets the fixed clock (server, engine and scheduler read it). */
function clock(instant: Date) {
  expect(setTestNow(instant), "the test clock is on (E2E_TEST_ROUTES=1)").toBe(true);
}

async function scenario(): Promise<EmailResetScenario & { phone: string }> {
  n++;
  const phone = `609555${String(2000 + n).padStart(4, "0")}`;
  const built = await seedEmailResetScenario(db(), { label: `unit ${n} ${Math.random().toString(36).slice(2, 7)}`, repA, phone });
  return { ...built, phone };
}

/** R01-B's starting point: a fresh lead of rep A's, no working email, no follow-up yet. */
async function freshLead() {
  n++;
  const phone = `609556${String(3000 + n).padStart(4, "0")}`;
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Email Reset R01-B ${n} ${Math.random().toString(36).slice(2, 7)}`, assignedRepId: repA.id })
    .returning();
  const [lead] = await insertLeads(db(), {
    organizationId: org.id,
    personName: "Sam Example",
    phone,
    workingEmail: null,
    emailAllowed: "yes",
    status: "new",
    assignedRepId: repA.id,
    ...leadSourceColumns("csv", "email-reset-case.csv", null),
  }).returning();
  return { leadId: lead.id, phone };
}

async function stepsOf(leadId: string) {
  return db().select().from(tasks).where(eq(tasks.leadId, leadId)).orderBy(asc(tasks.createdAt), asc(tasks.id));
}
async function openSendSteps(leadId: string) {
  return (await stepsOf(leadId)).filter((t) => t.status === "open" && t.type === "send_info");
}
async function tracksOf(leadId: string) {
  return db().select().from(leadTracks).where(eq(leadTracks.leadId, leadId)).orderBy(asc(leadTracks.createdAt));
}
async function leadRow(leadId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
  return row;
}

/** The December 31 JustCall call behind the request (Email Requested), delivered at `deliveredAt`. */
async function deliverRequestCall(s: { phone: string }, callId: number, deliveredAt: Date, callTimeUtc = "18:38:00") {
  const body = callCompletedBody(WEBHOOK_URL, {
    id: callId,
    contactNumber: `+1${s.phone}`,
    agentEmail: repA.email,
    agentName: repA.name ?? "Rep A",
    date: "2026-12-31",
    time: callTimeUtc,
    duration: 120,
    disposition: "Email Requested",
    recording: "",
  });
  return handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: WEBHOOK_URL, at: deliveredAt })) },
    { env: ENV, now: deliveredAt, db: async () => db(), log: quiet },
  );
}

/** Every scheduled job once, at `instant`, as the timer would run it (forced), with provider traffic refused. */
async function runScheduler(instant: Date) {
  const outcomes: Record<string, JobRunOutcome> = {};
  for (const job of SCHEDULED_JOBS) {
    outcomes[job.name] = await runJob(db(), job, { trigger: "timer", force: true, now: () => instant });
  }
  // Every job ran; the step-due job is the one that reads the request (it announces a due step once).
  for (const [name, outcome] of Object.entries(outcomes)) expect(outcome.ran, name).toBe(true);
  if (process.env.EMAIL_RESET_PRINT_JOBS) console.log(JSON.stringify(outcomes));
  return outcomes;
}

/** The one request, as every check expects it: same task, original deadline, the given owner. */
async function expectOneRequest(s: EmailResetScenario, ownerId: string) {
  const open = await openSendSteps(s.leadId);
  expect(open.map((t) => ({ id: t.id, dueAt: t.dueAt.toISOString(), ownerId: t.ownerId, trackId: t.trackId }))).toEqual([
    { id: s.taskId, dueAt: T.requestDueAt.toISOString(), ownerId, trackId: s.trackId },
  ]);
  const tracks = await tracksOf(s.leadId);
  expect(tracks.map((t) => ({ id: t.id, kind: t.kind, status: t.status, stepIndex: t.stepIndex }))).toEqual([
    { id: s.trackId, kind: "email", status: "active", stepIndex: 0 },
  ]);
  // No competing step of any kind: the stored cold step stays history.
  expect((await stepsOf(s.leadId)).filter((t) => t.status === "open" && t.type !== "custom").map((t) => t.id)).toEqual([s.taskId]);
}

/** The status to New from the lead's outcome buttons (More → New), by `by` at `instant`. */
async function statusToNew(leadId: string, by: User, instant: Date) {
  clock(instant);
  as(by);
  await changeLeadStatusReporting(leadId, "new");
}
/** An admin transfers the lead to rep B at `instant` (the table's Assign rep). */
async function transferToB(leadId: string, instant: Date) {
  clock(instant);
  as(admin);
  await assignRep([leadId], repB.id);
}

let fetchCalls: string[] = [];

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  // The shared test clock (src/lib/clock.ts) can be fixed only where the test routes are on.
  vi.stubEnv("E2E_TEST_ROUTES", "1");
  session.db = db();
  admin = await makeUser("reset.admin@properlypr.com", "Reset Admin", "admin");
  // The shared mailbox (hunza.k), connected through the fake Google, for the one test that sends.
  const hunza = await sharedSenderUser(db(), "admin");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
  // Zero provider traffic: any fetch a service or job tries is recorded and refused.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      fetchCalls.push(String(input instanceof Request ? input.url : input));
      throw new Error("network is off in this test");
    }),
  );
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Each test has its own two reps, so "exactly one row for B" and "nothing for A" are exact.
beforeEach(async () => {
  // The Working rules' default test clock; every check below overrides it explicitly (they are deadline tests).
  clock(DEFAULT_TEST_NOW);
  reps++;
  repA = await makeUser(`reset.rep.a.${reps}@properlypr.com`, `Reset Rep A${reps}`, "rep");
  repB = await makeUser(`reset.rep.b.${reps}@properlypr.com`, `Reset Rep B${reps}`, "rep");
});

afterEach(() => {
  setTestNow(null);
  session.user = null;
  fetchCalls = [];
});

describe("the fixture (5A's seed)", () => {
  it("is a stale December 4 cold call, no working email and the engine's request started 1:38 PM ET, due 1:53 PM, for rep A", async () => {
    const s = await scenario();
    const lead = await leadRow(s.leadId);
    expect(lead).toMatchObject({ status: "email_requested", assignedRepId: repA.id, workingEmail: null, nextStep: "Cold call 2", dueDate: "2026-12-04" });
    expect(s.dueAt).toBe("2026-12-31T18:53:00.000Z");
    await expectOneRequest(s, repA.id);
    const [track] = await tracksOf(s.leadId);
    expect(track.createdAt.toISOString()).toBe(T.requestStartedAt.toISOString());
    expect(track.dayOne).toBe("2026-12-31");
    // The clock the fixture fixed for the engine is put back (the default test clock here).
    expect(clockNow().toISOString()).toBe(DEFAULT_TEST_NOW.toISOString());
  });
});

describe("5A: status to New and transfer A → B at 2:15 PM, checked at 3:29 PM (service level)", () => {
  it("leaves one blocked email for B, 96 minutes late, on Today, Emails due, Organizations, Interested, the panel and Tasks; A loses it; no cold call", async () => {
    const s = await scenario();

    // 2:15 PM: rep A changes the status to New (an outcome button under More), then an admin transfers the lead to B.
    clock(T.resetAt);
    as(repA);
    const reset = await changeLeadStatusReporting(s.leadId, "new");
    expect(reset.lead.status).toBe("new");
    as(admin);
    const [moved] = await assignRep([s.leadId], repB.id);
    expect(moved.assignedRepId).toBe(repB.id);
    await expectOneRequest(s, repB.id);

    // 3:29 PM, as B.
    clock(T.checkAt);
    as(repB);
    const due = describeDueAt(T.requestDueAt.toISOString(), clockNow());
    expect(due).toEqual({ at: "1:53 PM ET", late: "96 minutes late" });

    // Today: exactly one row, an email to send, the original deadline, owner B, blocked for the missing address.
    const today = await loadTodayWork(db(), repB, {});
    const rows = Object.values(today.sections).flat();
    expect(rows.map((r) => ({ lead: r.lead.id, kind: r.kind, taskId: r.taskId, dueAt: r.dueAt, ownerId: r.ownerId, blocker: r.blocker }))).toEqual([
      { lead: s.leadId, kind: "email", taskId: s.taskId, dueAt: T.requestDueAt.toISOString(), ownerId: repB.id, blocker: "no_email" },
    ]);
    expect(today.sections.emails.map((r) => r.taskId)).toEqual([s.taskId]);
    expect(today.sections.first_calls).toEqual([]);
    expect(today.overdue).toBe(1);

    // Sales inbox → Emails due: one blocked row, Add email, the original deadline, owner B.
    const inbox = await loadEmailsDue(db(), repB, {});
    expect(inbox.items.map((i) => ({ taskId: i.taskId, lead: i.lead.id, dueAt: i.dueAt, ownerId: i.ownerId, promise: i.promise, blocker: i.blocker, action: i.action }))).toEqual([
      { taskId: s.taskId, lead: s.leadId, dueAt: T.requestDueAt.toISOString(), ownerId: repB.id, promise: "request", blocker: "no_email", action: "add_email" },
    ]);

    // Organizations and Interested Leads (the warm list): the lead, its obligation the email request, owner B.
    const organizations = await listLeads(parseLeadQuery({}));
    const interested = await listLeads(parseLeadQuery({}), { warm: true });
    for (const page of [organizations, interested]) {
      expect(page.rows.map((r) => r.id)).toEqual([s.leadId]);
      expect(page.rows[0].obligation).toMatchObject({
        kind: "email",
        state: "email_due",
        taskId: s.taskId,
        dueAt: T.requestDueAt.toISOString(),
        ownerId: repB.id,
        blocker: "no_email",
      });
      expect(page.rows[0].status).toBe("new");
    }
    const overdueOnly = await listLeads(parseLeadQuery({ due: "overdue" }), { warm: true });
    expect(overdueOnly.rows.map((r) => r.id)).toEqual([s.leadId]);

    // The panel (slide-over and record read getLead) and its Tasks.
    const detail = await getLead(s.leadId);
    expect(detail.obligation).toMatchObject({ kind: "email", taskId: s.taskId, dueAt: T.requestDueAt.toISOString(), ownerId: repB.id, blocker: "no_email" });
    expect(detail.obligation?.title).toBe("Email requested: Send the email within 15 min");
    const taskList = await listLeadTasks(s.leadId);
    expect(taskList.filter((t) => t.status === "open").map((t) => ({ id: t.id, ownerId: t.ownerId, dueAt: t.dueAt, followUp: t.followUp }))).toEqual([
      { id: s.taskId, ownerId: repB.id, dueAt: T.requestDueAt.toISOString(), followUp: true },
    ]);

    // No cold call: not Never called (so not a first call anywhere), even for an admin's whole-team view.
    as(admin);
    const neverCalled = await listLeads(parseLeadQuery({ state: "never_called" }));
    expect(neverCalled.rows.map((r) => r.id)).not.toContain(s.leadId);
    const everyone = await loadTodayWork(db(), admin, { everyone: true });
    expect(everyone.sections.first_calls.map((r) => r.lead.id)).not.toContain(s.leadId);
    expect(Object.values(everyone.sections).flat().filter((r) => r.lead.id === s.leadId).map((r) => ({ kind: r.kind, ownerId: r.ownerId }))).toEqual([
      { kind: "email", ownerId: repB.id },
    ]);

    // A's queue loses it: nothing on Today or Emails due, and the lead is out of A's lists.
    as(repA);
    const todayA = await loadTodayWork(db(), repA, {});
    expect(Object.values(todayA.sections).flat()).toEqual([]);
    expect(todayA.overdue).toBe(0);
    expect((await loadEmailsDue(db(), repA, {})).items).toEqual([]);
    expect((await listLeads(parseLeadQuery({}))).rows.map((r) => r.id)).not.toContain(s.leadId);
    expect((await listLeads(parseLeadQuery({}), { warm: true })).rows.map((r) => r.id)).not.toContain(s.leadId);

    // Nothing was sent or credited, and nothing reached a provider.
    expect(await db().select().from(leadEmails).where(eq(leadEmails.leadId, s.leadId))).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });

  it("one second before the deadline it is not late; at the deadline it is not late; one second after it is", () => {
    const due = T.requestDueAt.toISOString();
    expect(describeDueAt(due, new Date(T.requestDueAt.getTime() - 1000)).late).toBeNull();
    expect(describeDueAt(due, T.requestDueAt).late).toBeNull();
    expect(describeDueAt(due, new Date(T.requestDueAt.getTime() + 1000)).late).toBe("1 minute late");
  });
});

describe("5B: event order, repeated outcomes and the scheduler keep one request", () => {
  /** An unrelated manual task on the lead (A's own reminder), added before the events. */
  async function manualTask(s: EmailResetScenario) {
    clock(at("2026-12-31T18:45:00Z"));
    as(repA);
    return createTask(s.leadId, { type: "custom", title: "Post the printed brochure", due: "2027-01-04T10:00" });
  }
  async function expectManualTaskIntact(taskId: string) {
    const [row] = await db().select().from(tasks).where(eq(tasks.id, taskId));
    expect({ status: row.status, ownerId: row.ownerId, title: row.title, dueAt: row.dueAt.toISOString() }).toEqual({
      status: "open",
      ownerId: repA.id,
      title: "Post the printed brochure",
      dueAt: "2027-01-04T15:00:00.000Z",
    });
  }

  const paths: { name: string; owner: () => string; run: (s: EmailResetScenario) => Promise<void> }[] = [
    { name: "status edit alone", owner: () => repA.id, run: (s) => statusToNew(s.leadId, repA, T.resetAt) },
    { name: "transfer alone", owner: () => repB.id, run: (s) => transferToB(s.leadId, T.resetAt) },
    {
      name: "status edit, then transfer",
      owner: () => repB.id,
      run: async (s) => {
        await statusToNew(s.leadId, repA, T.resetAt);
        await transferToB(s.leadId, afterReset(0.5));
      },
    },
    {
      name: "transfer, then status edit (by the new owner)",
      owner: () => repB.id,
      run: async (s) => {
        await transferToB(s.leadId, T.resetAt);
        await statusToNew(s.leadId, repB, afterReset(0.5));
      },
    },
  ];

  for (const path of paths) {
    it(`${path.name}: one request, its original 1:53 PM deadline, the current owner; the scheduler twice changes nothing; the manual task survives`, async () => {
      const s = await scenario();
      const manual = await manualTask(s);
      await path.run(s);
      await expectOneRequest(s, path.owner());
      await runScheduler(T.checkAt);
      await runScheduler(new Date(T.checkAt.getTime() + 60_000));
      await expectOneRequest(s, path.owner());
      await expectManualTaskIntact(manual.id);
      // One reminder sequence: the step-due job told the current owner once, for this task, across both runs.
      const reminders = await db().select().from(notifications).where(and(eq(notifications.taskId, s.taskId), eq(notifications.kind, "step_due")));
      expect(reminders.map((r) => r.userId)).toEqual([path.owner()]);
      // Today and Emails due agree with the stored request, for its owner only.
      clock(T.checkAt);
      const owner = path.owner() === repA.id ? repA : repB;
      const other = owner === repA ? repB : repA;
      const today = await loadTodayWork(db(), owner, {});
      expect(today.sections.emails.map((r) => ({ taskId: r.taskId, dueAt: r.dueAt, ownerId: r.ownerId }))).toEqual([
        { taskId: s.taskId, dueAt: T.requestDueAt.toISOString(), ownerId: owner.id },
      ]);
      expect((await loadEmailsDue(db(), owner, {})).items.map((i) => i.taskId)).toEqual([s.taskId]);
      expect((await loadEmailsDue(db(), other, {})).items.map((i) => i.taskId)).toEqual([]);
      expect(fetchCalls).toEqual([]);
    });
  }

  it("repeated outcomes for the same interaction (JustCall's disposition delivered twice, again after the transfer, and a bulk Email requested after the reset) keep the one request", async () => {
    const s = await scenario();
    const manual = await manualTask(s);
    const callId = ++callIds;

    // 1:38 PM: JustCall reports the call behind the request (Email Requested), twice (a retried delivery).
    clock(T.requestStartedAt);
    await deliverRequestCall(s, callId, T.requestStartedAt);
    clock(at("2026-12-31T18:39:00Z"));
    await deliverRequestCall(s, callId, at("2026-12-31T18:39:00Z"));
    await expectOneRequest(s, repA.id);

    // 2:15 PM: New, then the transfer; then the same call delivered once more.
    await statusToNew(s.leadId, repA, T.resetAt);
    await transferToB(s.leadId, afterReset(0.5));
    clock(afterReset(1));
    await deliverRequestCall(s, callId, afterReset(1));
    await expectOneRequest(s, repB.id);

    // An admin's bulk change puts Email requested back on the lead (a list's bulk change logs it as an outcome):
    // the request's first step is still open, so it is the same promise: no new timer, no rollback of the owner.
    clock(afterReset(2));
    as(admin);
    await bulkChangeLeadStatus([s.leadId], "email_requested");
    expect((await leadRow(s.leadId)).status).toBe("email_requested");
    await expectOneRequest(s, repB.id);

    // A person logging Email requested again without an address is refused (R05-E) and writes nothing.
    clock(afterReset(3));
    as(repB);
    await expect(changeLeadStatusReporting(s.leadId, "email_requested")).rejects.toThrow(EMAIL_REQUESTED_NEEDS_ADDRESS);
    await expect(changeLeadStatusReporting(s.leadId, "email_requested")).rejects.toBeInstanceOf(InvalidInputError);
    await expectOneRequest(s, repB.id);

    await runScheduler(T.checkAt);
    await runScheduler(T.checkAt);
    await expectOneRequest(s, repB.id);
    await expectManualTaskIntact(manual.id);

    // One call row, and the disposition counted once: the timeline has one JustCall status row for it.
    const rows = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, s.leadId));
    expect(rows.filter((r) => r.source === "justcall" && r.note?.includes("JustCall disposition 'Email Requested'"))).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "track_started")).toHaveLength(1);
    expect(fetchCalls).toEqual([]);
  });

  it("a separate genuine request can still be recorded once the first is kept: a new track, its own deadline, the first one's history intact", async () => {
    const s = await scenario();
    await statusToNew(s.leadId, repA, T.resetAt);
    await transferToB(s.leadId, afterReset(0.5));

    // 3:29 PM: B adds the address (Add email) and sends the email from the step (the fake Gmail): the promise is
    // kept, 96 minutes late; only a sent email completes it.
    clock(T.checkAt);
    as(repB);
    await addWorkingEmail(s.leadId, "riley.example@example.org");
    await sendLeadEmail(s.leadId, { subject: "The information you asked for", body: "Hi Riley, here it is." }, { step: { taskId: s.taskId, complete: true } });
    const [first] = await db().select().from(tasks).where(eq(tasks.id, s.taskId));
    expect(first.status).toBe("done");
    expect(first.dueAt.toISOString()).toBe(T.requestDueAt.toISOString());
    expect(first.completedById).toBe(repB.id);
    expect(await db().select().from(leadEmails).where(eq(leadEmails.leadId, s.leadId))).toHaveLength(1);

    // 3:40 PM: on a new call the contact asks for another email; B logs it.
    const later = at("2026-12-31T20:40:00Z");
    clock(later);
    await changeLeadStatusReporting(s.leadId, "email_requested");
    const open = await openSendSteps(s.leadId);
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(s.taskId);
    expect(open[0].ownerId).toBe(repB.id);
    expect(open[0].dueAt.toISOString()).toBe("2026-12-31T20:55:00.000Z");
    const tracks = await tracksOf(s.leadId);
    expect(tracks.map((t) => ({ kind: t.kind, status: t.status }))).toEqual([
      { kind: "email", status: "replaced" },
      { kind: "email", status: "active" },
    ]);
    // The first request's history is untouched: still done, at its own deadline.
    const [firstAgain] = await db().select().from(tasks).where(eq(tasks.id, s.taskId));
    expect({ status: firstAgain.status, dueAt: firstAgain.dueAt.toISOString() }).toEqual({ status: "done", dueAt: T.requestDueAt.toISOString() });
  });
});

describe("R01-B (second-walkthrough-runs.md): the duplicate outcome on a fresh lead", () => {
  it("a request at 1:37 PM, the same call again at 1:38 PM and after the transfer: one promise due 1:52 PM, one reminder sequence, the new owner kept; a distinct later call is its own entry", async () => {
    const f = await freshLead();
    const callId = ++callIds;

    // 1:37 PM: JustCall reports the call (Email Requested): the request starts, due 1:52 PM, for A.
    const at137 = at("2026-12-31T18:37:00Z");
    clock(at137);
    await deliverRequestCall(f, callId, at137, "18:37:00");
    const [step] = await openSendSteps(f.leadId);
    expect({ dueAt: step.dueAt.toISOString(), ownerId: step.ownerId }).toEqual({ dueAt: "2026-12-31T18:52:00.000Z", ownerId: repA.id });

    // 1:38 PM: the same interaction again (a retried delivery of the same call).
    const at138 = at("2026-12-31T18:38:00Z");
    clock(at138);
    await deliverRequestCall(f, callId, at138, "18:37:00");

    // 2:15 PM: transferred to B; 2:16 PM: the same call once more.
    await transferToB(f.leadId, T.resetAt);
    clock(afterReset(1));
    await deliverRequestCall(f, callId, afterReset(1), "18:37:00");

    // The scheduler twice.
    await runScheduler(T.checkAt);
    await runScheduler(new Date(T.checkAt.getTime() + 60_000));

    const expected = [{ id: step.id, dueAt: "2026-12-31T18:52:00.000Z", ownerId: repB.id }];
    const open = await openSendSteps(f.leadId);
    expect(open.map((t) => ({ id: t.id, dueAt: t.dueAt.toISOString(), ownerId: t.ownerId }))).toEqual(expected);
    expect((await tracksOf(f.leadId)).map((t) => ({ kind: t.kind, status: t.status }))).toEqual([{ kind: "email", status: "active" }]);
    // One reminder sequence: one step-due notification, to the current owner (no rollback to A).
    const reminders = await db().select().from(notifications).where(and(eq(notifications.taskId, step.id), eq(notifications.kind, "step_due")));
    expect(reminders.map((r) => r.userId)).toEqual([repB.id]);
    expect((await leadRow(f.leadId)).assignedRepId).toBe(repB.id);
    // The replays added nothing: one call row, one JustCall timeline entry.
    expect(await db().select({ id: calls.id }).from(calls).where(eq(calls.leadId, f.leadId))).toHaveLength(1);
    const justcallRows = async () =>
      (await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, f.leadId))).filter(
        (r) => r.source === "justcall" && r.note?.includes("JustCall disposition 'Email Requested'"),
      );
    expect(await justcallRows()).toHaveLength(1);

    // 2:20 PM: a distinct later call (another call, also Email Requested) is recorded as its own call and its own
    // timeline entry; while the first email hasn't gone it is the same promise (no new timer, owner B kept).
    const laterCall = ++callIds;
    clock(afterReset(5));
    await deliverRequestCall(f, laterCall, afterReset(5), "19:20:00");
    expect(await db().select({ id: calls.id }).from(calls).where(eq(calls.leadId, f.leadId))).toHaveLength(2);
    expect(await justcallRows()).toHaveLength(2);
    const stillOpen = await openSendSteps(f.leadId);
    expect(stillOpen.map((t) => ({ id: t.id, dueAt: t.dueAt.toISOString(), ownerId: t.ownerId }))).toEqual(expected);
    expect(fetchCalls).toEqual([]);
  });
});

describe("5C: cancellation (the supported path: an admin deletes the request's open step)", () => {
  it("is refused for a rep; an admin's delete closes it with actor and time, keeps its lateness on record, and a replay or the scheduler doesn't reopen it or credit a send", async () => {
    const s = await scenario();
    const callId = ++callIds;
    clock(T.requestStartedAt);
    await deliverRequestCall(s, callId, T.requestStartedAt);
    await statusToNew(s.leadId, repA, T.resetAt);
    await transferToB(s.leadId, afterReset(0.5));

    // Permission: the owning rep can't cancel (delete) a follow-up step; the previous owner can't even see the lead now.
    clock(T.checkAt);
    as(repB);
    await expect(deleteTask(s.taskId)).rejects.toBeInstanceOf(ForbiddenError);
    as(repA);
    await expect(deleteTask(s.taskId)).rejects.toBeInstanceOf(NotFoundError);
    await expectOneRequest(s, repB.id);

    // An admin cancels it at 3:35 PM.
    const cancelledAt = at("2026-12-31T20:35:00Z");
    clock(cancelledAt);
    as(admin);
    await deleteTask(s.taskId);
    expect(await openSendSteps(s.leadId)).toEqual([]);
    const [track] = await tracksOf(s.leadId);
    expect(track).toMatchObject({ id: s.trackId, status: "stopped" });
    expect(track.endReason).toBe("its open step was deleted by Reset Admin");
    expect(track.endedAt!.toISOString()).toBe(cancelledAt.toISOString());

    // Actor and timestamp on the timeline, with the original deadline in the words (the prior lateness).
    const history = await db().select().from(leadStatusHistory).where(and(eq(leadStatusHistory.leadId, s.leadId), eq(leadStatusHistory.kind, "task_deleted")));
    expect(history).toHaveLength(1);
    expect(history[0].changedById).toBe(admin.id);
    expect(history[0].note).toContain("Email requested: Send the email within 15 min");
    expect(history[0].note).toContain("1:53 PM ET");
    // The audit log keeps the whole step as it was: its original deadline and owner.
    const audit = await db().select().from(auditLog).where(and(eq(auditLog.targetId, s.taskId), eq(auditLog.action, "task.deleted")));
    expect(audit).toHaveLength(1);
    expect(audit[0].actorId).toBe(admin.id);
    expect(JSON.stringify(audit[0].before)).toContain("2026-12-31T18:53:00.000Z");

    // Replay the original event (JustCall's delivery of the same call) and run the scheduler twice: it stays closed.
    clock(at("2026-12-31T20:36:00Z"));
    await deliverRequestCall(s, callId, at("2026-12-31T20:36:00Z"));
    await runScheduler(at("2026-12-31T20:37:00Z"));
    await runScheduler(at("2026-12-31T20:38:00Z"));
    expect(await openSendSteps(s.leadId)).toEqual([]);
    expect((await tracksOf(s.leadId)).map((t) => t.status)).toEqual(["stopped"]);

    // Zero sent credit: no email recorded, no "email sent" on the timeline, no step completed.
    expect(await db().select().from(leadEmails).where(eq(leadEmails.leadId, s.leadId))).toEqual([]);
    const all = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, s.leadId));
    expect(all.filter((r) => r.kind === "email_sent")).toEqual([]);
    expect((await stepsOf(s.leadId)).filter((t) => t.status === "done")).toEqual([]);
    // Off every queue: B's Today and Emails due.
    as(repB);
    clock(at("2026-12-31T20:40:00Z"));
    expect(Object.values((await loadTodayWork(db(), repB, {})).sections).flat().filter((r) => r.lead.id === s.leadId)).toEqual([]);
    expect((await loadEmailsDue(db(), repB, {})).items).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });
});
