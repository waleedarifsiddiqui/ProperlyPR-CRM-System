import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  leadCampaigns,
  leadDialerCampaigns,
  leadStatusHistory,
  leadTracks,
  leads,
  notifications,
  organizations,
  outreachRemovals,
  reviewItems,
  tasks,
} from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import { EMPTY_QUERY } from "@/lib/lead-query";
import { startJustCallCall } from "@/server/click-to-call";
import { CONTACT_STOPPED_REASON } from "@/server/follow-up";
import { clearDoNotCall } from "@/server/do-not-call";
import { clearDoNotEmail } from "@/server/do-not-email";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { DoNotCallError, DoNotEmailError, ForbiddenError, NotFoundError, OutreachPausedError } from "@/server/errors";
import { setGoogleClientForTests } from "@/server/google-api";
import { importOrganizations } from "@/server/imports";
import { resetInstantlyLimits } from "@/server/instantly";
import { addLeadsToInstantlyCampaign } from "@/server/instantly-campaigns";
import { setInstantlyClientForTests } from "@/server/instantly-settings";
import { createJustCallClient, type JustCallClient } from "@/server/justcall-api";
import { exportLeadsToJustCall } from "@/server/justcall-export";
import {
  assignRep,
  bulkChangeLeadStatus,
  changeLeadStatus,
  getLead,
  listLeads,
  loadLeadDetail,
  markLeadDoNotCall,
  updateLeadWork,
} from "@/server/leads";
import { runLeadOverdueJob, runStepDueJob } from "@/server/notification-jobs";
import { loadNurture } from "@/server/nurture";
import { assertEmailAllowed, assertOutreachAllowed } from "@/server/outreach";
import { loadOutreachRemovals, setOutreachRemovalSchedulerForTests } from "@/server/outreach-removal-queue";
import { retryOutreachRemoval, runOutreachRemovals, type RunnerDeps } from "@/server/outreach-removals";
import { listReviewItems } from "@/server/review";
import { addLeadsToDialerCampaign, resetDialerCampaignCache } from "@/server/sales-dialer";
import { loadEmailsDue } from "@/server/sales-inbox";
import { searchWorkspace } from "@/server/search";
import { loadTodayWork } from "@/server/today-work";
import { runAllAiDrafts } from "@/server/ai-draft-follow-up";
import type { AiDraftClient } from "@/server/ai-draft";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { createFakeInstantly, type FakeInstantly } from "../helpers/fake-instantly";
import { createFakeJustCall } from "../helpers/fake-justcall";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Unit 8.6, section 6 of docs/done/rep-workflow-fixes.md: suppression beyond
 * the visible stopped state. The real server functions, the real follow-up
 * engine and the real workers against a seeded in-memory database, with the
 * fakes that record every request (JustCall: tests/helpers/fake-justcall.ts,
 * Instantly: tests/helpers/fake-instantly.ts, Gmail: tests/helpers/fake-google.ts).
 * Nothing reaches a real provider.
 *
 * The clock is frozen at January 1, 2027, 11:50 AM ET (the Working rules),
 * and moved back explicitly where a record needs history (PGlite's now()
 * follows the faked Date, so the database and the server agree).
 *
 * - 6A (service side of the rep walkthrough): a stopped record with an old
 *   90-day nurture instruction and a later Not interested status, made by the
 *   real engine; search, open, reassign, reload; Today, first calls, email
 *   work and Nurture, for both reps and an admin.
 * - 6B: outreach queued before an all-channel stop; the workers retried; a
 *   matching restricted destination reimported; bulk enrolment; a failed
 *   JustCall suppression sync. The fakes' request logs tell suppression
 *   updates (deletes, removals) from outreach (creates, adds, sends).
 * - 6C: an all-channel stop, the narrower stop the app has (do not email:
 *   email only) and an eligible control, each on every channel; a normal
 *   status edit never removes a stop.
 */

const FIXED_NOW = new Date("2027-01-01T16:50:00.000Z");
const DAY = 86_400_000;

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

const KEY = "test-key";
const SECRET = "test-secret";
const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let instantly: FakeInstantly;
let google: FakeGoogle;
const justcall = createFakeJustCall({ key: KEY, secret: SECRET });
let client: JustCallClient;
/** Requests the AI draft job made to the fake AI client (it must make none for a stopped lead). */
const aiDraftRequests: string[] = [];
const fakeAi: AiDraftClient = {
  createMessage: async (params) => {
    aiDraftRequests.push(JSON.stringify(params));
    return { content: [{ type: "text", text: JSON.stringify({ subject: "Hello", body: "Hi there" }) }] } as never;
  },
};

let n = 0;
/** Letters only, so the list search never reads it as a phone. */
function tag(label: string): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}v`;
}
/** A number no seeded lead has (the seed uses other area codes). */
function phone(): string {
  n++;
  return `973555${String(1000 + n).padStart(4, "0")}`;
}

/** Sets the frozen clock (the database's now() follows it). */
function at(when: Date) {
  vi.setSystemTime(when);
}

function runnerDeps(extra: Partial<RunnerDeps> = {}): RunnerDeps {
  let clock = Date.now() + 1_000;
  return {
    db: db(),
    justcall: client,
    instantly,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    log: silent,
    ...extra,
  };
}

async function makeLead(values: {
  name?: string;
  repId?: string | null;
  status?: "new" | "interested" | "not_interested" | "nurture";
  doNotCall?: boolean;
  doNotEmail?: boolean;
  phone?: string;
  email?: string;
  domain?: string;
}) {
  const name = values.name ?? tag("Stoporg");
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, domain: values.domain ?? null })
    .returning();
  const email = values.email ?? `${name.toLowerCase().replace(/\s+/g, ".")}@example.org`;
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: values.phone ?? phone(),
      workingEmail: email,
      emailAllowed: "yes",
      status: values.status ?? "new",
      doNotCall: values.doNotCall ?? false,
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name, email };
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function tracksOf(leadId: string) {
  return db().select().from(leadTracks).where(eq(leadTracks.leadId, leadId)).orderBy(desc(leadTracks.createdAt));
}

async function tasksOf(leadId: string) {
  return db().select().from(tasks).where(eq(tasks.leadId, leadId));
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

/** The lead's id appears nowhere in a list's answer. */
function mentions(result: unknown, leadId: string): boolean {
  return JSON.stringify(result).includes(leadId);
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: FIXED_NOW, shouldAdvanceTime: true });
  vi.stubEnv("AUTH_SECRET", "suppression-test-secret-0123456789abcdef");
  session.db = db();
  await seedDatabase(db(), { now: FIXED_NOW, env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  instantly = createFakeInstantly();
  setInstantlyClientForTests(() => instantly);
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  client = createJustCallClient({ apiKey: KEY, apiSecret: SECRET, baseUrl: "https://api.justcall.io", fetch: justcall.fetch, sleep: async () => {} });
  setOutreachRemovalSchedulerForTests(() => {});
  // The shared mailbox is connected, so the control's email really goes (to the fake Gmail).
  const hunza = await sharedSenderUser(db(), "admin");
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
});

afterAll(() => {
  setOutreachRemovalSchedulerForTests(null);
  setInstantlyClientForTests(null);
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

beforeEach(() => {
  at(FIXED_NOW);
  session.user = admin;
  resetInstantlyLimits();
  resetDialerCampaignCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- 6A ------------------------------------------------------------------------------------------------

describe("6A: a stopped record with an old nurture instruction and a later Not interested status", () => {
  let stopped: Awaited<ReturnType<typeof makeLead>>;
  let control: Awaited<ReturnType<typeof makeLead>>;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: FIXED_NOW, shouldAdvanceTime: true });
    session.db = db();
    stopped = await makeLead({ name: tag("Stopsixa"), repId: sehar.id, status: "interested" });
    control = await makeLead({ name: tag("Stopsixacontrol"), repId: sehar.id, status: "interested" });
    session.user = sehar;
    // About four months ago the rep logged Not interested: the engine started the 90-day nurture
    // (first check-in after 90 days) and moved the lead to Nurture. The control gets the same.
    at(new Date(FIXED_NOW.getTime() - 120 * DAY));
    await changeLeadStatus(stopped.lead.id, "not_interested", "Not now. Check in again in 90 days.");
    await changeLeadStatus(control.lead.id, "not_interested", "Not now. Check in again in 90 days.");
    // The rep also wrote the instruction into the working fields (kept as history once stopped).
    await updateLeadWork(stopped.lead.id, { nextStep: "Nurture: check in again in 90 days", dueDate: "2026-12-01" });
    // A month ago the contact asked not to be called: the all-channel stop.
    at(new Date(FIXED_NOW.getTime() - 30 * DAY));
    await markLeadDoNotCall(stopped.lead.id, "Asked us to stop contacting them.");
    // Five days ago a normal status edit put it back on Not interested.
    at(new Date(FIXED_NOW.getTime() - 5 * DAY));
    await changeLeadStatus(stopped.lead.id, "not_interested", "Still not interested.");
    at(FIXED_NOW);
    // The control's nurture check-in is due now (overdue by an hour), so it shows where work shows.
    const [open] = (await tasksOf(control.lead.id)).filter((t) => t.status === "open");
    await db().update(tasks).set({ dueAt: new Date(FIXED_NOW.getTime() - 3_600_000) }).where(eq(tasks.id, open.id));
  });

  it("the engine kept the stop, stopped the nurture with its step, and started nothing after the later Not interested", async () => {
    const row = await leadRow(stopped.lead.id);
    expect(row).toMatchObject({ status: "not_interested", doNotCall: true });
    // The old instruction stays on the record as it was (history), not as work.
    expect(row.nextStep).toBe("Nurture: check in again in 90 days");
    const tracks = await tracksOf(stopped.lead.id);
    expect(tracks.map((t) => [t.kind, t.variant, t.status])).toEqual([["nurture", "after_not_interested", "stopped"]]);
    expect(tracks[0].endReason).toBe(CONTACT_STOPPED_REASON);
    const all = await tasksOf(stopped.lead.id);
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((t) => t.status === "open")).toEqual([]);
    // The later Not interested is on the timeline, after the stop, and the stop stays.
    const history = await historyOf(stopped.lead.id);
    const later = history.find((h) => h.kind === "status_change" && h.toStatus === "not_interested" && h.note === "Still not interested.");
    const mark = history.find((h) => h.marksDoNotCall);
    expect(later).toBeTruthy();
    expect(mark).toBeTruthy();
    expect(later!.createdAt.getTime()).toBeGreaterThan(mark!.createdAt.getTime());
    // The control (no stop) has its running nurture and its open check-in.
    expect((await tracksOf(control.lead.id))[0]).toMatchObject({ kind: "nurture", status: "active" });
    expect((await tasksOf(control.lead.id)).filter((t) => t.status === "open")).toHaveLength(1);
  });

  it("search finds it for its rep; opened, it is Contact stopped with history only and nothing callable", async () => {
    session.user = sehar;
    const found = await searchWorkspace(stopped.name);
    const hit = found.leads.find((l) => l.id === stopped.lead.id);
    expect(hit).toMatchObject({ doNotCall: true, outreachBlock: "do_not_call" });

    const detail = await loadLeadDetail(db(), sehar, stopped.lead.id);
    expect(detail.contactStop).toMatchObject({ kind: "do_not_call", reason: "Asked us to stop contacting them." });
    expect(detail.contactStop!.byName).toBeTruthy();
    expect(detail.outreachBlock).toBe("do_not_call");
    expect(detail.followUp.state).not.toBe("active");
    expect(JSON.stringify(detail.followUp)).not.toContain('"state":"open"');
    expect(detail.tasks.filter((t) => t.status === "open")).toEqual([]);
    // The server refuses a call or an email anyway.
    await expect(assertOutreachAllowed(db(), stopped.lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    await expect(startJustCallCall(stopped.lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    // The email panel opens only to say why nothing can be sent.
    expect((await getEmailComposeInfo(stopped.lead.id)).blocked).toMatch(/do-not-call/);
  });

  it("reassigned by an admin and reloaded, it is still stopped for the new rep, with no work handed over", async () => {
    session.user = admin;
    await assignRep([stopped.lead.id], eman.id);
    const row = await leadRow(stopped.lead.id);
    expect(row).toMatchObject({ assignedRepId: eman.id, doNotCall: true, status: "not_interested" });
    expect((await tasksOf(stopped.lead.id)).filter((t) => t.status === "open")).toEqual([]);
    expect((await tracksOf(stopped.lead.id)).filter((t) => t.status === "active" || t.status === "paused")).toEqual([]);

    // A fresh read (the reload) for the new rep: the same stop.
    const detail = await loadLeadDetail(db(), eman, stopped.lead.id);
    expect(detail.contactStop).toMatchObject({ kind: "do_not_call" });
    expect(detail.followUp.state).not.toBe("active");
    // The old rep no longer sees it; authorised lookup still works for the new one.
    await expect(loadLeadDetail(db(), sehar, stopped.lead.id)).rejects.toBeInstanceOf(NotFoundError);
    session.user = eman;
    expect((await searchWorkspace(stopped.name)).leads.map((l) => l.id)).toContain(stopped.lead.id);
  });

  it("is on no Today section, no first-call list, no email work and no Nurture list, for either rep or an admin", async () => {
    for (const viewer of [sehar, eman, admin]) {
      const today = await loadTodayWork(db(), viewer, { now: FIXED_NOW, everyone: viewer.role === "admin" });
      expect(mentions(today, stopped.lead.id)).toBe(false);
      expect(mentions(await loadEmailsDue(db(), viewer, { now: FIXED_NOW }), stopped.lead.id)).toBe(false);
      expect(mentions(await loadNurture(db(), viewer, {}, FIXED_NOW), stopped.lead.id)).toBe(false);
      session.user = viewer;
      const firstCalls = await listLeads({ ...EMPTY_QUERY, states: ["never_called"] }, { now: FIXED_NOW });
      expect(mentions(firstCalls, stopped.lead.id)).toBe(false);
    }
    // The control is where its work is: Today and Nurture for its rep (not a vacuous check).
    const today = await loadTodayWork(db(), sehar, { now: FIXED_NOW });
    expect(mentions(today, control.lead.id)).toBe(true);
    expect(mentions(await loadNurture(db(), sehar, {}, FIXED_NOW), control.lead.id)).toBe(true);
  });

  it("the due-step and overdue jobs hold nothing back for it and announce nothing", async () => {
    const before = await db().select().from(notifications);
    await runStepDueJob({ db: db(), now: FIXED_NOW });
    await runLeadOverdueJob({ db: db(), now: FIXED_NOW });
    const after = await db().select().from(notifications);
    const fresh = after.filter((a) => !before.some((b) => b.id === a.id));
    expect(fresh.filter((f) => f.leadId === stopped.lead.id)).toEqual([]);
  });
});

// --- 6B ------------------------------------------------------------------------------------------------

describe("6B: dispatch and re-entry around an all-channel stop", () => {
  let target: Awaited<ReturnType<typeof makeLead>>;
  let control: Awaited<ReturnType<typeof makeLead>>;
  let contactId: number;
  let controlContactId: number;
  let dialerCampaignId: number;
  let campaign: { id: string; name: string };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: FIXED_NOW, shouldAdvanceTime: true });
    session.db = db();
    at(FIXED_NOW);
    session.user = admin;
    target = await makeLead({ name: tag("Stopsixb"), repId: sehar.id, status: "interested", domain: `${tag("stopb").replace(/\s/g, "")}.org` });
    control = await makeLead({ name: tag("Stopsixbcontrol"), repId: sehar.id, status: "interested" });
    // Outreach queued before the stop: exported to JustCall, in a Sales Dialer campaign and an
    // Instantly campaign, and a follow-up step (an email to send) due now.
    contactId = justcall.addContact({ first_name: "Pat", contact_number: target.lead.phone! }).id;
    controlContactId = justcall.addContact({ first_name: "Pat", contact_number: control.lead.phone! }).id;
    await db().update(leads).set({ justcallContactId: String(contactId), justcallExportedAt: new Date() }).where(eq(leads.id, target.lead.id));
    const dialer = justcall.addDialerCampaign({ name: "Stop six B dialer", agentEmails: [sehar.email, admin.email] });
    dialerCampaignId = dialer.id;
    justcall.putInDialerCampaign(dialer.id, target.lead.phone!);
    await db().insert(leadDialerCampaigns).values({
      leadId: target.lead.id,
      campaignId: String(dialer.id),
      campaignName: dialer.name,
      phone: `+1${target.lead.phone}`,
      addedById: admin.id,
    });
    const made = instantly.addCampaign("Stop six B campaign");
    campaign = { id: made.id, name: made.name };
    instantly.addLead(target.email, made.id);
    await db().insert(leadCampaigns).values({ leadId: target.lead.id, campaignId: made.id, campaignName: made.name, email: target.email, addedById: admin.id });
    session.user = sehar;
    await changeLeadStatus(target.lead.id, "email_requested", "Send the deck.");
    await changeLeadStatus(control.lead.id, "email_requested", "Send the deck.");
  });

  it("queued outreach is live before the stop (the rep can open the email, the step is open)", async () => {
    session.user = sehar;
    const info = await getEmailComposeInfo(target.lead.id);
    expect(info.blocked).toBeNull();
    expect((await tasksOf(target.lead.id)).filter((t) => t.status === "open").length).toBeGreaterThan(0);
  });

  it("after the stop, every queued item is withdrawn and retried workers contact no one; a failed JustCall sync shows and blocking holds", async () => {
    session.user = sehar;
    await markLeadDoNotCall(target.lead.id, "Asked us to stop.");
    expect((await tasksOf(target.lead.id)).filter((t) => t.status === "open")).toEqual([]);
    const queued = await db().select().from(outreachRemovals).where(eq(outreachRemovals.leadId, target.lead.id));
    expect(queued.map((r) => r.target).sort()).toEqual(["instantly", "justcall", "sales_dialer"]);

    // The JustCall suppression sync fails on every attempt.
    justcall.requests.length = 0;
    instantly.calls.length = 0;
    for (let i = 0; i < 3; i++) justcall.answerNext("DELETE", { status: 422, body: { status: "failed", message: "Contact is locked" } }, "/v2.1/contacts");
    const first = await runOutreachRemovals(runnerDeps());
    expect(first.failed).toBe(1);
    // Retrying the workers: the removal runner again, the due-step, overdue and AI draft jobs.
    aiDraftRequests.length = 0;
    await runOutreachRemovals(runnerDeps());
    await runStepDueJob({ db: db(), now: FIXED_NOW });
    await runLeadOverdueJob({ db: db(), now: FIXED_NOW });
    await runAllAiDrafts({ db: db(), now: () => FIXED_NOW, client: fakeAi, log: silent });
    expect(aiDraftRequests.filter((r) => r.includes(target.name))).toEqual([]);

    // A visible sync issue: the record (and its timeline) says the JustCall removal failed, an admin
    // has it on Review, and the lead's rep has it in the bell.
    const removals = await loadOutreachRemovals(db(), target.lead.id);
    expect(removals.justcall).toMatchObject({ status: "failed" });
    session.user = admin;
    const review = await listReviewItems({ reason: "removal_failed" });
    const item = review.groups.flatMap((g) => g.items).find((i) => i.leadId === target.lead.id);
    expect(item).toBeTruthy();
    const bell = await db()
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, sehar.id), eq(notifications.reviewItemId, item!.id)));
    expect(bell).toHaveLength(1);
    expect((await historyOf(target.lead.id)).some((h) => /^Removal from JustCall failed \(.*Contact is locked.*\)/.test(h.note ?? ""))).toBe(true);
    expect((await getLead(target.lead.id)).outreachRemovals.justcall).toMatchObject({ status: "failed" });

    // Preserved blocking: still do not call, still refused everywhere.
    expect(await leadRow(target.lead.id)).toMatchObject({ doNotCall: true });
    await expect(assertOutreachAllowed(db(), target.lead.id)).rejects.toBeInstanceOf(DoNotCallError);

    // The fakes' logs: only suppression updates about this lead, never outreach.
    const aboutPhone = justcall.requestsAbout(target.lead.phone!);
    const deletes = justcall.requests.filter((r) => r.method === "DELETE" && r.url.searchParams.get("id") === String(contactId));
    expect(deletes).toHaveLength(3);
    const dialerRemovals = justcall.requests.filter((r) => r.method === "DELETE" && r.url.pathname === "/v2.1/sales_dialer/campaigns/contact");
    expect(dialerRemovals.length).toBeGreaterThan(0);
    expect(aboutPhone.filter((r) => r.method === "POST" || r.method === "PUT")).toEqual([]);
    expect(justcall.dialerPhones(dialerCampaignId)).not.toContain(`+1${target.lead.phone}`);
    const instantlyAbout = instantly.callsAbout(target.email).map((c) => c.method);
    expect(instantlyAbout).not.toContain("addLeadToCampaign");
    expect(instantly.leads.filter((l) => l.email === target.email && l.campaignId === campaign.id)).toEqual([]);
    expect(google.sent.filter((m) => JSON.stringify(m).includes(target.email))).toEqual([]);
  });

  it("the rep's stale compose, a call, an export, a dialer add and an Instantly add are all refused; nothing goes out", async () => {
    session.user = sehar;
    const sent = google.sent.length;
    const calls = google.calls.length;
    await expect(sendLeadEmail(target.lead.id, { subject: "The deck", body: "Hi Pat,\n\nHere it is." })).rejects.toBeInstanceOf(DoNotCallError);
    expect(google.sent.length).toBe(sent);
    expect(google.calls.length).toBe(calls);
    await expect(startJustCallCall(target.lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    justcall.requests.length = 0;
    instantly.calls.length = 0;
    session.user = admin;
    const exported = await exportLeadsToJustCall([target.lead.id], {}, { client });
    expect(exported.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call" });
    const dialed = await addLeadsToDialerCampaign([target.lead.id], String(dialerCampaignId), {}, { client });
    expect(dialed.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call" });
    const enrolled = await addLeadsToInstantlyCampaign([target.lead.id], campaign.id, {}, { client: instantly });
    expect(enrolled.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call" });
    expect(justcall.requestsAbout(target.lead.phone!).filter((r) => r.method !== "GET")).toEqual([]);
    expect(instantly.callsAbout(target.email)).toEqual([]);
  });

  it("a reimport of the same organization leaves the stop on; one with its phone is paused; one with its email is not enrolled", async () => {
    session.user = admin;
    const samePhoneName = tag("Stopsixbphone");
    const sameEmailName = tag("Stopsixbemail");
    const row = (values: Partial<Record<(typeof ORGANIZATION_CSV_COLUMNS)[number], string>>) =>
      ORGANIZATION_CSV_COLUMNS.map((c) => values[c] ?? "");
    const text = toCsv(ORGANIZATION_CSV_COLUMNS, [
      // The same organization (name and domain), as a fresh file describes it: no do not call, a new status.
      row({ Organization: target.name, Domain: (await db().select().from(organizations).where(eq(organizations.id, target.org.id)))[0].domain!, Phone: target.lead.phone!, "Working email": target.email, Status: "Interested" }),
      // A new organization at the stopped lead's number.
      row({ Organization: samePhoneName, Phone: target.lead.phone!, "Working email": `${samePhoneName.replace(/\s/g, ".")}@example.org` }),
      // A new organization with the stopped lead's email address (another number).
      row({ Organization: sameEmailName, Phone: phone(), "Working email": target.email }),
    ]);
    await importOrganizations({ fileName: "reimport.csv", text });
    // Updated, not duplicated: still one organization by that name, the stop and the status untouched.
    expect(await db().select().from(organizations).where(eq(organizations.name, target.name))).toHaveLength(1);
    expect(await leadRow(target.lead.id)).toMatchObject({ doNotCall: true, status: "do_not_call" });
    const [byPhone] = await db().select({ id: leads.id }).from(leads).innerJoin(organizations, eq(leads.organizationId, organizations.id)).where(eq(organizations.name, samePhoneName));
    const [byEmail] = await db().select({ id: leads.id }).from(leads).innerJoin(organizations, eq(leads.organizationId, organizations.id)).where(eq(organizations.name, sameEmailName));
    expect(byPhone).toBeTruthy();
    expect(byEmail).toBeTruthy();
    await expect(assertOutreachAllowed(db(), byPhone.id)).rejects.toBeInstanceOf(OutreachPausedError);

    // Bulk enrolment of the stopped lead, both reimported leads and the control: only the control goes out.
    justcall.requests.length = 0;
    instantly.calls.length = 0;
    const ids = [target.lead.id, byPhone.id, byEmail.id, control.lead.id];
    const enrolled = await addLeadsToInstantlyCampaign(ids, campaign.id, {}, { client: instantly });
    const outcome = Object.fromEntries(enrolled.items.map((i) => [i.leadId, i.outcome]));
    expect(outcome).toEqual({ [target.lead.id]: "skipped", [byPhone.id]: "skipped", [byEmail.id]: "skipped", [control.lead.id]: "added" });
    const reason = Object.fromEntries(enrolled.items.map((i) => [i.leadId, i.reason]));
    expect(reason).toMatchObject({ [target.lead.id]: "do_not_call", [byPhone.id]: "paused", [byEmail.id]: "address_stopped" });
    // A direct email to the reimported address is refused the same way (the check enrolment now shares).
    await expect(sendLeadEmail(byEmail.id, { subject: "Hello", body: "Hi,\n\nA note." })).rejects.toBeInstanceOf(DoNotCallError);
    expect(google.sent.filter((m) => JSON.stringify(m).includes(target.email))).toEqual([]);
    expect(instantly.callsAbout(target.email).filter((c) => c.method === "addLeadToCampaign")).toEqual([]);
    expect(instantly.callsAbout(control.email).filter((c) => c.method === "addLeadToCampaign")).toHaveLength(1);
    // On its own it is refused before Instantly is asked anything (not even the campaign list).
    instantly.calls.length = 0;
    const alone = await addLeadsToInstantlyCampaign([byEmail.id], campaign.id, {}, { client: instantly });
    expect(alone.items).toEqual([expect.objectContaining({ leadId: byEmail.id, outcome: "skipped", reason: "address_stopped" })]);
    expect(instantly.calls).toEqual([]);

    const exported = await exportLeadsToJustCall([target.lead.id, byPhone.id, control.lead.id], {}, { client });
    const exportedOutcome = Object.fromEntries(exported.items.map((i) => [i.leadId, i.outcome]));
    expect(exportedOutcome[target.lead.id]).toBe("skipped");
    expect(exportedOutcome[byPhone.id]).toBe("skipped");
    expect(exportedOutcome[control.lead.id]).not.toBe("skipped");
    const dialed = await addLeadsToDialerCampaign([target.lead.id, byPhone.id, control.lead.id], String(dialerCampaignId), {}, { client });
    const dialedOutcome = Object.fromEntries(dialed.items.map((i) => [i.leadId, i.outcome]));
    expect(dialedOutcome[target.lead.id]).toBe("skipped");
    expect(dialedOutcome[byPhone.id]).toBe("skipped");
    expect(dialedOutcome[control.lead.id]).toBe("added");
    // JustCall heard about the stopped number only in lookups, never a create, update or campaign add;
    // the control's number was created/updated and added (outreach, allowed).
    expect(justcall.requestsAbout(target.lead.phone!).filter((r) => r.method !== "GET")).toEqual([]);
    expect(justcall.requestsAbout(control.lead.phone!).filter((r) => r.method === "POST" || r.method === "PUT").length).toBeGreaterThan(0);
    expect(justcall.dialerPhones(dialerCampaignId)).toContain(`+1${control.lead.phone}`);
    expect(justcall.dialerPhones(dialerCampaignId)).not.toContain(`+1${target.lead.phone}`);
  });

  it("an admin's Retry clears the failed sync; the lead stays blocked and no old campaign restarts", async () => {
    session.user = admin;
    const [failed] = await db()
      .select()
      .from(outreachRemovals)
      .where(and(eq(outreachRemovals.leadId, target.lead.id), eq(outreachRemovals.target, "justcall")));
    expect(failed.status).toBe("failed");
    justcall.requests.length = 0;
    await retryOutreachRemoval(failed.id);
    await runOutreachRemovals(runnerDeps());
    expect((await loadOutreachRemovals(db(), target.lead.id)).justcall).toMatchObject({ status: "done" });
    expect(justcall.requests.filter((r) => r.method === "DELETE" && r.url.searchParams.get("id") === String(contactId))).toHaveLength(1);
    expect(justcall.contacts.some((c) => c.id === contactId)).toBe(false);
    expect(justcall.contacts.some((c) => c.id === controlContactId)).toBe(true);
    const open = await db().select().from(reviewItems).where(and(eq(reviewItems.leadId, target.lead.id), eq(reviewItems.reason, "removal_failed"), isNull(reviewItems.resolvedAt)));
    expect(open).toEqual([]);
    expect(await leadRow(target.lead.id)).toMatchObject({ doNotCall: true, justcallContactId: null });
    const campaignRows = await db().select().from(leadCampaigns).where(eq(leadCampaigns.leadId, target.lead.id));
    expect(campaignRows.every((r) => r.removedAt !== null)).toBe(true);
    const dialerRows = await db().select().from(leadDialerCampaigns).where(eq(leadDialerCampaigns.leadId, target.lead.id));
    expect(dialerRows.every((r) => r.removedAt !== null)).toBe(true);
    expect(justcall.requests.filter((r) => r.method === "POST" || r.method === "PUT")).toEqual([]);
  });
});

// --- 6C ------------------------------------------------------------------------------------------------

describe("6C: each stop's channel scope, enforced on the server, and no lift by a status edit", () => {
  let allChannel: Awaited<ReturnType<typeof makeLead>>;
  let emailOnly: Awaited<ReturnType<typeof makeLead>>;
  let eligible: Awaited<ReturnType<typeof makeLead>>;
  let dialerCampaignId: number;
  let campaign: { id: string; name: string };
  const draft = { subject: "Hello", body: "Hi Pat,\n\nA quick note." };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: FIXED_NOW, shouldAdvanceTime: true });
    session.db = db();
    at(FIXED_NOW);
    allChannel = await makeLead({ name: tag("Stopsixcall"), repId: sehar.id, status: "interested" });
    emailOnly = await makeLead({ name: tag("Stopsixcemail"), repId: sehar.id, status: "interested", doNotEmail: true });
    eligible = await makeLead({ name: tag("Stopsixccontrol"), repId: sehar.id, status: "interested" });
    session.user = sehar;
    await markLeadDoNotCall(allChannel.lead.id, "Asked not to be contacted.");
    dialerCampaignId = justcall.addDialerCampaign({ name: "Stop six C dialer", agentEmails: [sehar.email, admin.email] }).id;
    const made = instantly.addCampaign("Stop six C campaign");
    campaign = { id: made.id, name: made.name };
  });

  /** Every channel, as the rep (calls, email) or an admin (bulk adds, which a rep's campaigns would limit). */
  async function tryEveryChannel(leadId: string) {
    session.user = sehar;
    const call = await startJustCallCall(leadId).then(
      () => "ok",
      (e: unknown) => (e as Error).constructor.name,
    );
    const email = await sendLeadEmail(leadId, draft).then(
      () => "ok",
      (e: unknown) => (e as Error).constructor.name,
    );
    session.user = admin;
    const exported = (await exportLeadsToJustCall([leadId], {}, { client })).items[0];
    const dialed = (await addLeadsToDialerCampaign([leadId], String(dialerCampaignId), {}, { client })).items[0];
    const enrolled = (await addLeadsToInstantlyCampaign([leadId], campaign.id, {}, { client: instantly })).items[0];
    return {
      call,
      email,
      export: exported.outcome === "skipped" ? exported.reason : "ok",
      dialer: dialed.outcome === "skipped" ? dialed.reason : "ok",
      instantly: enrolled.outcome === "skipped" ? enrolled.reason : "ok",
    };
  }

  it("all-channel stop (do not call): no call, email, export, dialer or campaign", async () => {
    const before = google.sent.length;
    expect(await tryEveryChannel(allChannel.lead.id)).toEqual({
      call: "DoNotCallError",
      email: "DoNotCallError",
      export: "do_not_call",
      dialer: "do_not_call",
      instantly: "do_not_call",
    });
    expect(google.sent.length).toBe(before);
    expect(justcall.requestsAbout(allChannel.lead.phone!).filter((r) => r.method !== "GET")).toEqual([]);
    expect(instantly.callsAbout(allChannel.email)).toEqual([]);
  });

  it("email-only stop (do not email): calls, export and the dialer are allowed; email and campaigns are refused", async () => {
    const before = google.sent.length;
    expect(await tryEveryChannel(emailOnly.lead.id)).toEqual({
      call: "ok",
      email: "DoNotEmailError",
      export: "ok",
      dialer: "ok",
      instantly: "do_not_email",
    });
    expect(google.sent.length).toBe(before);
    expect(instantly.callsAbout(emailOnly.email).filter((c) => c.method === "addLeadToCampaign")).toEqual([]);
  });

  it("eligible control: every channel goes through (the call link is made; the email, the contact and both adds reach the fakes)", async () => {
    const before = google.sent.length;
    expect(await tryEveryChannel(eligible.lead.id)).toEqual({ call: "ok", email: "ok", export: "ok", dialer: "ok", instantly: "ok" });
    expect(google.sent.length).toBe(before + 1);
    expect(justcall.dialerPhones(dialerCampaignId)).toContain(`+1${eligible.lead.phone}`);
    expect(instantly.callsAbout(eligible.email).filter((c) => c.method === "addLeadToCampaign")).toHaveLength(1);
  });

  it("a normal status edit, a bulk status change or a work edit never removes a stop; only an admin clears one", async () => {
    session.user = sehar;
    for (const status of ["new", "interested", "not_interested", "no_answer"] as const) {
      expect((await changeLeadStatus(allChannel.lead.id, status)).status).toBe(status);
      // Do not email leaves calls allowed, so its outcomes drive the follow-up as usual (Not interested moves it
      // to Nurture, where it stays); the edit is saved either way.
      expect((await changeLeadStatus(emailOnly.lead.id, status)).doNotEmail).toBe(true);
    }
    await bulkChangeLeadStatus([allChannel.lead.id, emailOnly.lead.id], "new");
    await updateLeadWork(allChannel.lead.id, { nextStep: "Call again" });
    expect(await leadRow(allChannel.lead.id)).toMatchObject({ doNotCall: true });
    expect(await leadRow(emailOnly.lead.id)).toMatchObject({ doNotEmail: true, doNotCall: false });
    await expect(assertOutreachAllowed(db(), allChannel.lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    await expect(assertEmailAllowed(db(), emailOnly.lead.id)).rejects.toBeInstanceOf(DoNotEmailError);
    // No follow-up started on the stopped lead by those outcomes.
    expect((await tracksOf(allChannel.lead.id)).filter((t) => t.status === "active" || t.status === "paused")).toEqual([]);
    expect((await tasksOf(allChannel.lead.id)).filter((t) => t.status === "open")).toEqual([]);
    // A rep can't lift either stop; the release path is an admin's, with a reason.
    await expect(clearDoNotCall(allChannel.lead.id, "They said yes")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(clearDoNotEmail(emailOnly.lead.id, "They said yes")).rejects.toBeInstanceOf(ForbiddenError);
    expect((await tryEveryChannel(allChannel.lead.id)).call).toBe("DoNotCallError");
    expect((await tryEveryChannel(emailOnly.lead.id)).email).toBe("DoNotEmailError");
    // The control's own status edit works and it stays fully workable.
    session.user = sehar;
    await changeLeadStatus(eligible.lead.id, "new");
    await expect(assertEmailAllowed(db(), eligible.lead.id)).resolves.toBeUndefined();
    const statusRows = await db()
      .select()
      .from(leadStatusHistory)
      .where(and(inArray(leadStatusHistory.leadId, [allChannel.lead.id]), eq(leadStatusHistory.kind, "status_change")));
    expect(statusRows.length).toBeGreaterThan(1);
  });
});
