import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { instantlyCampaignReps, leadCampaigns, leadStatusHistory, leads, organizations, reviewItems, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { canSeeCampaign, describeInstantlyAdd, instantlySkipText, INSTANTLY_ADD_LIMIT, noCampaignsText } from "@/lib/instantly-campaigns";
import type { LeadStatus } from "@/lib/status-values";
import { addToInstantlyCampaignAction } from "@/app/actions/instantly";
import { ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { handleInstantlyWebhook, resetInstantlyLimits } from "@/server/instantly";
import { InstantlyApiError } from "@/server/instantly-api";
import {
  addLeadsToInstantlyCampaign,
  getCampaignAssignments,
  getCampaignChoices,
  INSTANTLY_ADD_TIME_BUDGET_MS,
  instantlyLeadFor,
  setCampaignReps,
} from "@/server/instantly-campaigns";
import { connectInstantlyWebhooks, setInstantlyClientForTests } from "@/server/instantly-settings";
import { getLead } from "@/server/leads";
import { createFakeInstantly, type FakeInstantly } from "../helpers/fake-instantly";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.8: Instantly campaigns (docs/done/instantly.md rules 1, 4, 6 and 7;
 * all-features.md 2 and 5). The real server functions against a seeded
 * in-memory database, with an in-memory Instantly
 * (tests/helpers/fake-instantly.ts) that records every call. `fetch` is
 * stubbed to fail, so nothing reaches the real Instantly.
 *
 * The heart of it is rule 1 with all-features 2 and 5: a do-not-call, paused,
 * do-not-email or Email-allowed-No lead, and a lead whose address unsubscribed
 * on another lead, is refused on the server and Instantly is asked nothing
 * about it, whatever the screen showed, also when the selection's pre-check
 * is stale (the guard under the lead's lock).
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

const BASE = "https://crm.example.com";
const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };
const noSleep = async () => {};

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let fake: FakeInstantly;
let secret: string;
/** Sehar's alone. */
let solo: { id: string; name: string };
/** Sehar's and Eman's. */
let shared: { id: string; name: string };
/** Nobody's: admins only. */
let unassigned: { id: string; name: string };
let n = 0;

function unique(label = "camp"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(
  values: {
    status?: LeadStatus;
    doNotCall?: boolean;
    email?: string | null;
    publishedEmail?: string | null;
    emailAllowed?: "yes" | "no" | "unknown";
    doNotEmail?: boolean;
    repId?: string | null;
    phone?: string | null;
    personName?: string | null;
    domain?: string | null;
    deleted?: boolean;
  } = {},
) {
  const name = `Campaign Org ${unique()}`;
  const deletedAt = values.deleted ? new Date() : null;
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, domain: values.domain ?? null, deletedAt })
    .returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Maria Lopez Garcia" : values.personName,
      phone: values.phone === undefined ? null : values.phone,
      workingEmail: values.email === undefined ? `${unique("maria")}@example.org` : values.email,
      publishedEmailCandidate: values.publishedEmail ?? null,
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId ?? null,
      deletedAt,
    })
    .returning();
  return { org, lead, name, email: lead.workingEmail };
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

async function campaignRows(leadId: string) {
  return db().select().from(leadCampaigns).where(eq(leadCampaigns.leadId, leadId));
}

async function pause(leadId: string, organizationId: string) {
  await db().insert(reviewItems).values({ organizationId, leadId, reason: "dnc_phone", details: {} });
}

async function capture<T>(work: () => Promise<T>): Promise<{ result: T; events: WorkspaceEvent[] }> {
  const events: WorkspaceEvent[] = [];
  const unsubscribe = subscribeToEvents((e) => events.push(e));
  try {
    return { result: await work(), events };
  } finally {
    unsubscribe();
  }
}

const addAs = (ids: string[], campaignId: string, deps?: Parameters<typeof addLeadsToInstantlyCampaign>[3]) =>
  addLeadsToInstantlyCampaign(ids, campaignId, { baseUrl: BASE }, deps);

/** The calls that would add a lead to a campaign. */
const adds = () => fake.calls.filter((c) => c.method === "addLeadToCampaign");

let clock = Date.parse("2026-12-20T16:00:00Z");
function stamp(): string {
  clock += 1_000;
  return new Date(clock).toISOString();
}

async function deliver(payload: Record<string, unknown>) {
  const text = JSON.stringify(payload);
  return handleInstantlyWebhook(
    { body: text, headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: Buffer.byteLength(text) },
    { db: async () => db(), log: silent, client: () => fake, sleep: noSleep },
  );
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  fake = createFakeInstantly();
  setInstantlyClientForTests(() => fake);
  vi.stubEnv("AUTH_URL", BASE);
  session.user = admin;
  // The webhook connection the unsubscribe tests deliver through, made as an admin would.
  await connectInstantlyWebhooks();
  secret = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
  // Three campaigns in Instantly, assigned on Settings → Instantly.
  solo = fake.addCampaign("Spring outreach");
  shared = fake.addCampaign("Food banks, shared");
  unassigned = fake.addCampaign("Admins' test", 2);
  await setCampaignReps(solo.id, [sehar.id]);
  await setCampaignReps(shared.id, [sehar.id, eman.id]);
});

beforeEach(() => {
  session.user = admin;
  fake.calls.length = 0;
  fake.blocklist.clear();
  fake.ready = async () => {};
  resetInstantlyLimits();
  vi.stubEnv("AUTH_URL", BASE);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("No network in unit tests");
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- Who sees which campaign -------------------------------------------------------------

describe("who sees which campaign (user decision: shared or individual, admins assign)", () => {
  it("the rule: admins every campaign; a rep only the ones assigned to them", () => {
    const rep = { id: "r1", role: "rep" as const };
    expect(canSeeCampaign(rep, ["r1"])).toBe(true);
    expect(canSeeCampaign(rep, ["r2", "r1"])).toBe(true);
    expect(canSeeCampaign(rep, ["r2"])).toBe(false);
    expect(canSeeCampaign(rep, [])).toBe(false);
    expect(canSeeCampaign({ id: "a", role: "admin" }, [])).toBe(true);
  });

  it("a rep sees their individual and shared campaigns, marked; another rep only the shared one; an admin all three", async () => {
    session.user = sehar;
    const mine = await getCampaignChoices();
    expect(mine.error).toBeNull();
    expect(mine.forAdmin).toBe(false);
    expect(mine.campaigns.map((c) => c.id).sort()).toEqual([solo.id, shared.id].sort());
    expect(mine.campaigns.find((c) => c.id === solo.id)).toMatchObject({ name: "Spring outreach", shared: false, assignedNames: ["Sehar"], statusLabel: "Active" });
    expect(mine.campaigns.find((c) => c.id === shared.id)).toMatchObject({ shared: true, assignedNames: ["Eman", "Sehar"] });

    session.user = eman;
    expect((await getCampaignChoices()).campaigns.map((c) => c.id)).toEqual([shared.id]);

    session.user = admin;
    const all = await getCampaignChoices();
    expect(all.forAdmin).toBe(true);
    expect(all.campaigns.map((c) => c.id).sort()).toEqual([solo.id, shared.id, unassigned.id].sort());
    expect(all.campaigns.find((c) => c.id === unassigned.id)).toMatchObject({ assignedNames: [], shared: false, statusLabel: "Paused" });
  });

  it("a rep with no campaigns sees none; Instantly being unreachable is said, not hidden", async () => {
    const email = `${unique("nocamp")}@properlypr.com`;
    const [rep] = await db().insert(users).values({ email, name: "No Campaigns", role: "rep", status: "approved" }).returning();
    session.user = await userByEmail(db(), rep.email);
    expect(await getCampaignChoices()).toEqual({ campaigns: [], error: null, forAdmin: false });
    expect(noCampaignsText(false)).toBe("No campaigns are assigned to you yet. An admin assigns them on Settings → Instantly.");
    expect(noCampaignsText(true)).toBe("There are no campaigns in Instantly yet. Create one in Instantly, then add leads to it here.");
    fake.failNextWith(new InstantlyApiError("auth", "Instantly refused the CRM's API key (HTTP 401).", 401), "listCampaigns");
    expect(await getCampaignChoices()).toEqual({ campaigns: [], error: "Instantly refused the CRM's API key (HTTP 401).", forAdmin: false });
  });

  it("Settings → Instantly lists every campaign with its reps, for admins only", async () => {
    const view = await getCampaignAssignments();
    expect(view.error).toBeNull();
    expect(view.campaigns.find((c) => c.id === solo.id)).toMatchObject({ reps: [{ id: sehar.id, name: "Sehar" }], inInstantly: true });
    expect(view.campaigns.find((c) => c.id === shared.id)?.reps.map((r) => r.name)).toEqual(["Eman", "Sehar"]);
    expect(view.campaigns.find((c) => c.id === unassigned.id)).toMatchObject({ reps: [], statusLabel: "Paused" });
    expect(view.reps.map((r) => r.id)).toEqual(expect.arrayContaining([sehar.id, eman.id]));
    expect(view.reps.map((r) => r.id)).not.toContain(admin.id);
    session.user = sehar;
    await expect(getCampaignAssignments()).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setCampaignReps(unassigned.id, [sehar.id])).rejects.toBeInstanceOf(ForbiddenError);
    expect(await db().select().from(instantlyCampaignReps).where(eq(instantlyCampaignReps.campaignId, unassigned.id))).toEqual([]);
  });

  it("assigning: approved reps only, the campaign must be in Instantly, its name is kept; clearing works without Instantly", async () => {
    const temp = fake.addCampaign("Temporary");
    await expect(setCampaignReps(temp.id, [admin.id])).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setCampaignReps(randomUUID(), [sehar.id])).rejects.toBeInstanceOf(NotFoundError);
    await expect(setCampaignReps(temp.id, ["not-a-uuid"])).rejects.toBeInstanceOf(InvalidInputError);
    const set = await setCampaignReps(temp.id, [eman.id, sehar.id]);
    expect(set.reps.map((r) => r.name)).toEqual(["Eman", "Sehar"]);
    const rows = await db().select().from(instantlyCampaignReps).where(eq(instantlyCampaignReps.campaignId, temp.id));
    expect(rows.map((r) => r.campaignName)).toEqual(["Temporary", "Temporary"]);
    expect(rows.every((r) => r.assignedById === admin.id)).toBe(true);
    // Renamed in Instantly: the next save keeps the new name.
    temp.name = "Temporary (renamed)";
    fake.campaigns.find((c) => c.id === temp.id)!.name = "Temporary (renamed)";
    expect((await setCampaignReps(temp.id, [eman.id])).reps.map((r) => r.name)).toEqual(["Eman"]);
    expect((await db().select().from(instantlyCampaignReps).where(eq(instantlyCampaignReps.campaignId, temp.id)))[0].campaignName).toBe(
      "Temporary (renamed)",
    );
    // Gone from Instantly: still listed with its reps, and can be cleared.
    fake.campaigns.splice(fake.campaigns.findIndex((c) => c.id === temp.id), 1);
    expect((await getCampaignAssignments()).campaigns.find((c) => c.id === temp.id)).toMatchObject({ inInstantly: false, name: "Temporary (renamed)" });
    const calls = fake.calls.length;
    expect((await setCampaignReps(temp.id, [])).reps).toEqual([]);
    expect(fake.calls.length).toBe(calls);
    expect((await getCampaignAssignments()).campaigns.find((c) => c.id === temp.id)).toBeUndefined();
  });
});

// --- Adding a lead ----------------------------------------------------------------------------

describe("adding a lead to a campaign (rules 1 and 6)", () => {
  it("adds a rep's own lead: exactly these fields to Instantly, a lead_campaigns row, the timeline row and a live event", async () => {
    const { lead, org, name, email } = await makeLead({ repId: sehar.id, phone: "7325550142", domain: "foodbank.org", status: "email_requested" });
    const before = await leadRow(lead.id);
    session.user = sehar;
    const { result, events } = await capture(() => addAs([lead.id], solo.id));
    expect(result).toMatchObject({ campaignId: solo.id, campaignName: "Spring outreach", added: 1, already: 0, skipped: 0, stopped: null });
    expect(result.items).toEqual([{ leadId: lead.id, organizationName: name, outcome: "added", reason: null, message: null }]);
    expect(result.leads.map((l) => l.id)).toEqual([lead.id]);
    expect(describeInstantlyAdd(result)).toBe("Added 1 to “Spring outreach”.");

    // What Instantly got: one campaign lookup, one add.
    expect(fake.calls.map((c) => c.method)).toEqual(["listCampaigns", "addLeadToCampaign"]);
    const [call] = adds();
    const sent = call.args[0] as { campaignId: string; lead: unknown; idempotencyKey: string };
    expect(sent.campaignId).toBe(solo.id);
    expect(sent.idempotencyKey).toMatch(new RegExp(`^properlypr-${lead.id}-[0-9a-f-]{36}$`));
    expect(sent.lead).toEqual({
      email,
      firstName: "Maria",
      lastName: "Lopez Garcia",
      companyName: name,
      phone: "+17325550142",
      website: "foodbank.org",
      customVariables: { crm_link: `${BASE}/organizations/${org.id}`, crm_status: "Email requested" },
    });

    // Recorded in the CRM.
    const [row] = await campaignRows(lead.id);
    expect(row).toMatchObject({ campaignId: solo.id, campaignName: "Spring outreach", email, addedById: sehar.id, removedAt: null });
    expect(row.instantlyLeadId).toBe(fake.leads.find((l) => l.email === email)!.id);
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({
      kind: "instantly_campaign_add",
      source: "manual",
      changedById: sehar.id,
      fromStatus: "email_requested",
      toStatus: "email_requested",
      note: "Added to Instantly campaign “Spring outreach”",
      marksDoNotCall: false,
    });
    const detail = await getLead(lead.id);
    expect(detail.instantlyCampaigns).toEqual([
      { campaignId: solo.id, campaignName: "Spring outreach", addedAt: row.addedAt.toISOString(), addedByName: "Sehar" },
    ]);
    expect(detail.timeline[0]).toMatchObject({ kind: "instantly_campaign_add", actorName: "Sehar" });

    // Rule 6: nothing else about the lead changed (status, rep, do-not-call, do-not-email); only the version moved.
    const after = await leadRow(lead.id);
    expect(after).toMatchObject({
      status: before.status,
      assignedRepId: before.assignedRepId,
      doNotCall: false,
      doNotEmail: false,
      emailAllowed: "yes",
      version: before.version + 1,
    });
    const [org2] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(org2.assignedRepId).toBe(sehar.id);

    // One live event, for this lead, by Sehar.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "lead.changed", lead: { id: lead.id }, change: { kind: "instantly_campaign_add", actorName: "Sehar" } });
  });

  it("a second press reports 'already in the campaign' and records nothing again", async () => {
    const { lead, email } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await addAs([lead.id], solo.id);
    const { result, events } = await capture(() => addAs([lead.id], solo.id));
    expect(result).toMatchObject({ added: 0, already: 1, skipped: 0 });
    expect(result.items[0]).toMatchObject({ outcome: "already" });
    expect(describeInstantlyAdd(result)).toBe("1 already in “Spring outreach”.");
    expect(fake.leads.filter((l) => l.email === email)).toHaveLength(1);
    expect(await campaignRows(lead.id)).toHaveLength(1);
    expect((await historyOf(lead.id)).filter((h) => h.kind === "instantly_campaign_add")).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  it("a lead Instantly already had in the campaign (added there by hand) is recorded once as found", async () => {
    const { lead, email } = await makeLead();
    fake.addLead(email!.toUpperCase(), solo.id);
    const result = await addAs([lead.id], solo.id);
    expect(result).toMatchObject({ added: 0, already: 1 });
    const [row] = await campaignRows(lead.id);
    expect(row).toMatchObject({ campaignId: solo.id, instantlyLeadId: null, addedById: admin.id });
    const [entry] = await historyOf(lead.id);
    expect(entry.kind).toBe("instantly_campaign_add");
    expect(entry.note).toBe(
      "Found in Instantly campaign “Spring outreach”\nInstantly already had it in this campaign; the CRM shows it from now on.",
    );
    // Pressing again changes nothing more.
    await addAs([lead.id], solo.id);
    expect((await historyOf(lead.id)).filter((h) => h.kind === "instantly_campaign_add")).toHaveLength(1);
  });

  it("several campaigns are listed on the record, oldest first", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await addAs([lead.id], solo.id);
    await addAs([lead.id], shared.id);
    expect((await getLead(lead.id)).instantlyCampaigns.map((c) => c.campaignName)).toEqual(["Spring outreach", "Food banks, shared"]);
  });

  it("without a person name the organization's name is the first name; no phone or domain sends none", () => {
    expect(
      instantlyLeadFor(
        {
          organizationId: "o1",
          organizationName: "  Red Bank   Free Clinic ",
          domain: null,
          personName: null,
          phone: null,
          workingEmail: " Info@Clinic.org ",
          status: "new",
        },
        null,
      ),
    ).toEqual({
      email: "Info@Clinic.org",
      firstName: "Red Bank Free Clinic",
      lastName: "",
      companyName: "Red Bank Free Clinic",
      phone: null,
      website: null,
      customVariables: { crm_status: "New" },
    });
  });

  it("a lead with no working email is skipped; the published email is never used", async () => {
    const { lead, name } = await makeLead({ email: null, publishedEmail: "published@example.org" });
    const blank = await makeLead({ email: "   " });
    const result = await addAs([lead.id, blank.lead.id], solo.id);
    expect(result.items[0]).toEqual({ leadId: lead.id, organizationName: name, outcome: "skipped", reason: "no_email", message: null });
    expect(result.items[1]).toMatchObject({ reason: "no_email" });
    expect(fake.calls).toHaveLength(0);
  });

  it("an admin may add any lead to any campaign, the unassigned one too; a rep may use a shared one", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    expect((await addAs([lead.id], unassigned.id)).added).toBe(1);
    session.user = eman;
    expect((await addAs([lead.id], shared.id)).added).toBe(1);
  });
});

// --- Refused on the server --------------------------------------------------------------------

describe("refused on the server, and Instantly asked nothing about them (rule 1, all-features 2 and 5, rule 4)", () => {
  const kinds: { label: string; values: Parameters<typeof makeLead>[0]; reason: string; paused?: boolean }[] = [
    { label: "a do-not-call lead", values: { status: "do_not_call" }, reason: "do_not_call" },
    { label: "a lead whose do-not-call flag stuck after its status moved on", values: { status: "interested", doNotCall: true }, reason: "do_not_call" },
    { label: "a lead paused by an open dnc_phone Review item", values: {}, reason: "paused", paused: true },
    { label: "a do-not-email lead", values: { doNotEmail: true }, reason: "do_not_email" },
    { label: "a lead whose Email allowed is No", values: { emailAllowed: "no" }, reason: "email_not_allowed" },
  ];

  for (const kind of kinds) {
    it(`refuses ${kind.label}, for a rep and an admin, with nothing written or published`, async () => {
      const { lead, org, name, email } = await makeLead({ ...kind.values, repId: sehar.id });
      if (kind.paused) await pause(lead.id, org.id);
      const versionBefore = (await leadRow(lead.id)).version;
      for (const user of [sehar, admin]) {
        session.user = user;
        const { result, events } = await capture(() => addAs([lead.id], solo.id));
        expect(result.items).toEqual([{ leadId: lead.id, organizationName: name, outcome: "skipped", reason: kind.reason, message: null }]);
        expect(result).toMatchObject({ added: 0, already: 0, skipped: 1, leads: [] });
        expect(events).toHaveLength(0);
      }
      expect(fake.calls).toHaveLength(0);
      expect(fake.callsAbout(email!)).toEqual([]);
      expect(await campaignRows(lead.id)).toEqual([]);
      expect((await historyOf(lead.id)).filter((h) => h.kind === "instantly_campaign_add")).toEqual([]);
      expect((await leadRow(lead.id)).version).toBe(versionBefore);
    });
  }

  it("refuses an address that unsubscribed on another lead (any case and spacing), with the reason", async () => {
    const address = `${unique("unsub")}@example.org`;
    await makeLead({ email: `  ${address.toUpperCase()} `, doNotEmail: true });
    const { lead, name } = await makeLead({ email: address, repId: sehar.id });
    session.user = sehar;
    const result = await addAs([lead.id], solo.id);
    expect(result.items).toEqual([{ leadId: lead.id, organizationName: name, outcome: "skipped", reason: "address_unsubscribed", message: null }]);
    expect(instantlySkipText(result.items[0])).toBe("This address unsubscribed");
    expect(fake.calls).toHaveLength(0);
    expect(await campaignRows(lead.id)).toEqual([]);
  });

  it("refuses an address that unsubscribed on a lead now in Trash, or as another lead's published email", async () => {
    const trashed = `${unique("trash")}@example.org`;
    await makeLead({ email: trashed, doNotEmail: true, deleted: true });
    const published = `${unique("pub")}@example.org`;
    await makeLead({ email: `${unique("other")}@example.org`, publishedEmail: published, doNotEmail: true });
    const a = await makeLead({ email: trashed });
    const b = await makeLead({ email: published });
    const result = await addAs([a.lead.id, b.lead.id], solo.id);
    expect(result.items.map((i) => i.reason)).toEqual(["address_unsubscribed", "address_unsubscribed"]);
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses an address that unsubscribed through Instantly before any lead had it (added later)", async () => {
    const address = `${unique("early")}@example.org`;
    const delivered = await deliver({ timestamp: stamp(), event_type: "lead_unsubscribed", lead_email: address, campaign_id: solo.id });
    expect(delivered.status).toBe(200);
    // Not someone the CRM knew: Review has it, no lead was marked.
    const { lead } = await makeLead({ email: address.toUpperCase() });
    expect((await leadRow(lead.id)).doNotEmail).toBe(false);
    fake.calls.length = 0;
    const result = await addAs([lead.id], solo.id);
    expect(result.items[0].reason).toBe("address_unsubscribed");
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses them when the Server Action is called directly (no screen involved)", async () => {
    const dnc = await makeLead({ status: "do_not_call", repId: sehar.id });
    const dne = await makeLead({ doNotEmail: true, repId: sehar.id });
    session.user = sehar;
    const { result, events } = await capture(() => addToInstantlyCampaignAction([dnc.lead.id, dne.lead.id], solo.id));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.items.map((i) => i.reason)).toEqual(["do_not_call", "do_not_email"]);
    expect(fake.calls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  // The selection's pre-check runs first; then each lead is locked and checked again. Marking the
  // lead between the two (in the client's `ready()`, which runs after the pre-check and before the
  // lock) is the stale-screen case: the guard under the lock must still refuse it.
  const stale: { label: string; mark: (lead: { id: string; organizationId: string; workingEmail: string | null }) => Promise<void>; reason: string }[] = [
    { label: "marked do not call", mark: async (l) => void (await db().update(leads).set({ doNotCall: true }).where(eq(leads.id, l.id))), reason: "do_not_call" },
    { label: "paused", mark: (l) => pause(l.id, l.organizationId), reason: "paused" },
    { label: "marked do not email", mark: async (l) => void (await db().update(leads).set({ doNotEmail: true }).where(eq(leads.id, l.id))), reason: "do_not_email" },
    { label: "set to Email allowed = No", mark: async (l) => void (await db().update(leads).set({ emailAllowed: "no" }).where(eq(leads.id, l.id))), reason: "email_not_allowed" },
    {
      label: "given an address that just unsubscribed on another lead",
      mark: async (l) => void (await makeLead({ email: l.workingEmail, doNotEmail: true })),
      reason: "address_unsubscribed",
    },
    { label: "moved to Trash", mark: async (l) => void (await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, l.id))), reason: "not_visible" },
  ];
  for (const s of stale) {
    it(`the guard under the lead's lock refuses a lead ${s.label} after the selection was checked`, async () => {
      const { lead, email } = await makeLead({ repId: sehar.id });
      session.user = sehar;
      let marked = false;
      fake.ready = async () => {
        if (marked) return;
        marked = true;
        await s.mark(lead);
      };
      const { result, events } = await capture(() => addAs([lead.id], solo.id));
      expect(marked).toBe(true);
      expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: s.reason });
      expect(adds()).toEqual([]);
      expect(fake.callsAbout(email!)).toEqual([]);
      expect(await campaignRows(lead.id)).toEqual([]);
      expect(events).toHaveLength(0);
    });
  }

  it("a rep can't add another rep's lead (no name returned, nothing sent) nor a lead in Trash", async () => {
    const other = await makeLead({ repId: eman.id });
    const trashed = await makeLead({ repId: sehar.id, deleted: true });
    session.user = sehar;
    const result = await addAs([other.lead.id, trashed.lead.id, "not-a-uuid", randomUUID()], solo.id);
    expect(result.items.map((i) => [i.outcome, i.reason, i.organizationName])).toEqual([
      ["skipped", "not_visible", null],
      ["skipped", "not_visible", null],
      ["skipped", "not_visible", null],
      ["skipped", "not_visible", null],
    ]);
    expect(fake.calls).toHaveLength(0);
    expect(await campaignRows(other.lead.id)).toEqual([]);
  });

  it("a rep can't add to a campaign not assigned to them: refused whole, nothing read or sent", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    session.user = eman;
    await expect(addAs([lead.id], solo.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(addAs([lead.id], unassigned.id)).rejects.toThrow("isn't assigned to you");
    const direct = await addToInstantlyCampaignAction([lead.id], unassigned.id);
    expect(direct).toEqual({ ok: false, error: "That campaign isn't assigned to you. An admin assigns campaigns on Settings → Instantly." });
    expect(fake.calls).toHaveLength(0);
    expect(await campaignRows(lead.id)).toEqual([]);
  });
});

// --- Bulk -------------------------------------------------------------------------------------

describe("bulk: one lead at a time, a result per lead, and when it stops", () => {
  it("a mixed selection adds the allowed leads and lists the rest with reasons, in the order selected", async () => {
    const own = await makeLead({ repId: sehar.id });
    const open = await makeLead();
    const dnc = await makeLead({ status: "do_not_call", repId: sehar.id });
    const noEmail = await makeLead({ email: null, repId: sehar.id });
    session.user = sehar;
    const result = await addAs([own.lead.id, dnc.lead.id, open.lead.id, noEmail.lead.id], solo.id);
    expect(result.items.map((i) => [i.organizationName, i.outcome, i.reason])).toEqual([
      [own.name, "added", null],
      [dnc.name, "skipped", "do_not_call"],
      [open.name, "added", null],
      [noEmail.name, "skipped", "no_email"],
    ]);
    expect(describeInstantlyAdd(result)).toBe("Added 2 to “Spring outreach”, skipped 2.");
    expect(adds()).toHaveLength(2);
    expect(fake.callsAbout(dnc.email!)).toEqual([]);
    // Adding never assigns the unassigned lead.
    expect((await leadRow(open.lead.id)).assignedRepId).toBeNull();
  });

  it("a refused key (401) stops the run: that lead says why, the rest are not added", async () => {
    const leadsMade = [await makeLead(), await makeLead(), await makeLead()];
    fake.failNextWith(new InstantlyApiError("auth", "Instantly refused the CRM's API key (HTTP 401).", 401), "addLeadToCampaign");
    const result = await addAs(leadsMade.map((l) => l.lead.id), solo.id);
    expect(result.stopped).toBe("Instantly refused the CRM's API key (HTTP 401).");
    expect(result.items.map((i) => i.reason)).toEqual(["instantly_error", "not_sent", "not_sent"]);
    expect(instantlySkipText(result.items[1])).toBe("Not added: the run stopped first: Instantly refused the CRM's API key (HTTP 401).");
    expect(adds()).toHaveLength(1);
    for (const l of leadsMade) expect(await campaignRows(l.lead.id)).toEqual([]);
  });

  it("Instantly's rate limit stops the run the same way", async () => {
    const leadsMade = [await makeLead(), await makeLead()];
    fake.failNextWith(new InstantlyApiError("rate_limited", "Instantly's API rate limit was reached. Wait a minute and try again.", 429), "addLeadToCampaign");
    const result = await addAs(leadsMade.map((l) => l.lead.id), solo.id);
    expect(result.stopped).toContain("rate limit");
    expect(result.items.map((i) => i.reason)).toEqual(["instantly_error", "not_sent"]);
  });

  it("a refused key on the campaign lookup stops before any lead is sent", async () => {
    const { lead } = await makeLead();
    fake.failNextWith(new InstantlyApiError("auth", "Instantly refused the CRM's API key (HTTP 403).", 403), "listCampaigns");
    const result = await addAs([lead.id], solo.id);
    expect(result.items[0]).toMatchObject({ reason: "not_sent", message: "Instantly refused the CRM's API key (HTTP 403)." });
    expect(adds()).toEqual([]);
  });

  it("a campaign Instantly no longer has stops the run; one lead Instantly refuses doesn't", async () => {
    const { lead } = await makeLead();
    const gone = await addAs([lead.id], randomUUID());
    expect(gone.stopped).toBe("That campaign isn't in Instantly any more. Choose another.");
    expect(gone.items[0].reason).toBe("not_sent");
    expect(adds()).toEqual([]);

    const [a, b] = [await makeLead(), await makeLead()];
    fake.failNextWith(new InstantlyApiError("rejected", "Instantly refused it (HTTP 400): body/leads/0/email must match format", 400), "addLeadToCampaign");
    const result = await addAs([a.lead.id, b.lead.id], solo.id);
    expect(result.items.map((i) => [i.outcome, i.reason])).toEqual([
      ["skipped", "instantly_error"],
      ["added", null],
    ]);
    expect(result.stopped).toBeNull();
    expect(await campaignRows(a.lead.id)).toEqual([]);
  });

  it("Instantly's block list and an address it calls invalid are skipped with nothing recorded", async () => {
    const blocked = await makeLead();
    const invalid = await makeLead({ email: "not-an-address" });
    fake.blocklist.add(blocked.email!.toLowerCase());
    const result = await addAs([blocked.lead.id, invalid.lead.id], solo.id);
    expect(result.items.map((i) => i.reason)).toEqual(["instantly_blocklist", "instantly_invalid"]);
    expect(await campaignRows(blocked.lead.id)).toEqual([]);
    expect((await historyOf(blocked.lead.id)).filter((h) => h.kind === "instantly_campaign_add")).toEqual([]);
  });

  it("stops after the time budget, between leads", async () => {
    const [a, b] = [await makeLead(), await makeLead()];
    let t = 0;
    const result = await addAs([a.lead.id, b.lead.id], solo.id, {
      now: () => {
        const value = t;
        t += INSTANTLY_ADD_TIME_BUDGET_MS;
        return value;
      },
    });
    expect(result.items.map((i) => i.outcome)).toEqual(["added", "skipped"]);
    expect(result.items[1].reason).toBe("not_sent");
    expect(result.stopped).toContain("stopped after 2 minutes");
  });

  it("refuses an empty selection, more than the cap, a malformed campaign and a server without the key", async () => {
    await expect(addAs([], solo.id)).rejects.toBeInstanceOf(InvalidInputError);
    const many = Array.from({ length: INSTANTLY_ADD_LIMIT + 1 }, () => randomUUID());
    await expect(addAs(many, solo.id)).rejects.toThrow(`You selected ${INSTANTLY_ADD_LIMIT + 1} leads`);
    await expect(addAs([randomUUID()], "x")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(addAs([randomUUID()], solo.id, { client: null })).rejects.toBeInstanceOf(NotConfiguredError);
    session.user = null;
    await expect(addAs([randomUUID()], solo.id)).rejects.toThrow("NEXT_REDIRECT");
    expect(fake.calls).toHaveLength(0);
  });
});

// --- Unsubscribe ------------------------------------------------------------------------------

describe("an unsubscribe ends the CRM's campaign records (rule 4)", () => {
  it("after Instantly removes the address, the record stops saying 'In Instantly campaign'", async () => {
    const { lead, email } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await addAs([lead.id], solo.id);
    await addAs([lead.id], shared.id);
    expect((await getLead(lead.id)).instantlyCampaigns).toHaveLength(2);

    const result = await deliver({ timestamp: stamp(), event_type: "lead_unsubscribed", lead_email: email!.toUpperCase(), campaign_id: solo.id });
    expect(result.followUp).toBeTypeOf("function");
    await result.followUp!();
    expect(fake.leads.filter((l) => l.email?.toLowerCase() === email!.toLowerCase())).toEqual([]);
    const rows = await campaignRows(lead.id);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.removedAt).toBeInstanceOf(Date);
      expect(row.removedReason).toBe("unsubscribed");
    }
    expect((await getLead(lead.id)).instantlyCampaigns).toEqual([]);
    // And it can't be added again.
    fake.calls.length = 0;
    expect((await addAs([lead.id], solo.id)).items[0].reason).toBe("do_not_email");
    expect(fake.calls).toHaveLength(0);
  });

  it("when Instantly can't be asked, the records stay (the lead may still be in the campaign)", async () => {
    const { lead, email } = await makeLead();
    await addAs([lead.id], solo.id);
    const result = await deliver({ timestamp: stamp(), event_type: "lead_unsubscribed", lead_email: email, campaign_id: solo.id });
    fake.failNext(2);
    await result.followUp!();
    const [row] = await db()
      .select()
      .from(leadCampaigns)
      .where(and(eq(leadCampaigns.leadId, lead.id), eq(leadCampaigns.campaignId, solo.id)));
    expect(row.removedAt).toBeNull();
  });
});
