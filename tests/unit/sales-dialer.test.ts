import { and, desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadDialerCampaigns, leadStatusHistory, leads, organizations, outreachRemovals, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import {
  canUseDialerCampaign,
  describeDialerAdd,
  dialerSkipText,
  NO_DIALER_CAMPAIGNS_FOR_REP,
  noDialerCampaignsText,
} from "@/lib/sales-dialer";
import type { LeadStatus } from "@/lib/status-values";
import { ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { clearDoNotCall } from "@/server/do-not-call";
import { createJustCallClient, type JustCallClient } from "@/server/justcall-api";
import { changeLeadStatus, getLead, markLeadDoNotCall } from "@/server/leads";
import { setOutreachRemovalSchedulerForTests } from "@/server/outreach-removal-queue";
import { retryOutreachRemoval, runOutreachRemovals, type RunnerDeps } from "@/server/outreach-removals";
import { updateOrganizationDetails } from "@/server/organizations";
import { listReviewItems } from "@/server/review";
import {
  addLeadsToDialerCampaign,
  dialerContactFor,
  getDialerCampaignChoices,
  resetDialerCampaignCache,
  SALES_DIALER_TIME_BUDGET_MS,
} from "@/server/sales-dialer";
import { restoreOrganization, trashOrganization } from "@/server/trash";
import { createFakeJustCall } from "../helpers/fake-justcall";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.16, "Add to Sales Dialer" (done rules docs/done/sales-dialer.md 1–6,
 * all-features.md 2 and 5): the real server functions against a seeded
 * in-memory database and a fetch-level fake JustCall
 * (tests/helpers/fake-justcall.ts) that answers the Sales Dialer endpoints
 * in the shapes seen on the live API. Nothing reaches the real JustCall.
 *
 * - Which campaigns a rep and an admin are offered (rule 2), the cache.
 * - The add: export first when not in JustCall (rule 1), the refusals on the
 *   selection and again under the lock (rule 3), already there (rule 3), the
 *   rep's campaign check, what is sent and recorded, the rate limit and the
 *   time budget (rule 6).
 * - The removal (rule 4): queued on do not call, paused and Trash only, in
 *   the same transaction as the JustCall contact's; run by 2.12's runner;
 *   failure on Review; nothing re-added on restore or clearing do not call.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);
/** Makes the selection's pre-check (`outreachBlocks`) see nothing, so only the guard under the lock is left. */
const precheck = vi.hoisted(() => ({ blind: false }));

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
vi.mock("@/server/outreach", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/outreach")>();
  return {
    ...real,
    outreachBlocks: vi.fn(async (...args: Parameters<typeof real.outreachBlocks>) =>
      precheck.blind ? new Map() : real.outreachBlocks(...args),
    ),
  };
});

const KEY = "unit-test-dialer-key";
const SECRET = "unit-test-dialer-secret";
const BASE = "https://crm.example.test";
const fake = createFakeJustCall({ key: KEY, secret: SECRET });
const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let client: JustCallClient;
let n = 0;

function tag(label = "Dialerunit"): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}q`;
}

function phone(): string {
  n++;
  return `732556${String(3000 + n).padStart(4, "0")}`;
}

async function makeLead(
  values: {
    repId?: string | null;
    status?: LeadStatus;
    doNotCall?: boolean;
    phone?: string | null;
    personName?: string | null;
    emailAllowed?: "yes" | "no" | "unknown";
    /** Already exported: a contact in the fake JustCall, linked on the lead. */
    exported?: boolean;
  } = {},
) {
  const name = tag();
  const [org] = await db().insert(organizations).values({ name, assignedRepId: values.repId ?? null }).returning();
  const number = values.phone === undefined ? phone() : values.phone;
  const contact = values.exported ? fake.addContact({ first_name: "Maria", contact_number: `+1${number}` }) : null;
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Maria Lopez Garcia" : values.personName,
      phone: number,
      workingEmail: "maria@example.org",
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
      justcallContactId: contact ? String(contact.id) : null,
      justcallExportedAt: contact ? new Date() : null,
      justcallExportedById: contact ? admin.id : null,
    })
    .returning();
  return { org, lead, name, contact };
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

async function dialerRows(leadId: string) {
  return db().select().from(leadDialerCampaigns).where(eq(leadDialerCampaigns.leadId, leadId));
}

async function removalsOf(leadId: string) {
  return db().select().from(outreachRemovals).where(eq(outreachRemovals.leadId, leadId)).orderBy(desc(outreachRemovals.createdAt));
}

const dialerRequests = () => fake.requests.filter((r) => r.url.pathname.startsWith("/v2.1/sales_dialer/"));
const dialerAdds = () => fake.requests.filter((r) => r.method === "POST" && r.url.pathname === "/v2.1/sales_dialer/campaigns/contact");
const dialerRemovals = () => fake.requests.filter((r) => r.method === "DELETE" && r.url.pathname === "/v2.1/sales_dialer/campaigns/contact");
const contactWrites = () => fake.requests.filter((r) => r.url.pathname === "/v2.1/contacts" && (r.method === "POST" || r.method === "PUT"));

async function capture<T>(work: () => Promise<T>): Promise<{ result: T; events: WorkspaceEvent[] }> {
  const events: WorkspaceEvent[] = [];
  const unsubscribe = subscribeToEvents((e) => events.push(e));
  try {
    return { result: await work(), events };
  } finally {
    unsubscribe();
  }
}

const addAs = (ids: string[], campaignId: number | string) => addLeadsToDialerCampaign(ids, String(campaignId), { baseUrl: BASE });

function runnerDeps(extra: Partial<RunnerDeps> = {}): RunnerDeps {
  let clock = Date.now() + 1_000;
  return {
    db: db(),
    justcall: client,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    log: silent,
    ...extra,
  };
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  client = createJustCallClient({ apiKey: KEY, apiSecret: SECRET, baseUrl: "https://api.justcall.io", fetch: fake.fetch, sleep: async () => {} });
});

beforeEach(async () => {
  session.user = admin;
  precheck.blind = false;
  setOutreachRemovalSchedulerForTests(() => {});
  // Anything an earlier test left queued is settled first.
  await runOutreachRemovals(runnerDeps());
  fake.reset();
  resetDialerCampaignCache();
  vi.stubEnv("JUSTCALL_API_KEY", KEY);
  vi.stubEnv("JUSTCALL_API_SECRET", SECRET);
  vi.stubGlobal("fetch", fake.fetch);
});

afterEach(() => {
  setOutreachRemovalSchedulerForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// --- Rule 2: which campaigns --------------------------------------------------------------

describe("which campaigns a person is offered (rule 2)", () => {
  it("a rep sees the active campaigns JustCall assigns to their email (any case), not others' or completed ones", async () => {
    fake.addDialerCampaign({ name: "Sehar spring", agentEmails: ["Sehar@ProperlyPR.com"] });
    fake.addDialerCampaign({ name: "Shared calls", agentEmails: ["eman@properlypr.com", "sehar@properlypr.com"] });
    fake.addDialerCampaign({ name: "Eman only", agentEmails: ["eman@properlypr.com"] });
    fake.addDialerCampaign({ name: "Sehar finished", agentEmails: ["sehar@properlypr.com"], status: "Completed" });
    session.user = sehar;
    const choices = await getDialerCampaignChoices();
    expect(choices).toMatchObject({ error: null, forAdmin: false });
    expect(choices.campaigns.map((c) => c.name)).toEqual(["Sehar spring", "Shared calls"]);
    expect(choices.campaigns[1].agentNames).toEqual(["eman", "sehar"]);
    // Only active campaigns were asked for.
    expect(dialerRequests().every((r) => r.url.searchParams.get("status") === "active")).toBe(true);
  });

  it("an admin sees every active campaign, whoever it is assigned to", async () => {
    fake.addDialerCampaign({ name: "Bravo", agentEmails: ["eman@properlypr.com"] });
    fake.addDialerCampaign({ name: "alpha", agentEmails: [] });
    fake.addDialerCampaign({ name: "Done", agentEmails: ["waleed@properlypr.com"], status: "Completed" });
    const choices = await getDialerCampaignChoices();
    expect(choices.forAdmin).toBe(true);
    expect(choices.campaigns.map((c) => c.name)).toEqual(["alpha", "Bravo"]);
  });

  it("a rep whose email matches no JustCall agent gets none, and the screen says the rule's words", async () => {
    fake.addDialerCampaign({ name: "Eman only", agentEmails: ["eman@properlypr.com"] });
    session.user = sehar;
    const choices = await getDialerCampaignChoices();
    expect(choices.campaigns).toEqual([]);
    expect(noDialerCampaignsText(choices.forAdmin)).toBe("No Sales Dialer campaigns are assigned to you in JustCall");
    expect(NO_DIALER_CAMPAIGNS_FOR_REP).toBe("No Sales Dialer campaigns are assigned to you in JustCall");
  });

  it("the matching rule on its own", () => {
    const active = { status: "Remaining", agentEmails: [" SEHAR@properlypr.com "] };
    expect(canUseDialerCampaign({ role: "rep", email: "sehar@properlypr.com" }, active)).toBe(true);
    expect(canUseDialerCampaign({ role: "rep", email: "eman@properlypr.com" }, active)).toBe(false);
    expect(canUseDialerCampaign({ role: "rep", email: "" }, { status: "Remaining", agentEmails: [""] })).toBe(false);
    expect(canUseDialerCampaign({ role: "admin", email: "waleed@properlypr.com" }, { status: "Remaining", agentEmails: [] })).toBe(true);
    expect(canUseDialerCampaign({ role: "admin", email: "waleed@properlypr.com" }, { status: "Completed", agentEmails: [] })).toBe(false);
  });

  it("reads JustCall's list at most once a minute, every page of it", async () => {
    for (let i = 0; i < 55; i++) fake.addDialerCampaign({ name: `Campaign ${String(i).padStart(2, "0")}` });
    let t = 1_000_000;
    const deps = { now: () => t };
    expect((await getDialerCampaignChoices(deps)).campaigns).toHaveLength(55);
    expect(dialerRequests().map((r) => r.url.searchParams.get("page"))).toEqual(["0", "1"]);
    t += 30_000;
    await getDialerCampaignChoices(deps);
    expect(dialerRequests()).toHaveLength(2);
    t += 31_000;
    await getDialerCampaignChoices(deps);
    expect(dialerRequests()).toHaveLength(4);
  });

  it("says why when JustCall isn't set up or refuses the key", async () => {
    vi.stubEnv("JUSTCALL_API_KEY", "");
    expect((await getDialerCampaignChoices()).error).toMatch(/not set up/);
    vi.stubEnv("JUSTCALL_API_KEY", KEY);
    vi.stubEnv("JUSTCALL_API_SECRET", "wrong");
    const refused = await getDialerCampaignChoices();
    expect(refused.campaigns).toEqual([]);
    expect(refused.error).toContain("JUSTCALL_API_KEY");
    expect(JSON.stringify(refused)).not.toContain(KEY);
  });
});

// --- Rule 1: the add -----------------------------------------------------------------------

describe("adding a lead to a campaign (rule 1)", () => {
  it("a lead not in JustCall is exported first, then its number is added; both are on the timeline and the record", async () => {
    const campaign = fake.addDialerCampaign({ name: "Spring calls" });
    const { lead, name } = await makeLead({ repId: sehar.id });
    const { result, events } = await capture(() => addAs([lead.id], campaign.id));
    expect(result).toMatchObject({ added: 1, already: 0, skipped: 0, exported: 1, stopped: null, campaignName: "Spring calls" });
    expect(result.items).toEqual([{ leadId: lead.id, organizationName: name, outcome: "added", reason: null, message: null, exported: true }]);

    // The export ran as Export does (a contact created), then the add.
    const contactCreate = fake.requests.findIndex((r) => r.method === "POST" && r.url.pathname === "/v2.1/contacts");
    const add = fake.requests.findIndex((r) => r.method === "POST" && r.url.pathname === "/v2.1/sales_dialer/campaigns/contact");
    expect(contactCreate).toBeGreaterThanOrEqual(0);
    expect(add).toBeGreaterThan(contactCreate);
    expect(fake.dialerPhones(campaign.id)).toEqual([`+1${lead.phone}`]);
    expect(await leadRow(lead.id)).toMatchObject({ justcallExportedById: admin.id, status: "interested", assignedRepId: sehar.id });

    const [row] = await dialerRows(lead.id);
    expect(row).toMatchObject({ campaignId: String(campaign.id), campaignName: "Spring calls", phone: `+1${lead.phone}`, addedById: admin.id, removedAt: null });
    expect(row.dialerContactId).toBe(String(fake.dialerContacts[0].id));

    const history = await historyOf(lead.id);
    expect(history.map((h) => h.kind).slice(0, 2)).toEqual(["dialer_campaign_added", "justcall_export"]);
    expect(history[0]).toMatchObject({ note: "Added to Sales Dialer campaign “Spring calls”", changedById: admin.id, source: "manual" });

    const detail = await getLead(lead.id);
    expect(detail.dialerCampaigns).toEqual([
      { campaignId: String(campaign.id), campaignName: "Spring calls", addedAt: row.addedAt.toISOString(), addedByName: expect.any(String) },
    ]);
    expect(detail.justcallExportedAt).not.toBeNull();
    // Open screens hear about both changes.
    expect(events.filter((e) => e.type === "lead.changed").map((e) => (e as { change: { kind: string } }).change.kind)).toEqual([
      "justcall_export",
      "dialer_campaign_added",
    ]);
    expect(result.leads.map((l) => l.id)).toEqual([lead.id]);
  });

  it("a lead already in JustCall isn't exported again: only the Sales Dialer is asked", async () => {
    const campaign = fake.addDialerCampaign({ name: "Already exported" });
    const { lead } = await makeLead({ exported: true });
    const result = await addAs([lead.id], campaign.id);
    expect(result.items[0]).toMatchObject({ outcome: "added", exported: false });
    expect(result.exported).toBe(0);
    expect(contactWrites()).toHaveLength(0);
    expect(fake.requests.every((r) => r.url.pathname.startsWith("/v2.1/sales_dialer/"))).toBe(true);
  });

  it("sends the number, the person with the organization, and the email (none when Email allowed is No); nothing else", async () => {
    const campaign = fake.addDialerCampaign({ name: "What is sent" });
    const { lead, name } = await makeLead({ exported: true });
    const noEmail = await makeLead({ exported: true, personName: null, emailAllowed: "no" });
    await addAs([lead.id, noEmail.lead.id], campaign.id);
    const [first, second] = dialerAdds();
    expect(first.body).toEqual({ campaign_id: campaign.id, phone_number: `+1${lead.phone}`, name: `Maria Lopez Garcia (${name})`, email: "maria@example.org" });
    expect(second.body).toEqual({ campaign_id: campaign.id, phone_number: `+1${noEmail.lead.phone}`, name: noEmail.name });
    expect(dialerContactFor({ organizationName: "  Acme\n Foundation ", personName: " Ana  Ruiz ", workingEmail: null, emailAllowed: "unknown" })).toEqual({
      name: "Ana Ruiz (Acme Foundation)",
      email: "",
    });
    // The 'already there?' question is asked with the +1 number, across every campaign status.
    const asked = dialerRequests().find((r) => r.url.searchParams.has("contact_number"))!;
    expect(asked.url.searchParams.get("contact_number")).toBe(`+1${lead.phone}`);
    expect(asked.url.searchParams.get("status")).toBe("all");
  });

  it("a number already in the campaign is reported as already there and not added twice", async () => {
    const campaign = fake.addDialerCampaign({ name: "By hand" });
    const { lead } = await makeLead({ exported: true });
    fake.putInDialerCampaign(campaign.id, lead.phone!);
    const first = await addAs([lead.id], campaign.id);
    expect(first.items[0]).toMatchObject({ outcome: "already" });
    expect(describeDialerAdd(first)).toBe("1 already in “By hand”.");
    expect(dialerAdds()).toHaveLength(0);
    // The CRM shows it from now on, saying it found it there.
    expect((await dialerRows(lead.id))[0]).toMatchObject({ dialerContactId: null, removedAt: null });
    expect((await historyOf(lead.id))[0].note).toMatch(/^Found in Sales Dialer campaign “By hand”\n/);

    // Again: nothing sent, nothing written.
    const before = (await historyOf(lead.id)).length;
    const again = await addAs([lead.id], campaign.id);
    expect(again.items[0]).toMatchObject({ outcome: "already" });
    expect(dialerAdds()).toHaveLength(0);
    expect(await historyOf(lead.id)).toHaveLength(before);
    expect(await dialerRows(lead.id)).toHaveLength(1);
  });

  it("added by the CRM, then taken out in JustCall by hand: adding again puts it back and refreshes the row", async () => {
    const campaign = fake.addDialerCampaign({ name: "Taken out" });
    const { lead } = await makeLead({ exported: true });
    await addAs([lead.id], campaign.id);
    campaign.contactIds.length = 0;
    const again = await addAs([lead.id], campaign.id);
    expect(again.items[0]).toMatchObject({ outcome: "added" });
    expect(dialerAdds()).toHaveLength(2);
    expect(await dialerRows(lead.id)).toHaveLength(1);
  });

  it("words the result for the screens", () => {
    expect(describeDialerAdd({ added: 2, already: 1, skipped: 1, campaignName: "C" })).toBe("Added 2 to “C”, 1 already there, skipped 1.");
    expect(describeDialerAdd({ added: 0, already: 0, skipped: 3, campaignName: null })).toBe("Nothing was added to the campaign: skipped 3.");
    expect(dialerSkipText({ reason: "justcall_error", message: "JustCall refused it (HTTP 400)." })).toBe("JustCall error: JustCall refused it (HTTP 400).");
    expect(dialerSkipText({ reason: "do_not_call", message: null })).toBe("Do not call: never added to the Sales Dialer");
  });
});

// --- Rule 3: refusals ----------------------------------------------------------------------

describe("refusals: do not call, paused, Trash, no phone (rule 3, all-features 2 and 5)", () => {
  it("never adds or exports them, even when selected, and lists each with its reason", async () => {
    const campaign = fake.addDialerCampaign({ name: "Refusals" });
    const good = await makeLead();
    const dnc = await makeLead({ status: "do_not_call" });
    const flagged = await makeLead({ exported: true, status: "interested", doNotCall: true });
    const paused = await makeLead({ exported: true });
    await db().insert(reviewItems).values({ leadId: paused.lead.id, organizationId: paused.org.id, reason: "dnc_phone", details: {} });
    const trashed = await makeLead({ exported: true });
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, trashed.org.id));
    const noPhone = await makeLead({ phone: null });

    const result = await addAs([dnc.lead.id, good.lead.id, flagged.lead.id, paused.lead.id, trashed.lead.id, noPhone.lead.id], campaign.id);
    expect(result.items.map((i) => [i.leadId, i.outcome, i.reason])).toEqual([
      [dnc.lead.id, "skipped", "do_not_call"],
      [good.lead.id, "added", null],
      [flagged.lead.id, "skipped", "do_not_call"],
      [paused.lead.id, "skipped", "paused"],
      [trashed.lead.id, "skipped", "trashed"],
      [noPhone.lead.id, "skipped", "no_phone"],
    ]);
    for (const refused of [dnc, flagged, paused, trashed]) {
      expect(fake.requestsAbout(refused.lead.phone!)).toHaveLength(0);
      expect(await dialerRows(refused.lead.id)).toHaveLength(0);
    }
    expect(await leadRow(dnc.lead.id)).toMatchObject({ justcallContactId: null });
    expect(fake.dialerPhones(campaign.id)).toEqual([`+1${good.lead.phone}`]);
  });

  it("the guard under the lead's lock still refuses when the selection's pre-check is stale", async () => {
    const campaign = fake.addDialerCampaign({ name: "Stale" });
    precheck.blind = true;
    // Already in JustCall (so only the add's own lock is in play) and not.
    const dnc = await makeLead({ exported: true, doNotCall: true });
    const dncNotExported = await makeLead({ doNotCall: true });
    const paused = await makeLead({ exported: true });
    await db().insert(reviewItems).values({ leadId: paused.lead.id, organizationId: paused.org.id, reason: "dnc_phone", details: {} });
    const result = await addAs([dnc.lead.id, dncNotExported.lead.id, paused.lead.id], campaign.id);
    expect(result.items.map((i) => i.reason)).toEqual(["do_not_call", "do_not_call", "paused"]);
    // Only the campaign list was read; nothing about the three leads was asked or sent.
    expect(dialerRequests().map((r) => `${r.method} ${r.url.pathname}?${[...r.url.searchParams.keys()].sort().join("&")}`)).toEqual([
      "GET /v2.1/sales_dialer/campaigns?page&per_page&status",
    ]);
    for (const refused of [dnc, dncNotExported, paused]) expect(fake.requestsAbout(refused.lead.phone!)).toHaveLength(0);
    expect(contactWrites()).toHaveLength(0);
  });

  it("a lead moved to Trash after it was selected is listed as in Trash, with its name, and nothing is sent", async () => {
    const campaign = fake.addDialerCampaign({ name: "Trashed meanwhile" });
    const { org, lead, name } = await makeLead();
    // The organization goes to Trash just before the export takes the lead's lock.
    const trashing: JustCallClient = {
      ...client,
      ready: async () => {
        await client.ready();
        await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, org.id));
      },
    };
    const result = await addLeadsToDialerCampaign([lead.id], String(campaign.id), { baseUrl: BASE }, { client: trashing });
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "trashed", organizationName: name, exported: false });
    expect(fake.requestsAbout(lead.phone!)).toHaveLength(0);
  });

  it("a lead marked do not call after its export but before its add is exported, and never added", async () => {
    const campaign = fake.addDialerCampaign({ name: "Between" });
    const { lead } = await makeLead();
    // The mark lands after the export's commit, just before the add takes the lock
    // (`ready()` is the rate-limit wait the add does outside any transaction).
    const marking: JustCallClient = {
      ...client,
      ready: async () => {
        await client.ready();
        if (contactWrites().length) await db().update(leads).set({ doNotCall: true }).where(eq(leads.id, lead.id));
      },
    };
    const result = await addLeadsToDialerCampaign([lead.id], String(campaign.id), { baseUrl: BASE }, { client: marking });
    expect(contactWrites()).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call", exported: true });
    expect(dialerAdds()).toHaveLength(0);
    expect(await dialerRows(lead.id)).toHaveLength(0);
  });
});

// --- Who and which campaign ----------------------------------------------------------------

describe("who may add, and to which campaign", () => {
  it("a rep adds their own and unassigned leads to their campaign; another rep's is skipped without its name", async () => {
    const campaign = fake.addDialerCampaign({ name: "Sehar's", agentEmails: ["sehar@properlypr.com"] });
    const own = await makeLead({ repId: sehar.id, exported: true });
    const unassigned = await makeLead({ exported: true });
    const other = await makeLead({ repId: eman.id, exported: true });
    session.user = sehar;
    const result = await addAs([own.lead.id, unassigned.lead.id, other.lead.id], campaign.id);
    expect(result.items.map((i) => [i.outcome, i.reason, i.organizationName])).toEqual([
      ["added", null, own.name],
      ["added", null, unassigned.name],
      ["skipped", "not_visible", null],
    ]);
    expect(fake.requestsAbout(other.lead.phone!)).toHaveLength(0);
    // Adding never assigns the lead.
    expect(await leadRow(unassigned.lead.id)).toMatchObject({ assignedRepId: null });
  });

  it("a rep naming a campaign JustCall doesn't assign them is refused before anything about a lead is sent", async () => {
    const campaign = fake.addDialerCampaign({ name: "Eman's", agentEmails: ["eman@properlypr.com"] });
    const { lead } = await makeLead({ repId: sehar.id, exported: true });
    session.user = sehar;
    await expect(addAs([lead.id], campaign.id)).rejects.toThrow(ForbiddenError);
    await expect(addAs([lead.id], campaign.id)).rejects.toThrow("That Sales Dialer campaign isn't assigned to you in JustCall.");
    expect(fake.requestsAbout(lead.phone!)).toHaveLength(0);
    expect(await dialerRows(lead.id)).toHaveLength(0);
  });

  it("a campaign that is completed or not there is refused, for admins too", async () => {
    const done = fake.addDialerCampaign({ name: "Completed", status: "Completed" });
    const { lead } = await makeLead({ exported: true });
    await expect(addAs([lead.id], done.id)).rejects.toThrow(NotFoundError);
    await expect(addAs([lead.id], 99999999)).rejects.toThrow(NotFoundError);
    expect(fake.requestsAbout(lead.phone!)).toHaveLength(0);
  });

  it("a campaign made a moment ago is found though the list was cached", async () => {
    fake.addDialerCampaign({ name: "Old" });
    await getDialerCampaignChoices();
    const fresh = fake.addDialerCampaign({ name: "New" });
    const { lead } = await makeLead({ exported: true });
    expect((await addAs([lead.id], fresh.id)).items[0].outcome).toBe("added");
  });

  it("refuses an empty selection, one over the cap, a malformed campaign, and works only when JustCall is set up", async () => {
    const campaign = fake.addDialerCampaign({ name: "Limits" });
    await expect(addAs([], campaign.id)).rejects.toThrow(InvalidInputError);
    const many = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    await expect(addAs(many, campaign.id)).rejects.toThrow(/You selected 201 leads/);
    await expect(addAs(["x"], "12; drop")).rejects.toThrow(InvalidInputError);
    vi.stubEnv("JUSTCALL_API_SECRET", "");
    await expect(addAs(["x"], campaign.id)).rejects.toThrow(NotConfiguredError);
    session.user = null;
    await expect(addAs(["x"], campaign.id)).rejects.toThrow(/sign-in/);
  });
});

// --- Rule 6: bulk and limits ---------------------------------------------------------------

describe("bulk and limits (rule 6)", () => {
  it("a lead JustCall refuses is skipped with its message, nothing stored for it, and the rest go on", async () => {
    const campaign = fake.addDialerCampaign({ name: "One refused" });
    const [a, b] = [await makeLead({ exported: true }), await makeLead({ exported: true })];
    fake.answerNext("POST", { status: 400, body: { status: "failed", message: "Invalid phone number" } });
    const result = await addAs([a.lead.id, b.lead.id], campaign.id);
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "justcall_error" });
    expect(result.items[0].message).toContain("Invalid phone number");
    expect(result.items[1]).toMatchObject({ outcome: "added" });
    expect(result.stopped).toBeNull();
    expect(await dialerRows(a.lead.id)).toHaveLength(0);
    expect((await historyOf(a.lead.id)).filter((h) => h.kind === "dialer_campaign_added")).toHaveLength(0);
  });

  it("an export JustCall refuses is reported as such, and that lead isn't added", async () => {
    const campaign = fake.addDialerCampaign({ name: "Export refused" });
    const { lead } = await makeLead();
    fake.answerNext("POST", { status: 400, body: { status: "failed", message: "first_name is required" } });
    const result = await addAs([lead.id], campaign.id);
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "justcall_error", exported: false });
    expect(result.items[0].message).toMatch(/^Not sent to JustCall first: .*first_name is required/);
    expect(dialerAdds()).toHaveLength(0);
  });

  it("JustCall's rate limit stops the run: the rest are listed as not added, in the Sales Dialer's words", async () => {
    const campaign = fake.addDialerCampaign({ name: "Rate limited" });
    const leadsToAdd = [await makeLead({ exported: true }), await makeLead({ exported: true }), await makeLead({ exported: true })];
    await getDialerCampaignChoices(); // the campaign list is cached, so the next GET is the lead's own
    fake.answerNext("GET", {
      status: 429,
      body: { status: "failed", message: "Too Many Requests" },
      headers: { "x-rate-limit-remaining": "0", "x-rate-limit-reset": "1200", "x-rate-limit-burst-remaining": "40" },
    });
    const result = await addAs(
      leadsToAdd.map((l) => l.lead.id),
      campaign.id,
    );
    expect(result.items.map((i) => i.reason)).toEqual(["justcall_error", "not_sent", "not_sent"]);
    expect(result.stopped).toMatch(/hourly API limit .* so adding to the Sales Dialer stopped/);
    expect(result.items[2].message).toBe(result.stopped);
    expect(dialerAdds()).toHaveLength(0);
  });

  it("a refused key stops the run and never shows the key", async () => {
    const campaign = fake.addDialerCampaign({ name: "Bad key" });
    await getDialerCampaignChoices();
    const [a, b] = [await makeLead({ exported: true }), await makeLead({ exported: true })];
    fake.answerNext("GET", { status: 401, body: { status: "failed", message: "Unauthorized" } });
    const result = await addAs([a.lead.id, b.lead.id], campaign.id);
    expect(result.items.map((i) => i.reason)).toEqual(["justcall_error", "not_sent"]);
    expect(result.stopped).toContain("JUSTCALL_API_KEY");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("stops when the two-minute budget is spent, listing the leads not reached", async () => {
    const campaign = fake.addDialerCampaign({ name: "Budget" });
    const [a, b, c] = [await makeLead({ exported: true }), await makeLead({ exported: true }), await makeLead({ exported: true })];
    let t = 0;
    const result = await addLeadsToDialerCampaign([a.lead.id, b.lead.id, c.lead.id], String(campaign.id), { baseUrl: BASE }, {
      now: () => (t += SALES_DIALER_TIME_BUDGET_MS * 0.4),
    });
    expect(result.items.map((i) => i.outcome)).toEqual(["added", "skipped", "skipped"]);
    expect(result.items[1]).toMatchObject({ reason: "not_sent" });
    expect(result.stopped).toMatch(/stopped after 2 minutes/);
  });
});

// --- Rule 4: removal -----------------------------------------------------------------------

async function addedLead(campaignName: string, values: Parameters<typeof makeLead>[0] = {}) {
  const campaign = fake.addDialerCampaign({ name: campaignName });
  const made = await makeLead({ exported: true, ...values });
  const result = await addAs([made.lead.id], campaign.id);
  expect(result.items[0].outcome).toBe("added");
  fake.requests.length = 0;
  return { ...made, campaign };
}

describe("leaving the Sales Dialer (rule 4)", () => {
  it("marking it do not call queues the campaign removal with the contact's, and the runner takes it out", async () => {
    const { lead, campaign } = await addedLead("Leaving on DNC");
    await markLeadDoNotCall(lead.id, "Asked us to stop");
    const queued = await removalsOf(lead.id);
    expect(queued.map((r) => [r.target, r.reason, r.status]).sort()).toEqual([
      ["justcall", "do_not_call", "queued"],
      ["sales_dialer", "do_not_call", "queued"],
    ]);
    // Same transaction as the mark: the same moment.
    expect(new Set(queued.map((r) => r.createdAt.toISOString())).size).toBe(1);
    expect(fake.requests).toHaveLength(0);

    await runOutreachRemovals(runnerDeps());
    const removal = dialerRemovals();
    expect(removal).toHaveLength(1);
    expect(Object.fromEntries(removal[0].url.searchParams)).toEqual({
      campaign_id: String(campaign.id),
      contact_id: (await dialerRows(lead.id))[0].dialerContactId,
    });
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
    // The campaign is asked before the contact is deleted.
    const contactDelete = fake.requests.findIndex((r) => r.method === "DELETE" && r.url.pathname === "/v2.1/contacts");
    expect(fake.requests.indexOf(removal[0])).toBeLessThan(contactDelete);

    expect((await dialerRows(lead.id))[0]).toMatchObject({ removedReason: "do_not_call" });
    expect((await dialerRows(lead.id))[0].removedAt).not.toBeNull();
    const history = await historyOf(lead.id);
    const row = history.find((h) => h.kind === "dialer_campaign_removed")!;
    expect(row).toMatchObject({ note: "Removed from Sales Dialer campaign “Leaving on DNC”: marked do not call.", source: "crm", changedById: null });
    expect((await removalsOf(lead.id)).find((r) => r.target === "sales_dialer")).toMatchObject({ status: "done" });
    const detail = await getLead(lead.id);
    expect(detail.dialerCampaigns).toEqual([]);
    expect(detail.outreachRemovals.sales_dialer).toMatchObject({ status: "done", reason: "do_not_call", campaigns: ["Leaving on DNC"] });
    // Do not call stays.
    expect(await leadRow(lead.id)).toMatchObject({ doNotCall: true });
  });

  it("moving it to Trash removes it as trashed; restoring it doesn't add it again", async () => {
    const { org, lead, campaign } = await addedLead("Leaving on Trash");
    await trashOrganization(org.id);
    expect((await removalsOf(lead.id)).find((r) => r.target === "sales_dialer")).toMatchObject({ reason: "trashed" });
    await runOutreachRemovals(runnerDeps());
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
    expect((await historyOf(lead.id)).find((h) => h.kind === "dialer_campaign_removed")?.note).toBe(
      "Removed from Sales Dialer campaign “Leaving on Trash”: moved to Trash.",
    );
    fake.requests.length = 0;
    await restoreOrganization(org.id);
    await runOutreachRemovals(runnerDeps());
    expect(dialerAdds()).toHaveLength(0);
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
    expect((await getLead(lead.id)).dialerCampaigns).toEqual([]);
  });

  it("paused by another lead's do-not-call mark on the same phone: removed as paused", async () => {
    const number = phone();
    const { lead, campaign } = await addedLead("Leaving on pause", { phone: number, repId: sehar.id });
    const marked = await makeLead({ phone: number, repId: eman.id });
    await markLeadDoNotCall(marked.lead.id);
    expect((await removalsOf(lead.id)).find((r) => r.target === "sales_dialer")).toMatchObject({ reason: "paused" });
    await runOutreachRemovals(runnerDeps());
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
  });

  it("no other change takes it out: statuses, do not email, Email allowed No", async () => {
    const { org, lead, campaign } = await addedLead("Staying");
    for (const status of ["not_interested", "meeting_booked", "no_answer", "new"] as const) await changeLeadStatus(lead.id, status);
    await updateOrganizationDetails(org.id, { emailAllowed: "no" });
    await db().update(leads).set({ doNotEmail: true }).where(eq(leads.id, lead.id));
    expect((await removalsOf(lead.id)).filter((r) => r.target === "sales_dialer")).toHaveLength(0);
    await runOutreachRemovals(runnerDeps());
    expect(dialerRemovals()).toHaveLength(0);
    expect(fake.dialerPhones(campaign.id)).toEqual([`+1${lead.phone}`]);
    expect((await getLead(lead.id)).dialerCampaigns).toHaveLength(1);
  });

  it("clearing do not call afterwards doesn't add it again", async () => {
    const { lead, campaign } = await addedLead("Cleared later");
    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(runnerDeps());
    fake.requests.length = 0;
    await clearDoNotCall(lead.id, "Asked to be called again");
    await runOutreachRemovals(runnerDeps());
    expect(dialerAdds()).toHaveLength(0);
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
  });

  it("a removal JustCall keeps refusing fails after its retries, shows on the lead and on Review; Retry takes it out", async () => {
    const { lead, campaign } = await addedLead("Refusing");
    await markLeadDoNotCall(lead.id);
    for (let i = 0; i < 3; i++) {
      fake.answerNext("DELETE", { status: 422, body: { status: "failed", message: "Contact can't be removed right now" } }, "/v2.1/sales_dialer/campaigns/contact");
    }
    await runOutreachRemovals(runnerDeps());
    // The JustCall contact's own removal isn't held up by it.
    expect((await removalsOf(lead.id)).find((r) => r.target === "justcall")).toMatchObject({ status: "done" });
    const failed = (await removalsOf(lead.id)).find((r) => r.target === "sales_dialer")!;
    expect(failed).toMatchObject({ status: "failed", attempts: 3 });
    expect(failed.lastError).toContain("Contact can't be removed right now");
    expect(fake.dialerPhones(campaign.id)).toEqual([`+1${lead.phone}`]);
    expect((await dialerRows(lead.id))[0].removedAt).toBeNull();
    expect((await historyOf(lead.id)).find((h) => h.kind === "outreach_removed" && h.note?.startsWith("Removal from the Sales Dialer campaigns failed"))).toBeTruthy();
    const items = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, lead.id), eq(reviewItems.reason, "removal_failed")));
    expect(items).toHaveLength(1);
    expect(items[0].details).toMatchObject({ target: "sales_dialer" });
    expect(String((items[0].details as { note: string }).note)).toContain("its Sales Dialer campaigns");
    // On Review, for the admin.
    const review = await listReviewItems({ reason: "removal_failed" });
    expect(review.groups.flatMap((g) => g.items).some((i) => i.leadId === lead.id && i.details.target === "sales_dialer")).toBe(true);
    expect((await getLead(lead.id)).outreachRemovals.sales_dialer).toMatchObject({ status: "failed" });

    await retryOutreachRemoval(failed.id);
    await runOutreachRemovals(runnerDeps());
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
    expect((await removalsOf(lead.id)).find((r) => r.id === failed.id)).toMatchObject({ status: "done" });
    const [item] = await db().select().from(reviewItems).where(eq(reviewItems.id, items[0].id));
    expect(item.resolvedAt).not.toBeNull();
  });

  it("a number JustCall no longer has in the campaign counts as removed", async () => {
    const { lead, campaign } = await addedLead("Gone by hand");
    campaign.contactIds.length = 0;
    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(runnerDeps());
    // By the contact id, then by the number, then settled.
    expect(dialerRemovals().map((r) => [...r.url.searchParams.keys()].sort().join(","))).toEqual(["campaign_id,contact_id", "campaign_id,phone_number"]);
    expect((await removalsOf(lead.id)).find((r) => r.target === "sales_dialer")).toMatchObject({ status: "done" });
    expect((await dialerRows(lead.id))[0].removedAt).not.toBeNull();
  });

  it("another lead with the same number still being called in the same campaign keeps the number there", async () => {
    const number = phone();
    const campaign = fake.addDialerCampaign({ name: "Shared number" });
    const a = await makeLead({ exported: true, phone: number });
    const b = await makeLead({ exported: true, phone: number });
    await addAs([a.lead.id, b.lead.id], campaign.id);
    fake.requests.length = 0;
    await trashOrganization(a.org.id);
    await runOutreachRemovals(runnerDeps());
    expect(dialerRemovals()).toHaveLength(0);
    expect(fake.dialerPhones(campaign.id)).toEqual([`+1${number}`]);
    expect((await dialerRows(a.lead.id))[0].removedAt).not.toBeNull();
    expect((await dialerRows(b.lead.id))[0].removedAt).toBeNull();
    expect((await historyOf(a.lead.id)).find((h) => h.kind === "dialer_campaign_removed")?.note).toContain(
      `The number was left in the campaign, because “${b.name}” has the same number there`,
    );
  });

  it("the client never asks JustCall to remove without naming a contact (no remove_all)", async () => {
    await expect(client.removeFromDialerCampaign({ campaignId: "123", contactId: null, phone: "" })).rejects.toThrow(/isn't valid/);
    await expect(client.removeFromDialerCampaign({ campaignId: "abc", contactId: "5", phone: "+16095550100" })).rejects.toThrow(/isn't valid/);
    expect(fake.requests).toHaveLength(0);
    const campaign = fake.addDialerCampaign({ name: "Query check" });
    fake.putInDialerCampaign(campaign.id, "6095550100");
    await client.removeFromDialerCampaign({ campaignId: String(campaign.id), contactId: null, phone: "+16095550100" });
    expect(fake.requests.every((r) => !r.url.searchParams.has("remove_all"))).toBe(true);
    // By number: as JustCall's reference writes it, the country code and no "+".
    expect(fake.requests.map((r) => r.url.searchParams.get("phone_number"))).toEqual(["16095550100"]);
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
  });

  it("a lead whose phone was edited and that was added again leaves with both numbers", async () => {
    const { org, lead, campaign } = await addedLead("Phone edited");
    const oldPhone = `+1${lead.phone}`;
    const newDigits = phone();
    await updateOrganizationDetails(org.id, { phone: newDigits });
    expect((await leadRow(lead.id)).phone).toBe(newDigits);
    // The old number stays in the campaign until the lead leaves; adding again puts the new one in too.
    const again = await addAs([lead.id], campaign.id);
    expect(again.items[0]).toMatchObject({ outcome: "added" });
    expect(fake.dialerPhones(campaign.id).sort()).toEqual([oldPhone, `+1${newDigits}`].sort());
    const rows = await dialerRows(lead.id);
    expect(rows.map((r) => r.phone).sort()).toEqual([oldPhone, `+1${newDigits}`].sort());
    // The record shows the campaign once.
    expect((await getLead(lead.id)).dialerCampaigns.map((c) => c.campaignName)).toEqual(["Phone edited"]);
    // Pressing again for the new number: already there.
    expect((await addAs([lead.id], campaign.id)).items[0]).toMatchObject({ outcome: "already" });

    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(runnerDeps());
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
    expect(dialerRemovals()).toHaveLength(2);
    expect((await dialerRows(lead.id)).every((r) => r.removedAt !== null)).toBe(true);
    const removed = (await historyOf(lead.id)).filter((h) => h.kind === "dialer_campaign_removed");
    expect(removed.map((h) => h.note)).toEqual(["Removed from Sales Dialer campaign “Phone edited”: marked do not call."]);
  });
});
