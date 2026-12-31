import { and, desc, eq, isNull } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calls,
  importBatches,
  leadDialerCampaigns,
  leadStatusHistory,
  leads,
  organizations,
  outreachRemovals,
  reviewItems,
} from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { campaignImportSkipText, describeCampaignImport } from "@/lib/campaign-import";
import type { LeadStatus } from "@/lib/status-values";
import { importDialerCampaign } from "@/server/campaign-import";
import { callContactName } from "@/server/call-review";
import { ConflictError, ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError } from "@/server/errors";
import { handleJustCallWebhook } from "@/server/justcall";
import { createJustCallClient, type JustCallClient } from "@/server/justcall-api";
import { createLeadFromCall } from "@/server/lead-from-call";
import { setOutreachRemovalSchedulerForTests } from "@/server/outreach-removal-queue";
import { runOutreachRemovals, type RunnerDeps } from "@/server/outreach-removals";
import { listReviewItems } from "@/server/review";
import { resetDialerCampaignCache } from "@/server/sales-dialer";
import { trashOrganization } from "@/server/trash";
import { createFakeJustCall } from "../helpers/fake-justcall";
import { setupTestDb } from "../helpers/db";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.17, campaign contacts into the CRM (done rules
 * docs/done/campaign-import.md 1–5, all-features.md 2, 4 and 5): the real
 * server functions against a seeded in-memory database, the JustCall
 * webhook as JustCall signs it, and a fetch-level fake JustCall
 * (tests/helpers/fake-justcall.ts) answering the campaign contact list in
 * the shape of JustCall's reference. Nothing reaches the real JustCall.
 *
 * - The import's decision per contact: new, already here, do not call,
 *   paused, no phone, Sales Dialer's own DNC, a number two contacts share.
 * - Who new leads go to; running again adds only what's new; pages, the
 *   time budget and a JustCall failure part-way.
 * - The backlog: calls on Review whose number now matches a lead.
 * - "Create lead from this call": admin, the calling rep, another rep.
 * - Rule 5: a call to an unknown number still goes to Review.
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
vi.mock("next/cache", () => ({ refresh: vi.fn(), io: async () => {} }));

const KEY = "unit-test-import-key";
const SECRET = "unit-test-import-secret";
const HOOK_SECRET = "campaign-import-hook-secret";
const HOOK_URL = "https://crm.example.test/api/justcall/webhook";
const fake = createFakeJustCall({ key: KEY, secret: SECRET });
const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let client: JustCallClient;
let n = 0;
let callIds = 810_000;

function phone(): string {
  n++;
  return `646557${String(1000 + n).padStart(4, "0")}`;
}

function tag(label = "Importunit"): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}k`;
}

async function makeLead(values: { phone?: string; repId?: string | null; status?: LeadStatus; doNotCall?: boolean } = {}) {
  const name = tag();
  const [org] = await db().insert(organizations).values({ name, assignedRepId: values.repId ?? null }).returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      phone: values.phone ?? phone(),
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name };
}

async function leadsWithPhone(number: string) {
  return db()
    .select({ lead: leads, orgName: organizations.name, importBatchId: organizations.importBatchId, orgRep: organizations.assignedRepId })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.phone, number));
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

async function deliver(body: { type: string } & Record<string, unknown>) {
  const response = await handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: HOOK_SECRET, webhookUrl: HOOK_URL })) },
    {
      env: { JUSTCALL_WEBHOOK_SECRET: HOOK_SECRET, JUSTCALL_WEBHOOK_URL: HOOK_URL },
      db: async () => db(),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
  );
  expect(response.status).toBe(200);
}

/** A Sales Dialer call to `number` by an agent, as JustCall's webhook sends it; returns the call row. */
async function callTo(number: string, options: { agentEmail?: string; disposition?: string } = {}) {
  const id = ++callIds;
  await deliver(
    callCompletedBody(HOOK_URL, { id, contactNumber: `1${number}`, agentEmail: options.agentEmail ?? "sehar@properlypr.com" }),
  );
  if (options.disposition) await deliver(callUpdatedBody(HOOK_URL, { id, disposition: options.disposition }));
  const [call] = await db().select().from(calls).where(eq(calls.justcallCallId, String(id)));
  return call;
}

async function itemForCall(callId: string) {
  const rows = await db().select().from(reviewItems).where(eq(reviewItems.reason, "unmatched_call"));
  return rows.find((r) => (r.details as { callId?: string } | null)?.callId === callId) ?? null;
}

const importAs = (campaignId: number, deps: Parameters<typeof importDialerCampaign>[2] = {}, startPage = 0) =>
  importDialerCampaign(String(campaignId), { startPage }, { client, ...deps });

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
  setOutreachRemovalSchedulerForTests(() => {});
  await runOutreachRemovals(runnerDeps());
  fake.reset();
  resetDialerCampaignCache();
  vi.stubEnv("JUSTCALL_API_KEY", KEY);
  vi.stubEnv("JUSTCALL_API_SECRET", SECRET);
});

afterEach(() => {
  setOutreachRemovalSchedulerForTests(null);
  vi.unstubAllEnvs();
});

describe("importing a Sales Dialer campaign (rule 1)", () => {
  it("makes a New lead for each number the CRM doesn't have, with the contact's details, recorded in the campaign", async () => {
    const campaign = fake.addDialerCampaign({ name: "Spring calls", agentEmails: ["Sehar@ProperlyPR.com"] });
    const [withCompany, nameOnly, bare] = [phone(), phone(), phone()];
    const contact = fake.addDialerContact(campaign.id, { phone: `+1${withCompany}`, name: "Maria Lopez", email: "Maria@Acme.org", company: "Acme Foundation" });
    fake.addDialerContact(campaign.id, { phone: `+1${nameOnly}`, name: "Pat Rivera", email: "not an email" });
    fake.addDialerContact(campaign.id, { phone: `+1${bare}`, name: "" });

    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ campaignName: "Spring calls", read: 3, created: 3, already: 0, skipped: 0, stopped: null, nextPage: null });
    expect(result.assignedToName).toBe(sehar.name);
    expect(describeCampaignImport(result)).toBe("Created 3 leads, 0 already here, skipped 0.");

    const [made] = await leadsWithPhone(withCompany);
    expect(made.orgName).toBe("Acme Foundation");
    expect(made.lead).toMatchObject({ personName: "Maria Lopez", workingEmail: "maria@acme.org", status: "new", assignedRepId: sehar.id, doNotCall: false });
    expect(made.orgRep).toBe(sehar.id);
    expect(made.importBatchId).toBe(result.batchId);
    const [first] = await historyOf(made.lead.id);
    expect(first).toMatchObject({ kind: "status_change", toStatus: "new", fromStatus: null, source: "import", changedById: admin.id });
    expect(first.note).toBe(`Imported from Sales Dialer campaign “Spring calls” by ${admin.name}.`);
    const [row] = await dialerRows(made.lead.id);
    expect(row).toMatchObject({ campaignId: String(campaign.id), campaignName: "Spring calls", phone: `+1${withCompany}`, dialerContactId: String(contact.id), removedAt: null });

    const [second] = await leadsWithPhone(nameOnly);
    expect(second.orgName).toBe("Pat Rivera");
    expect(second.lead).toMatchObject({ personName: "Pat Rivera", workingEmail: null });
    const [third] = await leadsWithPhone(bare);
    expect(third.orgName).toBe(`(${bare.slice(0, 3)}) ${bare.slice(3, 6)}-${bare.slice(6)}`);
    expect(third.lead.personName).toBeNull();

    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, result.batchId!));
    expect(batch).toMatchObject({ uploadedById: admin.id, importedCount: 3, fileName: "Sales Dialer campaign “Spring calls”" });
    // Reads only: nothing was posted, put or deleted at JustCall.
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(fake.requests.find((r) => r.url.pathname === "/v2.1/sales_dialer/campaigns/contacts")?.url.searchParams.get("order")).toBe("asc");
  });

  it("leaves a number the CRM already has unchanged and only records it as in the campaign", async () => {
    const campaign = fake.addDialerCampaign({ name: "Known numbers", agentEmails: ["sehar@properlypr.com"] });
    const known = await makeLead({ repId: eman.id, status: "interested" });
    fake.addDialerContact(campaign.id, { phone: `+1${known.lead.phone}`, name: "Someone Else", company: "Another Name" });

    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ created: 0, already: 1, skipped: 0 });
    expect(result.items[0]).toMatchObject({ outcome: "already", leadId: known.lead.id });
    expect(result.items[0].note).toContain(`Already in the CRM as “${known.name}”; now shown in this campaign`);
    const rows = await leadsWithPhone(known.lead.phone!);
    expect(rows).toHaveLength(1);
    expect(rows[0].orgName).toBe(known.name);
    expect(rows[0].lead).toMatchObject({ status: "interested", assignedRepId: eman.id, personName: null });
    expect(await dialerRows(known.lead.id)).toHaveLength(1);
    const [latest] = await historyOf(known.lead.id);
    expect(latest).toMatchObject({ kind: "dialer_campaign_added", source: "import", changedById: admin.id, toStatus: "interested" });
    expect(latest.note).toContain("Found in Sales Dialer campaign “Known numbers”");

    // Again: already shown in the campaign, nothing new written.
    const again = await importAs(campaign.id);
    expect(again).toMatchObject({ created: 0, already: 1 });
    expect(again.items[0].note).toContain("already shown in this campaign");
    expect(await dialerRows(known.lead.id)).toHaveLength(1);
    expect((await historyOf(known.lead.id)).filter((h) => h.kind === "dialer_campaign_added")).toHaveLength(1);
  });

  it("running it again adds only what's new", async () => {
    const campaign = fake.addDialerCampaign({ name: "Rerun", agentEmails: [] });
    const [a, b, c] = [phone(), phone(), phone()];
    fake.addDialerContact(campaign.id, { phone: a, name: "Alpha Org" });
    fake.addDialerContact(campaign.id, { phone: b, name: "Beta Org" });
    expect(await importAs(campaign.id)).toMatchObject({ created: 2, already: 0 });
    fake.addDialerContact(campaign.id, { phone: c, name: "Gamma Org" });
    const second = await importAs(campaign.id);
    expect(second).toMatchObject({ created: 1, already: 2, skipped: 0 });
    expect(second.items.find((i) => i.outcome === "created")?.name).toBe("Gamma Org");
    for (const p of [a, b, c]) expect(await leadsWithPhone(p)).toHaveLength(1);
  });

  it("gives new leads to the campaign's one agent only when that agent is a CRM user", async () => {
    const two = fake.addDialerCampaign({ name: "Two agents", agentEmails: ["sehar@properlypr.com", "eman@properlypr.com"] });
    const stranger = fake.addDialerCampaign({ name: "Not ours", agentEmails: ["temp.caller@gmail.com"] });
    const nobody = fake.addDialerCampaign({ name: "No agent", agentEmails: [] });
    const numbers = [phone(), phone(), phone()];
    fake.addDialerContact(two.id, { phone: numbers[0], name: "Two Org" });
    fake.addDialerContact(stranger.id, { phone: numbers[1], name: "Stranger Org" });
    fake.addDialerContact(nobody.id, { phone: numbers[2], name: "Nobody Org" });

    const results = [await importAs(two.id), await importAs(stranger.id), await importAs(nobody.id)];
    expect(results.map((r) => r.assignedToName)).toEqual([null, null, null]);
    expect(results[0].assignNote).toContain("2 agents");
    expect(results[1].assignNote).toContain("temp.caller@gmail.com, isn't an approved CRM user");
    expect(results[2].assignNote).toContain("no agent");
    for (const p of numbers) expect((await leadsWithPhone(p))[0].lead.assignedRepId).toBeNull();
  });

  it("skips contacts with no US number and those on Sales Dialer's own do-not-call list", async () => {
    const campaign = fake.addDialerCampaign({ name: "Odd contacts" });
    const dnca = phone();
    fake.addDialerContact(campaign.id, { phone: "+44207946000", name: "London Org" });
    fake.addDialerContact(campaign.id, { phone: dnca, name: "Asked JustCall", status: "DNCA" });
    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ created: 0, already: 0, skipped: 2 });
    expect(result.items.map((i) => i.reason)).toEqual(["no_phone", "dialer_dnc"]);
    expect(campaignImportSkipText(result.items[0])).toContain("No 10-digit US phone number");
    expect(await leadsWithPhone(dnca)).toHaveLength(0);
  });

  it("a number two contacts share makes one lead, with the CSV import's shared-phone item on Review", async () => {
    const campaign = fake.addDialerCampaign({ name: "Shared line" });
    const shared = phone();
    fake.addDialerContact(campaign.id, { phone: shared, name: "First Person", company: "First Church" });
    // Sales Dialer keeps one contact per number; two campaign rows with one number are two contacts in other shapes.
    fake.dialerContacts.push({ id: 99_001, name: "Second Person", phone_number: `+1${shared}`, email: "", company: "Second Clinic" });
    campaign.contactIds.push(99_001);

    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ created: 1, already: 1, skipped: 0 });
    expect(result.items[1].note).toContain("Same number as “First Church”");
    const made = await leadsWithPhone(shared);
    expect(made).toHaveLength(1);
    const [item] = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, made[0].lead.id), eq(reviewItems.reason, "duplicate_phone")));
    expect(item.details).toMatchObject({ phone: shared, organizations: ["Second Clinic"], otherCount: 1, fileName: "Sales Dialer campaign “Shared line”" });
  });

  it("is for admins only, for an active campaign, and needs JustCall's keys", async () => {
    const campaign = fake.addDialerCampaign({ name: "Admins only", agentEmails: ["sehar@properlypr.com"] });
    const done = fake.addDialerCampaign({ name: "Finished", status: "Completed" });
    fake.addDialerContact(campaign.id, { phone: phone(), name: "Rep Try Org" });
    session.user = sehar;
    await expect(importAs(campaign.id)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin;
    await expect(importAs(done.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(importDialerCampaign("12; drop", {}, { client })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(importDialerCampaign(String(campaign.id), {}, { client: null })).rejects.toBeInstanceOf(NotConfiguredError);
    expect(fake.requests.filter((r) => r.url.pathname.endsWith("/contacts"))).toEqual([]);
  });

  it("reads every page, and a run that hits the time budget says where to continue", async () => {
    const campaign = fake.addDialerCampaign({ name: "Big campaign" });
    const numbers = Array.from({ length: 120 }, () => phone());
    numbers.forEach((p, i) => fake.addDialerContact(campaign.id, { phone: p, name: `Big Org ${i}` }));

    let clock = 1_000_000;
    const slow: JustCallClient = {
      ...client,
      listDialerCampaignContacts: async (id, page) => {
        clock += 70_000;
        return client.listDialerCampaignContacts(id, page);
      },
    };
    const first = await importAs(campaign.id, { client: slow, now: () => clock });
    expect(first).toMatchObject({ read: 100, created: 100, nextPage: 2 });
    expect(first.stopped).toContain("stopped after 2 minutes");
    const rest = await importAs(campaign.id, { client: slow, now: () => clock }, first.nextPage!);
    expect(rest).toMatchObject({ startPage: 2, read: 20, created: 20, nextPage: null, stopped: null });
    const full = await importAs(campaign.id);
    expect(full).toMatchObject({ read: 120, created: 0, already: 120 });
  });

  it("stops on a JustCall error part-way and keeps what it saved", async () => {
    const campaign = fake.addDialerCampaign({ name: "Flaky" });
    const numbers = Array.from({ length: 60 }, () => phone());
    numbers.forEach((p, i) => fake.addDialerContact(campaign.id, { phone: p, name: `Flaky Org ${i}` }));
    const failing: JustCallClient = {
      ...client,
      listDialerCampaignContacts: async (id, page) => {
        if (page === 1) fake.answerNext("GET", { status: 401, body: { status: "failed", message: "Unauthorized" } }, "/v2.1/sales_dialer/campaigns/contacts");
        return client.listDialerCampaignContacts(id, page);
      },
    };
    const result = await importAs(campaign.id, { client: failing });
    expect(result).toMatchObject({ read: 50, created: 50, nextPage: 1 });
    expect(result.stopped).toContain("JustCall refused the CRM's API key");
    expect(await leadsWithPhone(numbers[59])).toHaveLength(0);
  });

  it("counts only what was saved when a page's transaction fails, and the batch counts every contact read", async () => {
    const campaign = fake.addDialerCampaign({ name: "Breaks on page two" });
    const numbers = Array.from({ length: 70 }, () => phone());
    numbers.forEach((p, i) => fake.addDialerContact(campaign.id, { phone: p, name: `Break Org ${i}` }));
    const database = db();
    const real = database.transaction.bind(database);
    let calls = 0;
    const spy = vi.spyOn(database, "transaction").mockImplementation(((fn: Parameters<typeof real>[0], config?: Parameters<typeof real>[1]) => {
      calls++;
      // The second page writes everything, then fails before its commit.
      if (calls === 2) {
        return real(async (tx) => {
          await fn(tx);
          throw new Error("disk full");
        }, config);
      }
      return real(fn, config);
    }) as typeof database.transaction);
    let result;
    try {
      vi.spyOn(console, "error").mockImplementation(silent.error);
      result = await importAs(campaign.id);
    } finally {
      spy.mockRestore();
    }
    expect(result).toMatchObject({ read: 50, created: 50, already: 0, skipped: 0, nextPage: 1 });
    expect(result.items.filter((i) => i.outcome === "created")).toHaveLength(50);
    expect(result.stopped).toContain("nothing from the last page read was saved");
    expect(await leadsWithPhone(numbers[60])).toHaveLength(0);
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, result.batchId!));
    expect(batch).toMatchObject({ rowCount: 50, importedCount: 50 });

    // Continue from the failed page, then a full rerun finds everything saved.
    const rest = await importAs(campaign.id, {}, result.nextPage!);
    expect(rest).toMatchObject({ read: 20, created: 20 });
    const again = await importAs(campaign.id);
    expect(again).toMatchObject({ read: 70, created: 0, already: 70, batchId: null });
  });

  it("starts the batch's row count with the pages read before its first lead", async () => {
    const campaign = fake.addDialerCampaign({ name: "Known first" });
    const known = Array.from({ length: 50 }, () => phone());
    for (const p of known) await makeLead({ phone: p });
    known.forEach((p, i) => fake.addDialerContact(campaign.id, { phone: p, name: `Known first ${i}` }));
    const fresh = phone();
    fake.addDialerContact(campaign.id, { phone: fresh, name: "Fresh after a page" });
    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ read: 51, created: 1, already: 50 });
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, result.batchId!));
    expect(batch).toMatchObject({ rowCount: 51, importedCount: 1 });
  });
});

describe("reading JustCall's campaign contact list", () => {
  it("reads the company from a company field or a Company-like custom field, and stops on the last page", async () => {
    fake.answerNext(
      "GET",
      {
        status: 200,
        body: {
          status: "success",
          count: 3,
          total_count: 3,
          next_page_link: "",
          data: [
            { id: 11, name: "A Person", phone_number: "+16465550111", email: "a@x.org", company: "Top Company", custom_fields: [] },
            { id: "12", name: "B Person", phone_number: 16465550112, custom_fields: [{ key: 3, label: "Organization Name", type: "text", value: "Custom Org" }] },
            { name: "  ", phone_number: "", status: "DNCA", custom_fields: "not a list" },
            "junk",
          ],
        },
      },
      "/v2.1/sales_dialer/campaigns/contacts",
    );
    const page = await client.listDialerCampaignContacts("77", 0);
    expect(page).toEqual({
      more: false,
      totalCount: 3,
      contacts: [
        { id: "11", name: "A Person", company: "Top Company", phone: "+16465550111", email: "a@x.org", status: null },
        { id: "12", name: "B Person", company: "Custom Org", phone: "16465550112", email: null, status: null },
        { id: null, name: null, company: null, phone: null, email: null, status: "DNCA" },
      ],
    });
    const asked = fake.requests.at(-1)!.url;
    expect(Object.fromEntries(asked.searchParams)).toEqual({ campaign_id: "77", per_page: "50", page: "0", order: "asc" });
    await expect(client.listDialerCampaignContacts("abc", 0)).rejects.toMatchObject({ kind: "rejected" });
  });

  it("decides whether a full page has another after it from next_page_link, else total_count, else reads on", async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: `P ${i}`, phone_number: `+1646555${String(1000 + i)}` }));
    const answer = (body: Record<string, unknown>) =>
      fake.answerNext("GET", { status: 200, body: { status: "success", data: full, ...body } }, "/v2.1/sales_dialer/campaigns/contacts");

    answer({ next_page_link: "https://api.justcall.io/v2.1/sales_dialer/campaigns/contacts?page=1", total_count: 50 });
    expect((await client.listDialerCampaignContacts("77", 0)).more).toBe(true);
    answer({ next_page_link: "", total_count: 500 });
    expect((await client.listDialerCampaignContacts("77", 0)).more).toBe(false);
    // No next_page_link at all: total_count decides.
    answer({ total_count: 120 });
    expect((await client.listDialerCampaignContacts("77", 1)).more).toBe(true);
    answer({ total_count: 100 });
    expect((await client.listDialerCampaignContacts("77", 1)).more).toBe(false);
    // Neither: a full page means read the next (an empty page ends the import).
    answer({});
    expect((await client.listDialerCampaignContacts("77", 3)).more).toBe(true);
  });
});

describe("do-not-call numbers (rule 4)", () => {
  it("never creates or records a do-not-call lead's number, and the runner takes it out of the campaign", async () => {
    const campaign = fake.addDialerCampaign({ name: "With DNC", agentEmails: ["sehar@properlypr.com"] });
    const dnc = await makeLead({ status: "do_not_call" });
    const contact = fake.addDialerContact(campaign.id, { phone: dnc.lead.phone!, name: "Asked Not To" });

    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ created: 0, already: 0, skipped: 1 });
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call", leadId: null });
    expect(await leadsWithPhone(dnc.lead.phone!)).toHaveLength(1);
    expect(await dialerRows(dnc.lead.id)).toHaveLength(0);
    const [removal] = await removalsOf(dnc.lead.id);
    expect(removal).toMatchObject({ target: "sales_dialer", reason: "do_not_call", status: "queued", requestedById: admin.id });
    expect(removal.request).toEqual({
      campaigns: [{ campaignId: String(campaign.id), campaignName: "With DNC", phone: `+1${dnc.lead.phone}`, dialerContactId: String(contact.id) }],
    });

    await runOutreachRemovals(runnerDeps());
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
    const removed = fake.requests.find((r) => r.method === "DELETE" && r.url.pathname === "/v2.1/sales_dialer/campaigns/contact");
    expect(removed?.url.searchParams.get("contact_id")).toBe(String(contact.id));
    expect((await removalsOf(dnc.lead.id))[0]).toMatchObject({ status: "done" });
    const [row] = await historyOf(dnc.lead.id);
    expect(row).toMatchObject({ kind: "dialer_campaign_removed", source: "crm" });
    expect(row.note).toBe("Removed from Sales Dialer campaign “With DNC”: marked do not call.");
    // Still never recorded as in the campaign.
    expect(await dialerRows(dnc.lead.id)).toHaveLength(0);
  });

  it("counts a do-not-call lead in Trash too, and a paused lead's number the same way", async () => {
    const campaign = fake.addDialerCampaign({ name: "Blocked numbers" });
    const trashed = await makeLead({ status: "do_not_call" });
    await trashOrganization(trashed.org.id);
    const paused = await makeLead({ status: "new" });
    await db().insert(reviewItems).values({ organizationId: paused.org.id, leadId: paused.lead.id, reason: "dnc_phone", details: { phone: paused.lead.phone } });
    fake.addDialerContact(campaign.id, { phone: trashed.lead.phone!, name: "Trashed DNC" });
    fake.addDialerContact(campaign.id, { phone: paused.lead.phone!, name: "Paused One" });

    const result = await importAs(campaign.id);
    expect(result.items.map((i) => i.reason)).toEqual(["do_not_call", "paused"]);
    expect(await leadsWithPhone(trashed.lead.phone!)).toHaveLength(1);
    expect(await dialerRows(paused.lead.id)).toHaveLength(0);
    expect((await removalsOf(paused.lead.id))[0]).toMatchObject({ target: "sales_dialer", reason: "paused" });
    await runOutreachRemovals(runnerDeps());
    expect(fake.dialerPhones(campaign.id)).toEqual([]);
  });
});

describe("the backlog on Review (rule 2) and rule 5", () => {
  it("attaches open unmatched calls whose number the import gave a lead, and leaves the rest on Review", async () => {
    const campaign = fake.addDialerCampaign({ name: "Backlog", agentEmails: ["sehar@properlypr.com"] });
    const [imported, unknown] = [phone(), phone()];
    const earlier = await callTo(imported, { disposition: "ProperlyPR Sales: No Answer" });
    const stillUnknown = await callTo(unknown);
    const leadsBefore = (await db().select({ id: leads.id }).from(leads)).length;
    expect(earlier.matchStatus).toBe("unmatched");
    expect(await itemForCall(earlier.id)).toMatchObject({ resolvedAt: null });
    // Rule 5: calls made nothing by themselves.
    expect((await db().select({ id: leads.id }).from(leads)).length).toBe(leadsBefore);

    fake.addDialerContact(campaign.id, { phone: imported, name: "Backlog Org" });
    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ created: 1, callsAttached: 1, callsMore: false });

    const [made] = await leadsWithPhone(imported);
    const [call] = await db().select().from(calls).where(eq(calls.id, earlier.id));
    expect(call).toMatchObject({ leadId: made.lead.id, matchStatus: "matched", resolution: "attached" });
    const item = await itemForCall(earlier.id);
    expect(item?.resolvedAt).not.toBeNull();
    expect(item?.resolvedById).toBe(admin.id);
    expect(item?.details).toMatchObject({ resolvedVia: "campaign_import", resolvedLeadId: made.lead.id });
    const rows = await historyOf(made.lead.id);
    // The call lands on the timeline (its disposition applies as Attach does), after the import's row.
    expect(rows.at(-1)?.note).toContain("Imported from Sales Dialer campaign “Backlog”");
    expect(rows.some((r) => r.source === "justcall" && (r.note ?? "").includes("attached by the import of Sales Dialer campaign “Backlog”"))).toBe(true);

    // The unknown number stays on Review; a new call to it does too (rule 5).
    expect((await itemForCall(stillUnknown.id))?.resolvedAt).toBeNull();
    const another = await callTo(unknown);
    expect(another.matchStatus).toBe("unmatched");
    expect((await itemForCall(another.id))?.resolvedAt).toBeNull();
  });

  it("leaves a call whose number now matches several organizations on Review", async () => {
    const number = phone();
    const call = await callTo(number);
    await makeLead({ phone: number });
    await makeLead({ phone: number });
    const campaign = fake.addDialerCampaign({ name: "Shared already" });
    fake.addDialerContact(campaign.id, { phone: number, name: "Whoever" });
    const result = await importAs(campaign.id);
    expect(result).toMatchObject({ already: 1, callsAttached: 0 });
    expect((await itemForCall(call.id))?.resolvedAt).toBeNull();
  });
});

describe("Create lead from this call (rule 3)", () => {
  it("lets an admin make a New lead from the call, given to the rep who made it, and attaches the other calls to the number", async () => {
    const number = phone();
    const first = await callTo(number);
    const second = await callTo(number);
    const item = await itemForCall(first.id);
    expect(callContactName(first)).toBe("Pat Doe");

    const result = await createLeadFromCall(item!.id);
    expect(result).toMatchObject({ organizationName: "Pat Doe", alsoAttached: 1 });
    const [made] = await leadsWithPhone(number);
    expect(made.orgName).toBe("Pat Doe");
    expect(made.lead).toMatchObject({ personName: "Pat Doe", status: "new", assignedRepId: sehar.id });
    for (const c of [first, second]) {
      const [row] = await db().select().from(calls).where(eq(calls.id, c.id));
      expect(row.leadId).toBe(made.lead.id);
      expect((await itemForCall(c.id))?.resolvedAt).not.toBeNull();
    }
    expect((await itemForCall(first.id))?.resolvedById).toBe(admin.id);
    expect((await itemForCall(second.id))?.details).toMatchObject({ resolvedVia: "lead_from_call" });
    const history = await historyOf(made.lead.id);
    expect(history.at(-1)?.note).toBe(`Created from a JustCall call to (${number.slice(0, 3)}) ${number.slice(3, 6)}-${number.slice(6)} by ${admin.name}.`);
  });

  it("lets the rep who made the call do it, and refuses another rep on the server", async () => {
    const number = phone();
    const call = await callTo(number);
    const item = await itemForCall(call.id);

    session.user = eman;
    await expect(createLeadFromCall(item!.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await leadsWithPhone(number)).toHaveLength(0);

    session.user = sehar;
    const result = await createLeadFromCall(item!.id);
    expect(result.lead?.assignedRepId).toBe(sehar.id);
    expect((await leadsWithPhone(number))[0].lead).toMatchObject({ status: "new", assignedRepId: sehar.id });
    // Once only.
    await expect(createLeadFromCall(item!.id)).rejects.toBeInstanceOf(ConflictError);
    expect(await leadsWithPhone(number)).toHaveLength(1);
  });

  it("leaves a call from an agent who isn't a CRM user unassigned (admins only)", async () => {
    const number = phone();
    const call = await callTo(number, { agentEmail: "temp.caller@gmail.com" });
    const item = await itemForCall(call.id);
    session.user = sehar;
    await expect(createLeadFromCall(item!.id)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin;
    await createLeadFromCall(item!.id);
    expect((await leadsWithPhone(number))[0].lead.assignedRepId).toBeNull();
  });

  it("refuses a number on a do-not-call lead, or one an organization has now", async () => {
    const dncNumber = phone();
    const dncCall = await callTo(dncNumber);
    const dnc = await makeLead({ phone: dncNumber, status: "do_not_call" });
    await trashOrganization(dnc.org.id);
    await expect(createLeadFromCall((await itemForCall(dncCall.id))!.id)).rejects.toBeInstanceOf(InvalidInputError);
    expect((await leadsWithPhone(dncNumber)).length).toBe(1);

    const takenNumber = phone();
    const takenCall = await callTo(takenNumber);
    await makeLead({ phone: takenNumber });
    await expect(createLeadFromCall((await itemForCall(takenCall.id))!.id)).rejects.toBeInstanceOf(ConflictError);
    expect((await leadsWithPhone(takenNumber)).length).toBe(1);
  });

  it("is offered on Review to admins and the calling rep only", async () => {
    const number = phone();
    const call = await callTo(number);
    const find = async () =>
      (await listReviewItems({ reason: "unmatched_call" })).groups
        .flatMap((g) => g.items)
        .find((i) => i.call?.callId === call.id);
    session.user = sehar;
    expect(await find()).toMatchObject({ canResolve: true, call: { contactName: "Pat Doe", phone: number } });
    session.user = eman;
    expect(await find()).toBeUndefined();
    session.user = admin;
    expect((await find())?.canResolve).toBe(true);
    // Nothing was made by showing it.
    expect(await db().select().from(leads).where(and(eq(leads.phone, number), isNull(leads.deletedAt)))).toHaveLength(0);
  });
});
