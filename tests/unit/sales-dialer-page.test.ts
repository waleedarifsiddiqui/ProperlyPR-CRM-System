import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, leadDialerCampaigns, leads, organizations, users } from "@/db/schema";
import {
  callOutcome,
  dialerCampaignHref,
  dialerPhoneLabel,
  dialerRemovedLabel,
  parseDialerCampaignParam,
  removedBucket,
  removedSummary,
  totalRemoved,
} from "@/lib/sales-dialer-page";
import type { LeadStatus } from "@/lib/status-values";
import { createJustCallClient, type JustCallClient } from "@/server/justcall-api";
import { markLeadDoNotCall } from "@/server/leads";
import { setOutreachRemovalSchedulerForTests } from "@/server/outreach-removal-queue";
import { runOutreachRemovals } from "@/server/outreach-removals";
import { addLeadsToDialerCampaign, resetDialerCampaignCache } from "@/server/sales-dialer";
import { getDialerCampaign, listDialerCampaigns, loadDialerCampaign } from "@/server/sales-dialer-page";
import { trashOrganization } from "@/server/trash";
import { createFakeJustCall } from "../helpers/fake-justcall";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.18, the Sales Dialer page (docs/done/sales-dialer-page.md 1–4 and
 * all-features.md): the real server functions (src/server/sales-dialer-page.ts)
 * against an in-memory database. Rows are written directly in the shapes
 * 2.16, 2.17 and 2.12 leave, and once through 2.16's real add and 2.12's real
 * removal against the fake JustCall, so the page is checked against what
 * those paths actually write.
 *
 * - rule 1: the campaigns (name, leads in it now, removed and why, last
 *   added), counted per lead; a campaign's leads (organization, person,
 *   phone, who added it and when, status, last call outcome), removed ones
 *   apart with the reason; reps only their own leads, admins everything.
 * - rule 2: nothing is asked of JustCall (fetch is never called).
 * - rule 3: nothing is written by reading the page.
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
let n = 0;

function unique(label = "sd"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/** A JustCall-style campaign id nobody else's test uses. */
function campaignId(): string {
  n++;
  return String(900000 + n * 7 + Math.floor(Math.random() * 5));
}

function phone(): string {
  n++;
  return `609557${String(1000 + n).padStart(4, "0")}`;
}

async function makeLead(values: { repId?: string | null; status?: LeadStatus; doNotCall?: boolean; trashed?: boolean; name?: string } = {}) {
  const name = values.name ?? `Dialer Org ${unique()}`;
  const deletedAt = values.trashed ? new Date() : null;
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, deletedAt })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria López",
      phone: phone(),
      status: values.status ?? "interested",
      doNotCall: values.doNotCall ?? false,
      assignedRepId: values.repId ?? null,
      deletedAt,
    })
    .returning();
  return { org, lead, name };
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

async function inCampaign(
  leadId: string,
  campaign: string,
  values: { name?: string; phone?: string; by?: string | null; addedAt?: Date; removedAt?: Date | null; reason?: string | null } = {},
) {
  const [row] = await db()
    .insert(leadDialerCampaigns)
    .values({
      leadId,
      campaignId: campaign,
      campaignName: values.name ?? `Campaign ${campaign}`,
      phone: values.phone ?? `+1${phone()}`,
      addedById: values.by === undefined ? admin.id : values.by,
      addedAt: values.addedAt ?? new Date(),
      removedAt: values.removedAt ?? null,
      removedReason: values.removedAt ? (values.reason === undefined ? "do_not_call" : values.reason) : null,
    })
    .returning();
  return row;
}

async function callOn(leadId: string, values: { disposition?: string | null; startedAt?: Date | null; agentUserId?: string | null; missed?: boolean; callType?: string | null; missedReason?: string | null } = {}) {
  await db()
    .insert(calls)
    .values({
      source: "justcall",
      justcallCallId: unique("call"),
      leadId,
      matchStatus: "matched",
      disposition: values.disposition ?? null,
      startedAt: values.startedAt === undefined ? new Date() : values.startedAt,
      agentUserId: values.agentUserId ?? null,
      missed: values.missed ?? false,
      callType: values.callType ?? null,
      missedReason: values.missedReason ?? null,
      direction: "outgoing",
    });
}

async function campaignIn(id: string) {
  return (await listDialerCampaigns()).campaigns.find((c) => c.id === id);
}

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
});

beforeEach(() => {
  session.user = admin;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// --- Pure rules -----------------------------------------------------------------------

describe("the page's small rules", () => {
  it("reads the campaign in the URL: JustCall's numeric ids only", () => {
    expect(parseDialerCampaignParam("12345")).toBe("12345");
    expect(parseDialerCampaignParam(" 77 ")).toBe("77");
    expect(parseDialerCampaignParam(["9", "10"])).toBe("9");
    expect(parseDialerCampaignParam(undefined)).toBeNull();
    expect(parseDialerCampaignParam("")).toBeNull();
    expect(parseDialerCampaignParam("12a")).toBeNull();
    expect(parseDialerCampaignParam("' or 1=1 --")).toBeNull();
    expect(parseDialerCampaignParam("1".repeat(21))).toBeNull();
    expect(dialerCampaignHref("42")).toBe("/sales-dialer?campaign=42");
    expect(dialerCampaignHref(null)).toBe("/sales-dialer");
  });

  it("words the removals: per reason, in a fixed order, zeros left out", () => {
    expect(removedSummary({ doNotCall: 0, paused: 0, trashed: 0, other: 0 })).toBe("None");
    expect(removedSummary({ doNotCall: 2, paused: 0, trashed: 1, other: 0 })).toBe("3: 2 do not call, 1 moved to Trash");
    expect(removedSummary({ doNotCall: 0, paused: 1, trashed: 0, other: 1 })).toBe("2: 1 outreach paused, 1 other");
    expect(totalRemoved({ doNotCall: 1, paused: 2, trashed: 3, other: 4 })).toBe(10);
    expect(removedBucket("do_not_call")).toBe("doNotCall");
    expect(removedBucket("paused")).toBe("paused");
    expect(removedBucket("trashed")).toBe("trashed");
    expect(removedBucket(null)).toBe("other");
    expect(dialerRemovedLabel("do_not_call")).toBe("Do not call");
    expect(dialerRemovedLabel("paused")).toBe("Outreach paused");
    expect(dialerRemovedLabel("trashed")).toBe("Moved to Trash");
    expect(dialerRemovedLabel(null)).toBe("Reason not recorded");
  });

  it("words the last call: the disposition, else missed and why, else no disposition; numbers as (609) 555-0100", () => {
    expect(callOutcome({ disposition: " Interested ", missed: false, callType: null, missedReason: null })).toBe("Interested");
    expect(callOutcome({ disposition: null, missed: true, callType: "voicemail", missedReason: null })).toBe("Missed · Voicemail left");
    expect(callOutcome({ disposition: "", missed: true, callType: "missed", missedReason: null })).toMatch(/^Missed/);
    expect(callOutcome({ disposition: null, missed: false, callType: "answered", missedReason: null })).toBe("No disposition");
    expect(dialerPhoneLabel("+16095550100")).toBe("(609) 555-0100");
    expect(dialerPhoneLabel("weird")).toBe("weird");
  });
});

// --- Rule 1: the campaign list -------------------------------------------------------------

describe("the campaign list (rule 1)", () => {
  it("lists each campaign once with its leads in it now, removed by reason, and when a lead was last added, counted per lead", async () => {
    const id = campaignId();
    const a = await makeLead({ repId: sehar.id });
    const b = await makeLead({ repId: eman.id });
    const c = await makeLead({ repId: null });
    const d = await makeLead({ repId: sehar.id, doNotCall: true, status: "do_not_call" });
    const e = await makeLead({ repId: eman.id, trashed: true });
    const f = await makeLead({ repId: null });
    // a: two open rows (its phone was edited and it was added again): one lead.
    await inCampaign(a.lead.id, id, { addedAt: minutesAgo(50), name: "Spring old name" });
    await inCampaign(a.lead.id, id, { addedAt: minutesAgo(40), name: "Spring old name" });
    await inCampaign(b.lead.id, id, { addedAt: minutesAgo(30) });
    // c: removed once, added again later: in it now, not removed.
    await inCampaign(c.lead.id, id, { addedAt: minutesAgo(100), removedAt: minutesAgo(90), reason: "paused" });
    const last = minutesAgo(5);
    await inCampaign(c.lead.id, id, { addedAt: last, name: "Spring calls" });
    await inCampaign(d.lead.id, id, { addedAt: minutesAgo(80), removedAt: minutesAgo(70), reason: "do_not_call" });
    await inCampaign(e.lead.id, id, { addedAt: minutesAgo(80), removedAt: minutesAgo(60), reason: "trashed" });
    await inCampaign(f.lead.id, id, { addedAt: minutesAgo(80), removedAt: minutesAgo(60), reason: "paused" });

    const campaign = await campaignIn(id);
    expect(campaign).toEqual({
      id,
      // The name JustCall gave it at the latest add.
      name: "Spring calls",
      inNow: 3,
      removed: { doNotCall: 1, paused: 1, trashed: 1, other: 0 },
      lastAddedAt: last.toISOString(),
    });
  });

  it("puts the most recently added-to campaign first", async () => {
    const older = campaignId();
    const newer = campaignId();
    const { lead } = await makeLead();
    await inCampaign(lead.id, newer, { addedAt: new Date(Date.now() + 60_000) });
    await inCampaign(lead.id, older, { addedAt: new Date(Date.now() + 30_000) });
    const ids = (await listDialerCampaigns()).campaigns.map((c) => c.id);
    expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));
    expect(ids.indexOf(newer)).toBe(0);
  });

  it("shows a rep only the campaigns holding their own leads, counted over their own leads; an admin everything", async () => {
    const shared = campaignId();
    const emansOnly = campaignId();
    const unassignedOnly = campaignId();
    const mine = await makeLead({ repId: sehar.id });
    const mineRemoved = await makeLead({ repId: sehar.id });
    const hers = await makeLead({ repId: eman.id });
    const nobody = await makeLead({ repId: null });
    await inCampaign(mine.lead.id, shared, { addedAt: minutesAgo(20) });
    await inCampaign(mineRemoved.lead.id, shared, { addedAt: minutesAgo(30), removedAt: minutesAgo(10), reason: "do_not_call" });
    await inCampaign(hers.lead.id, shared, { addedAt: minutesAgo(1) });
    await inCampaign(nobody.lead.id, shared, { addedAt: minutesAgo(2) });
    await inCampaign(hers.lead.id, emansOnly);
    await inCampaign(nobody.lead.id, unassignedOnly);

    session.user = sehar;
    const list = await listDialerCampaigns();
    expect(list.forAdmin).toBe(false);
    expect(list.campaigns.map((c) => c.id)).toContain(shared);
    expect(list.campaigns.map((c) => c.id)).not.toContain(emansOnly);
    expect(list.campaigns.map((c) => c.id)).not.toContain(unassignedOnly);
    expect(list.campaigns.find((c) => c.id === shared)).toMatchObject({
      inNow: 1,
      removed: { doNotCall: 1, paused: 0, trashed: 0, other: 0 },
      // Her own latest add, not Eman's later one.
      lastAddedAt: (await db().select().from(leadDialerCampaigns).where(eq(leadDialerCampaigns.leadId, mine.lead.id)))[0].addedAt.toISOString(),
    });

    session.user = eman;
    expect((await campaignIn(shared))?.inNow).toBe(1);
    expect(await campaignIn(emansOnly)).toBeDefined();
    expect(await campaignIn(unassignedOnly)).toBeUndefined();

    session.user = admin;
    const all = await listDialerCampaigns();
    expect(all.forAdmin).toBe(true);
    expect(all.campaigns.find((c) => c.id === shared)).toMatchObject({ inNow: 3, removed: { doNotCall: 1 } });
    expect(all.campaigns.map((c) => c.id)).toEqual(expect.arrayContaining([emansOnly, unassignedOnly]));
  });

  it("a rep with no lead in any campaign gets an empty list", async () => {
    await db().insert(users).values({ email: "newrep@properlypr.com", name: "New Rep", role: "rep", status: "approved" });
    session.user = await userByEmail(db(), "newrep@properlypr.com");
    expect(await listDialerCampaigns()).toEqual({ campaigns: [], forAdmin: false });
  });

  it("needs a signed-in, approved person", async () => {
    session.user = null;
    await expect(listDialerCampaigns()).rejects.toThrow(/sign-in/);
    await expect(getDialerCampaign("1")).rejects.toThrow(/sign-in/);
  });
});

// --- Rule 1: one campaign's leads --------------------------------------------------------

describe("a campaign's leads (rule 1)", () => {
  it("lists each lead with organization, person, phone, who added it and when, status and last call; removed ones apart with the reason", async () => {
    const id = campaignId();
    const now = await makeLead({ repId: sehar.id, status: "callback_requested", name: `Now Org ${unique()}` });
    const gone = await makeLead({ repId: sehar.id, status: "do_not_call", doNotCall: true, name: `Gone Org ${unique()}` });
    const imported = await makeLead({ repId: null, status: "new" });
    const addedAt = minutesAgo(45);
    const number = `+1${now.lead.phone}`;
    await inCampaign(now.lead.id, id, { addedAt, by: sehar.id, phone: number, name: "Autumn" });
    await inCampaign(gone.lead.id, id, { addedAt: minutesAgo(90), removedAt: minutesAgo(15), reason: "do_not_call", by: admin.id });
    await inCampaign(imported.lead.id, id, { addedAt: minutesAgo(60), by: null });
    // Calls on `now`: the newest by start time wins, whatever order they arrived in.
    await callOn(now.lead.id, { disposition: "No answer", startedAt: minutesAgo(30) });
    await callOn(now.lead.id, { disposition: "Callback requested", startedAt: minutesAgo(10) });
    await callOn(now.lead.id, { disposition: "Old", startedAt: minutesAgo(300) });
    await callOn(gone.lead.id, { disposition: "Do not call", startedAt: minutesAgo(20) });

    const detail = (await getDialerCampaign(id))!;
    expect(detail.campaign).toMatchObject({ id, name: "Autumn", inNow: 2, removed: { doNotCall: 1, paused: 0, trashed: 0, other: 0 } });
    expect(detail.inNow.map((l) => l.leadId)).toEqual([now.lead.id, imported.lead.id]);
    expect(detail.inNow[0]).toEqual({
      leadId: now.lead.id,
      organizationId: now.org.id,
      organizationName: now.name,
      personName: "Maria López",
      phones: [number],
      status: "callback_requested",
      doNotCall: false,
      inTrash: false,
      addedBy: "Sehar",
      addedAt: addedAt.toISOString(),
      removedAt: null,
      removedReason: null,
      lastCall: { outcome: "Callback requested", at: expect.any(String) },
    });
    expect(new Date(detail.inNow[0].lastCall!.at).getTime()).toBeGreaterThan(minutesAgo(11).getTime());
    // Nobody recorded as adding it; no calls yet.
    expect(detail.inNow[1]).toMatchObject({ addedBy: null, lastCall: null, status: "new" });
    expect(detail.removed).toHaveLength(1);
    expect(detail.removed[0]).toMatchObject({
      leadId: gone.lead.id,
      organizationName: gone.name,
      status: "do_not_call",
      doNotCall: true,
      removedReason: "do_not_call",
      addedBy: "Waleed",
      lastCall: { outcome: "Do not call" },
    });
    expect(detail.removed[0].removedAt).not.toBeNull();
  });

  it("shows a lead once with every number the CRM put in the campaign for it", async () => {
    const id = campaignId();
    const { lead } = await makeLead();
    await inCampaign(lead.id, id, { phone: "+16095550001", addedAt: minutesAgo(20) });
    await inCampaign(lead.id, id, { phone: "+16095550002", addedAt: minutesAgo(10) });
    const detail = (await getDialerCampaign(id))!;
    expect(detail.inNow).toHaveLength(1);
    expect(detail.inNow[0].phones.sort()).toEqual(["+16095550001", "+16095550002"]);
    expect(detail.removed).toEqual([]);
  });

  it("marks a lead in Trash; a rep sees the last call on it only if they made it", async () => {
    const id = campaignId();
    const trashed = await makeLead({ repId: sehar.id, trashed: true });
    await inCampaign(trashed.lead.id, id, { removedAt: minutesAgo(1), reason: "trashed" });
    await callOn(trashed.lead.id, { disposition: "Eman's call", startedAt: minutesAgo(5), agentUserId: eman.id });
    await callOn(trashed.lead.id, { disposition: "Sehar's call", startedAt: minutesAgo(50), agentUserId: sehar.id });

    session.user = sehar;
    const asRep = (await getDialerCampaign(id))!;
    expect(asRep.removed[0]).toMatchObject({ inTrash: true, removedReason: "trashed", lastCall: { outcome: "Sehar's call" } });
    expect(asRep.campaign.removed.trashed).toBe(1);

    session.user = admin;
    expect((await getDialerCampaign(id))!.removed[0].lastCall).toMatchObject({ outcome: "Eman's call" });
  });

  it("is not found for a rep with none of their own leads in it, an unknown campaign, or an id that isn't JustCall's", async () => {
    const id = campaignId();
    const hers = await makeLead({ repId: eman.id });
    const nobody = await makeLead({ repId: null });
    await inCampaign(hers.lead.id, id);
    await inCampaign(nobody.lead.id, id);

    session.user = sehar;
    expect(await getDialerCampaign(id)).toBeNull();
    session.user = eman;
    const asEman = (await getDialerCampaign(id))!;
    expect(asEman.inNow.map((l) => l.leadId)).toEqual([hers.lead.id]);
    expect(asEman.campaign.inNow).toBe(1);

    session.user = admin;
    expect((await getDialerCampaign(id))!.inNow).toHaveLength(2);
    expect(await getDialerCampaign("999999999999")).toBeNull();
    expect(await getDialerCampaign("1 or 1=1")).toBeNull();
    expect(await getDialerCampaign("")).toBeNull();
  });

  it("shows a missed call without a disposition as missed", async () => {
    const id = campaignId();
    const { lead } = await makeLead();
    await inCampaign(lead.id, id);
    await callOn(lead.id, { disposition: null, missed: true, callType: "voicemail" });
    expect((await getDialerCampaign(id))!.inNow[0].lastCall?.outcome).toBe("Missed · Voicemail left");
  });
});

// --- Rules 2 and 3: read only, nothing from JustCall --------------------------------------

describe("read only, from the CRM's own records (rules 2 and 3)", () => {
  it("never calls JustCall (or anything else over the network) and writes nothing", async () => {
    const id = campaignId();
    const { lead } = await makeLead({ repId: sehar.id });
    await inCampaign(lead.id, id);
    await callOn(lead.id, { disposition: "Interested" });
    const fetchSpy = vi.fn(async () => {
      throw new Error("no network on the Sales Dialer page");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const before = {
      rows: await db().select().from(leadDialerCampaigns).where(eq(leadDialerCampaigns.leadId, lead.id)),
      lead: (await db().select().from(leads).where(eq(leads.id, lead.id)))[0],
    };
    for (const who of [admin, sehar]) {
      session.user = who;
      await listDialerCampaigns();
      await getDialerCampaign(id);
    }
    await loadDialerCampaign(db(), admin, id);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await db().select().from(leadDialerCampaigns).where(eq(leadDialerCampaigns.leadId, lead.id))).toEqual(before.rows);
    expect((await db().select().from(leads).where(eq(leads.id, lead.id)))[0]).toEqual(before.lead);
  });

  it("imports no JustCall client and no action: the page's server code reads the database only", () => {
    const source = readFileSync(path.join(process.cwd(), "src/server/sales-dialer-page.ts"), "utf8");
    expect(source).not.toMatch(/justcall-api|from "\.\/sales-dialer"|outreach-removals|fetch\(/);
    expect(source).not.toMatch(/\.(insert|update|delete)\(/);
    const screen = readFileSync(path.join(process.cwd(), "src/components/sales-dialer/dialer-campaigns.tsx"), "utf8");
    expect(screen).not.toMatch(/@\/app\/actions|tel:|justcall:\/\//);
  });
});

// --- Against what 2.16's add and 2.12's removal really write ------------------------------

describe("the page against 2.16's Add to Sales Dialer and 2.12's removal", () => {
  const KEY = "unit-test-dialer-page-key";
  const SECRET = "unit-test-dialer-page-secret";
  const fake = createFakeJustCall({ key: KEY, secret: SECRET });
  let client: JustCallClient;

  beforeEach(() => {
    client = createJustCallClient({ apiKey: KEY, apiSecret: SECRET, baseUrl: "https://api.justcall.io", fetch: fake.fetch, sleep: async () => {} });
    fake.reset();
    resetDialerCampaignCache();
    setOutreachRemovalSchedulerForTests(() => {});
    vi.stubEnv("JUSTCALL_API_KEY", KEY);
    vi.stubEnv("JUSTCALL_API_SECRET", SECRET);
    vi.stubGlobal("fetch", fake.fetch);
  });

  afterEach(() => {
    setOutreachRemovalSchedulerForTests(null);
  });

  it("shows leads a rep added, then one marked do not call and one moved to Trash as removed, with the reasons", async () => {
    const campaign = fake.addDialerCampaign({ name: "Real path campaign", agentEmails: ["sehar@properlypr.com"] });
    const stays = await makeLead({ repId: sehar.id });
    const dnc = await makeLead({ repId: sehar.id });
    const trash = await makeLead({ repId: sehar.id });
    session.user = sehar;
    const result = await addLeadsToDialerCampaign([stays.lead.id, dnc.lead.id, trash.lead.id], String(campaign.id), {
      baseUrl: "https://crm.example.test",
    });
    expect(result).toMatchObject({ added: 3, skipped: 0 });

    const id = String(campaign.id);
    expect(await campaignIn(id)).toMatchObject({ name: "Real path campaign", inNow: 3, removed: { doNotCall: 0, paused: 0, trashed: 0, other: 0 } });

    await markLeadDoNotCall(dnc.lead.id, "Asked us to stop");
    await trashOrganization(trash.org.id);
    let clock = Date.now() + 1_000;
    await runOutreachRemovals({
      db: db(),
      justcall: client,
      now: () => new Date(clock),
      sleep: async (ms) => {
        clock += ms;
      },
      log: { warn: () => {}, error: () => {} },
    });

    // Reading the page asks JustCall nothing.
    fake.requests.length = 0;
    expect(await campaignIn(id)).toMatchObject({ inNow: 1, removed: { doNotCall: 1, paused: 0, trashed: 1, other: 0 } });
    const detail = (await getDialerCampaign(id))!;
    expect(detail.inNow.map((l) => [l.leadId, l.addedBy, l.phones])).toEqual([[stays.lead.id, "Sehar", [`+1${stays.lead.phone}`]]]);
    expect(detail.removed.map((l) => [l.leadId, l.removedReason, l.inTrash]).sort()).toEqual(
      [
        [dnc.lead.id, "do_not_call", false],
        [trash.lead.id, "trashed", true],
      ].sort(),
    );
    expect(fake.requests).toHaveLength(0);
  });
});
