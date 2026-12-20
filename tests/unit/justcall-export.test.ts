import { desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { describeJustCallExport, skipText } from "@/lib/justcall-export";
import { EMPTY_QUERY } from "@/lib/lead-query";
import type { LeadStatus } from "@/lib/status-values";
import { InvalidInputError, NotConfiguredError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { exportLeadsToJustCall, JUSTCALL_EXPORT_TIME_BUDGET_MS, justCallContactFor } from "@/server/justcall-export";
import { getLead, listLeads, markLeadDoNotCall } from "@/server/leads";
import { clearDoNotCall } from "@/server/do-not-call";
import { resolveReviewItem } from "@/server/review";
import { toEnvelope } from "@/server/events-postgres";
import { rehydrateEvent } from "@/server/live-transport";
import { createFakeJustCall } from "../helpers/fake-justcall";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.4: Export to JustCall, through the real server function against a
 * seeded in-memory database (requireUser() mocked as in outreach.test.ts) and
 * JustCall's API replaced by a fake `fetch` (tests/helpers/fake-justcall.ts).
 * No request leaves the test: the fake throws for any host but
 * api.justcall.io, and answers that host itself.
 *
 * The heart of it is done rules 2 and 5 ("dnc should also block calls and
 * export to justcall"): a do-not-call lead and a paused lead are refused on
 * the server, even when selected, even when the screen's pre-check is stale.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);
/** Makes the selection's pre-check (`outreachBlocks`) see nothing, so only the guard under the lock is left. */
const precheck = vi.hoisted(() => ({ blind: false }));

vi.mock("@/server/auth", () => ({
  requireUser: vi.fn(async () => {
    if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
    return session.user;
  }),
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));
/** Makes publishing the change after the commit fail once (the lead gone from view in between). */
const publish = vi.hoisted(() => ({ failNext: false }));
vi.mock("@/server/leads", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/leads")>();
  const { NotFoundError } = await import("@/server/errors");
  return {
    ...real,
    publishAppliedChange: vi.fn(async (...args: Parameters<typeof real.publishAppliedChange>) => {
      if (publish.failNext) {
        publish.failNext = false;
        throw new NotFoundError();
      }
      return real.publishAppliedChange(...args);
    }),
  };
});
vi.mock("@/server/outreach", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/outreach")>();
  return {
    ...real,
    outreachBlocks: vi.fn(async (...args: Parameters<typeof real.outreachBlocks>) =>
      precheck.blind ? new Map() : real.outreachBlocks(...args),
    ),
  };
});

const KEY = "unit-test-justcall-key";
const SECRET = "unit-test-justcall-secret";
const BASE = "https://crm.example.test";
const fake = createFakeJustCall({ key: KEY, secret: SECRET });

const db = setupTestDb();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

/** Letters only, so the list search never reads it as a phone. */
function tag(label = "Exportunit"): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}x`;
}

/** A number no seeded lead has. */
function phone(): string {
  n++;
  return `732555${String(2000 + n).padStart(4, "0")}`;
}

async function makeLead(
  values: {
    name?: string;
    repId?: string | null;
    status?: LeadStatus;
    doNotCall?: boolean;
    phone?: string | null;
    personName?: string | null;
    email?: string | null;
    emailAllowed?: "yes" | "no" | "unknown";
    ein?: string | null;
  } = {},
) {
  const name = values.name ?? tag();
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, ein: values.ein ?? "136008325", mailingAddress: "Main Office, 1 Test St" })
    .returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Maria Lopez Garcia" : values.personName,
      phone: values.phone === undefined ? phone() : values.phone,
      workingEmail: values.email === undefined ? "maria@example.org" : values.email,
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name };
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function historyOf(leadId: string) {
  return db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(desc(leadStatusHistory.createdAt));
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

const exportAs = (ids: string[]) => exportLeadsToJustCall(ids, { baseUrl: BASE });

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
  precheck.blind = false;
  publish.failNext = false;
  fake.reset();
  vi.stubEnv("JUSTCALL_API_KEY", KEY);
  vi.stubEnv("JUSTCALL_API_SECRET", SECRET);
  vi.stubGlobal("fetch", fake.fetch);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// --- Done rules 2 and 5: refused on the server ----------------------------------

describe("do-not-call and paused leads are never sent to JustCall (done rules 2 and 5)", () => {
  it("refuses a do-not-call lead even when selected, and sends JustCall nothing about it", async () => {
    const dnc = await makeLead({ status: "do_not_call" });
    const { result, events } = await capture(() => exportAs([dnc.lead.id]));
    expect(result).toMatchObject({ exported: 0, updated: 0, skipped: 1, stopped: null, leads: [] });
    expect(result.items).toEqual([
      { leadId: dnc.lead.id, organizationName: dnc.name, outcome: "skipped", reason: "do_not_call", message: null },
    ]);
    expect(fake.requests).toHaveLength(0);
    expect(await leadRow(dnc.lead.id)).toMatchObject({ justcallContactId: null, justcallExportedAt: null, justcallExportedById: null });
    expect((await historyOf(dnc.lead.id)).filter((h) => h.kind === "justcall_export")).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("refuses a lead whose flag stuck after its status moved on (the flag, not the status, decides)", async () => {
    const flagged = await makeLead({ status: "interested", doNotCall: true });
    const result = await exportAs([flagged.lead.id]);
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call" });
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses a lead paused by an open dnc_phone Review item, and sends it once the item is resolved", async () => {
    const paused = await makeLead();
    const [item] = await db()
      .insert(reviewItems)
      .values({ leadId: paused.lead.id, organizationId: paused.org.id, reason: "dnc_phone", details: {} })
      .returning();
    const refused = await exportAs([paused.lead.id]);
    expect(refused.items[0]).toMatchObject({ outcome: "skipped", reason: "paused", organizationName: paused.name });
    expect(fake.requests).toHaveLength(0);
    expect(await leadRow(paused.lead.id)).toMatchObject({ justcallContactId: null });

    await db().update(reviewItems).set({ resolvedAt: new Date(), resolvedById: admin.id }).where(eq(reviewItems.id, item.id));
    const sent = await exportAs([paused.lead.id]);
    expect(sent.items[0]).toMatchObject({ outcome: "exported" });
  });

  it("sends the others in a mixed selection and lists the refused ones with their reasons", async () => {
    const good = await makeLead();
    const dnc = await makeLead({ status: "do_not_call" });
    const paused = await makeLead();
    await db().insert(reviewItems).values({ leadId: paused.lead.id, organizationId: paused.org.id, reason: "dnc_phone", details: {} });
    const result = await exportAs([dnc.lead.id, good.lead.id, paused.lead.id]);
    expect(result.items.map((i) => [i.leadId, i.outcome, i.reason])).toEqual([
      [dnc.lead.id, "skipped", "do_not_call"],
      [good.lead.id, "exported", null],
      [paused.lead.id, "skipped", "paused"],
    ]);
    expect(fake.requestsAbout(dnc.lead.phone!)).toHaveLength(0);
    expect(fake.requestsAbout(paused.lead.phone!)).toHaveLength(0);
    expect(fake.requestsAbout(good.lead.phone!).length).toBeGreaterThan(0);
  });

  it("the guard under the lead's lock still refuses when the selection's pre-check is stale", async () => {
    // As if the lead was marked do not call after the pre-check read it.
    precheck.blind = true;
    const dnc = await makeLead({ status: "do_not_call" });
    const paused = await makeLead();
    await db().insert(reviewItems).values({ leadId: paused.lead.id, organizationId: paused.org.id, reason: "dnc_phone", details: {} });
    const result = await exportAs([dnc.lead.id, paused.lead.id]);
    expect(result.items.map((i) => i.reason)).toEqual(["do_not_call", "paused"]);
    expect(fake.requests).toHaveLength(0);
    expect(await leadRow(dnc.lead.id)).toMatchObject({ justcallContactId: null });
  });

  it("a lead marked do not call after it was exported is not sent again", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    expect((await exportAs([lead.id])).items[0].outcome).toBe("exported");
    await markLeadDoNotCall(lead.id, "Asked us to stop");
    fake.requests.length = 0;
    const again = await exportAs([lead.id]);
    expect(again.items[0]).toMatchObject({ outcome: "skipped", reason: "do_not_call" });
    expect(fake.requests).toHaveLength(0);
  });

  it("unit 2.4b: once another lead with the same phone is marked do not call, the lead is refused until its Review item is resolved", async () => {
    const number = phone();
    const marked = await makeLead({ repId: sehar.id, phone: number });
    const sharer = await makeLead({ repId: eman.id, phone: number });
    // Before the mark it is an ordinary lead and goes to JustCall.
    expect((await exportAs([sharer.lead.id])).items[0].outcome).toBe("exported");

    session.user = sehar;
    await markLeadDoNotCall(marked.lead.id, "Asked us never to call this number");
    fake.requests.length = 0;

    session.user = eman;
    const refused = await exportAs([sharer.lead.id]);
    expect(refused).toMatchObject({ exported: 0, updated: 0, skipped: 1 });
    expect(refused.items[0]).toMatchObject({ leadId: sharer.lead.id, outcome: "skipped", reason: "paused" });
    // The guard under the lead's lock refuses it too, without the selection's pre-check.
    precheck.blind = true;
    session.user = admin;
    expect((await exportAs([sharer.lead.id, marked.lead.id])).items.map((i) => i.reason)).toEqual(["paused", "do_not_call"]);
    precheck.blind = false;
    expect(fake.requests).toHaveLength(0);
    expect(fake.requestsAbout(number)).toHaveLength(0);
    expect((await historyOf(sharer.lead.id)).filter((h) => h.kind === "justcall_export")).toHaveLength(1);

    // Clearing the marked lead's flag doesn't lift the pause; resolving the item does.
    await clearDoNotCall(marked.lead.id, "Marked on the wrong record");
    expect((await exportAs([sharer.lead.id])).items[0]).toMatchObject({ outcome: "skipped", reason: "paused" });
    expect(fake.requests).toHaveLength(0);
    const [item] = await db().select().from(reviewItems).where(eq(reviewItems.leadId, sharer.lead.id));
    await resolveReviewItem(item.id);
    expect((await exportAs([sharer.lead.id])).items[0].outcome).toBe("updated");
  });
});

// --- Who may export ----------------------------------------------------------------

describe("who may export", () => {
  it("a rep exports their own and unassigned leads; another rep's is skipped without its name and never sent", async () => {
    const own = await makeLead({ repId: sehar.id });
    const unassigned = await makeLead();
    const other = await makeLead({ repId: eman.id });
    session.user = sehar;
    const result = await exportAs([own.lead.id, unassigned.lead.id, other.lead.id]);
    expect(result.items.map((i) => i.outcome)).toEqual(["exported", "exported", "skipped"]);
    expect(result.items[2]).toEqual({ leadId: other.lead.id, organizationName: null, outcome: "skipped", reason: "not_visible", message: null });
    expect(fake.requestsAbout(other.lead.phone!)).toHaveLength(0);
    expect(await leadRow(other.lead.id)).toMatchObject({ justcallContactId: null });
    // Exporting doesn't assign the unassigned lead to the rep.
    expect(await leadRow(unassigned.lead.id)).toMatchObject({ assignedRepId: null });
  });

  it("an admin exports any rep's lead", async () => {
    const other = await makeLead({ repId: eman.id });
    expect((await exportAs([other.lead.id])).items[0].outcome).toBe("exported");
  });

  it("leads in Trash, unknown ids and leads without a phone are skipped", async () => {
    const trashed = await makeLead();
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, trashed.lead.id));
    const noPhone = await makeLead({ phone: null });
    const result = await exportAs([trashed.lead.id, "not-a-uuid", "00000000-0000-4000-8000-000000000000", noPhone.lead.id]);
    expect(result.items.map((i) => [i.reason, i.organizationName])).toEqual([
      ["not_visible", null],
      ["not_visible", null],
      ["not_visible", null],
      ["no_phone", noPhone.name],
    ]);
    expect(fake.requests).toHaveLength(0);
  });

  it("signed-out and pending people are sent to sign in (requireUser) before anything happens", async () => {
    session.user = null;
    const { lead } = await makeLead();
    await expect(exportAs([lead.id])).rejects.toThrow(/NEXT_REDIRECT/);
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses an empty selection and one over the cap, saying how many", async () => {
    await expect(exportAs([])).rejects.toBeInstanceOf(InvalidInputError);
    const many = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const error = await exportAs(many).catch((e) => e);
    expect(error).toBeInstanceOf(InvalidInputError);
    expect(error.message).toContain("You selected 201 leads");
    expect(error.message).toContain("up to 200");
    expect(fake.requests).toHaveLength(0);
  });

  it("without the API key and secret: 'JustCall export is not set up on this server'", async () => {
    vi.stubEnv("JUSTCALL_API_KEY", "");
    const { lead } = await makeLead();
    const error = await exportAs([lead.id]).catch((e) => e);
    expect(error).toBeInstanceOf(NotConfiguredError);
    expect(error.message).toContain("JustCall export is not set up on this server");
    expect(fake.requests).toHaveLength(0);
  });
});

// --- What is sent and stored -----------------------------------------------------------

describe("the contact", () => {
  it("creates the contact with the person's name, the organization as company, +1 phone, email, and the CRM line in notes; no EIN or address", async () => {
    const { lead, org, name } = await makeLead({ repId: sehar.id, status: "interested" });
    session.user = sehar;
    const { result, events } = await capture(() => exportAs([lead.id]));
    expect(result).toMatchObject({ exported: 1, updated: 0, skipped: 0 });

    const lookups = fake.requests.filter((r) => r.method === "GET");
    expect(lookups).toHaveLength(1);
    expect(lookups[0].url.searchParams.get("contact_number")).toBe(`+1${lead.phone}`);
    const [create] = fake.requests.filter((r) => r.method === "POST");
    expect(create.body).toEqual({
      first_name: "Maria",
      last_name: "Lopez Garcia",
      contact_number: `+1${lead.phone}`,
      email: "maria@example.org",
      company: name,
      notes: `ProperlyPR CRM · Interested · Sehar · ${BASE}/organizations/${org.id}`,
      across_team: true,
    });
    const sent = JSON.stringify(fake.requests.map((r) => r.body));
    expect(sent).not.toContain("136008325");
    expect(sent).not.toContain("13-6008325");
    expect(sent).not.toContain("Main Office");
    expect(sent).not.toContain("|");
    expect(sent).not.toContain(KEY);

    // Stored on the lead, with a timeline row by the person who exported it.
    const row = await leadRow(lead.id);
    expect(row.justcallContactId).toBe(String(fake.contacts[0].id));
    expect(row.justcallExportedById).toBe(sehar.id);
    expect(row.justcallExportedAt).toBeInstanceOf(Date);
    expect(row.version).toBe(lead.version + 1);
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({
      kind: "justcall_export",
      changedById: sehar.id,
      fromStatus: "interested",
      toStatus: "interested",
      source: "manual",
      note: `Added to JustCall as a new contact (JustCall contact ${fake.contacts[0].id}).`,
    });

    // Published, so open screens show "In JustCall"; the result carries the lead too.
    expect(events).toHaveLength(1);
    const seen = eventForViewer(events[0], sehar);
    expect(seen).toMatchObject({ type: "lead.changed", lead: { id: lead.id, justcallExportedAt: row.justcallExportedAt!.toISOString() } });
    expect(seen).toMatchObject({ change: { kind: "justcall_export", actorName: "Sehar" } });
    expect(result.leads[0]).toMatchObject({ id: lead.id, justcallExportedAt: row.justcallExportedAt!.toISOString() });
    // Another instance rebuilds the same event from the database.
    expect(await rehydrateEvent(db(), toEnvelope(events[0], "another-instance"))).toEqual(events[0]);
    expect(await rehydrateEvent(db(), toEnvelope(events[0], "another-instance"))).toMatchObject({
      lead: { justcallExportedAt: row.justcallExportedAt!.toISOString() },
      change: { kind: "justcall_export" },
    });
    // And every reader of the lead has it.
    expect((await getLead(lead.id)).justcallExportedAt).toBe(row.justcallExportedAt!.toISOString());
    expect((await listLeads({ ...EMPTY_QUERY, q: name })).rows[0].justcallExportedAt).toBe(row.justcallExportedAt!.toISOString());
  });

  it("without a person name the organization is the name; with Email allowed No there is no email", async () => {
    const { lead, name } = await makeLead({ personName: null, emailAllowed: "no" });
    await exportAs([lead.id]);
    const [create] = fake.requests.filter((r) => r.method === "POST");
    expect(create.body).toMatchObject({ first_name: name, company: name, contact_number: `+1${lead.phone}` });
    expect(create.body).not.toHaveProperty("last_name");
    expect(create.body).not.toHaveProperty("email");
    expect(String(create.body!.notes)).toContain("· Unassigned ·");
  });

  it("builds the contact exactly as documented", () => {
    const base = {
      organizationId: "org-1",
      organizationName: "  EPILEPSY   INSTITUTE ",
      personName: "Pat",
      phone: "6095200900",
      workingEmail: "pat@example.org",
      emailAllowed: "unknown" as const,
      status: "requested_more_info" as const,
      repName: null,
    };
    expect(justCallContactFor(base, "https://crm.properlypr.com/")).toEqual({
      firstName: "Pat",
      lastName: "",
      phone: "+16095200900",
      email: "pat@example.org",
      company: "EPILEPSY INSTITUTE",
      notes: "ProperlyPR CRM · Requested more info · Unassigned · https://crm.properlypr.com/organizations/org-1",
    });
    expect(justCallContactFor({ ...base, personName: null, emailAllowed: "no" }, null)).toMatchObject({
      firstName: "EPILEPSY INSTITUTE",
      lastName: "",
      email: "",
      notes: "ProperlyPR CRM · Requested more info · Unassigned",
    });
  });

  it("words the result for the screens", () => {
    expect(describeJustCallExport({ exported: 2, updated: 0, skipped: 2 })).toBe("Exported 2 to JustCall, skipped 2.");
    expect(describeJustCallExport({ exported: 2, updated: 1, skipped: 0 })).toBe("Exported 2 to JustCall, updated 1 already there.");
    expect(describeJustCallExport({ exported: 0, updated: 1, skipped: 0 })).toBe("Updated 1 already in JustCall.");
    expect(describeJustCallExport({ exported: 0, updated: 1, skipped: 3 })).toBe("Updated 1 already in JustCall, skipped 3.");
    expect(describeJustCallExport({ exported: 0, updated: 0, skipped: 3 })).toBe("Nothing was sent to JustCall: skipped 3.");
    expect(skipText({ reason: "justcall_error", message: "JustCall refused it (HTTP 400): Invalid number" })).toBe(
      "JustCall error: JustCall refused it (HTTP 400): Invalid number",
    );
    expect(skipText({ reason: "do_not_call", message: null })).toBe("Do not call: never sent to JustCall");
  });

  it("re-exporting updates the stored contact instead of adding another", async () => {
    const { lead, name } = await makeLead();
    await exportAs([lead.id]);
    const id = (await leadRow(lead.id)).justcallContactId;
    fake.requests.length = 0;
    await db().update(leads).set({ status: "meeting_booked" }).where(eq(leads.id, lead.id));

    const again = await exportAs([lead.id]);
    expect(again).toMatchObject({ exported: 0, updated: 1 });
    expect(fake.requests.map((r) => r.method)).toEqual(["PUT"]);
    expect(fake.requests[0].body).toMatchObject({ id: Number(id), company: name, last_name: "Lopez Garcia" });
    expect(JSON.stringify(fake.requests[0].body)).toContain("Meeting booked");
    expect(fake.contacts).toHaveLength(1);
    const exports = (await historyOf(lead.id)).filter((h) => h.kind === "justcall_export");
    expect(exports).toHaveLength(2);
    expect(exports[0].note).toBe(`Updated its JustCall contact (JustCall contact ${id}).`);
  });

  it("finds a contact already in JustCall by its number and replaces its old name, without a duplicate", async () => {
    const { lead, name } = await makeLead({ personName: null });
    const old = fake.addContact({
      contact_number: `1${lead.phone}`,
      first_name: "Main",
      last_name: "Office EPILEPSY INSTITUTE | EIN 13-2608325",
    });
    const result = await exportAs([lead.id]);
    expect(result).toMatchObject({ exported: 0, updated: 1 });
    expect(fake.requests.map((r) => r.method)).toEqual(["GET", "PUT"]);
    expect(fake.contacts).toHaveLength(1);
    expect(fake.contacts[0]).toMatchObject({ id: old.id, first_name: name, last_name: "", company: name });
    expect((await leadRow(lead.id)).justcallContactId).toBe(String(old.id));
  });

  it("a stored contact JustCall no longer has: looks the number up, then creates", async () => {
    const { lead } = await makeLead();
    await db().update(leads).set({ justcallContactId: "424242" }).where(eq(leads.id, lead.id));
    const result = await exportAs([lead.id]);
    expect(result.items[0].outcome).toBe("exported");
    expect(fake.requests.map((r) => r.method)).toEqual(["PUT", "GET", "POST"]);
    expect((await leadRow(lead.id)).justcallContactId).toBe(String(fake.contacts[0].id));
  });

  it("only another contact's 'other number' matches: a contact of its own is created", async () => {
    const { lead } = await makeLead();
    fake.addContact({ contact_number: `+1${lead.phone}`, parent_contact_id: 12 });
    expect((await exportAs([lead.id])).items[0].outcome).toBe("exported");
    expect(fake.requests.map((r) => r.method)).toEqual(["GET", "POST"]);
  });
});

// --- Failures ----------------------------------------------------------------------------

describe("when JustCall fails", () => {
  it("one lead refused by JustCall is skipped with its message, nothing stored for it, and the rest go on", async () => {
    const first = await makeLead();
    const second = await makeLead();
    fake.answerNext("POST", { status: 400, body: { status: "failed", message: "Invalid contact number" } });
    const { result, events } = await capture(() => exportAs([first.lead.id, second.lead.id]));
    expect(result.items[0]).toMatchObject({ outcome: "skipped", reason: "justcall_error", organizationName: first.name });
    expect(result.items[0].message).toContain("Invalid contact number");
    expect(result.items[1]).toMatchObject({ outcome: "exported" });
    expect(result.stopped).toBeNull();
    expect(await leadRow(first.lead.id)).toMatchObject({ justcallContactId: null, justcallExportedAt: null, version: first.lead.version });
    expect((await historyOf(first.lead.id)).filter((h) => h.kind === "justcall_export")).toHaveLength(0);
    expect(events).toHaveLength(1);
  });

  it("a refused API key stops the export: the rest are listed as not sent, and the key never appears", async () => {
    const leadsToSend = [await makeLead(), await makeLead(), await makeLead()];
    vi.stubEnv("JUSTCALL_API_SECRET", "wrong-secret");
    const result = await exportAs(leadsToSend.map((l) => l.lead.id));
    expect(result.items.map((i) => i.reason)).toEqual(["justcall_error", "not_sent", "not_sent"]);
    expect(result.stopped).toContain("JUSTCALL_API_KEY");
    expect(result.items[2].message).toBe(result.stopped);
    expect(fake.requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain("wrong-secret");
  });

  it("JustCall's hourly rate limit used up stops the export with when to try again", async () => {
    const [a, b] = [await makeLead(), await makeLead()];
    fake.answerNext("GET", {
      status: 429,
      body: { status: "failed", message: "Too Many Requests" },
      headers: { "x-rate-limit-remaining": "0", "x-rate-limit-reset": "1200", "x-rate-limit-burst-remaining": "40" },
    });
    const result = await exportAs([a.lead.id, b.lead.id]);
    expect(result.items.map((i) => i.reason)).toEqual(["justcall_error", "not_sent"]);
    expect(result.stopped).toMatch(/hourly API limit/);
    expect(fake.requests).toHaveLength(1);
  });

  it("stops when the time budget is spent, listing the leads not reached", async () => {
    const [a, b, c] = [await makeLead(), await makeLead(), await makeLead()];
    let t = 0;
    const result = await exportLeadsToJustCall(
      [a.lead.id, b.lead.id, c.lead.id],
      { baseUrl: BASE },
      {
        // Each read of the clock is 90 s later, as if JustCall's rate limit slowed every request.
        now: () => (t += JUSTCALL_EXPORT_TIME_BUDGET_MS * 0.75),
      },
    );
    expect(result.items.map((i) => i.outcome)).toEqual(["exported", "skipped", "skipped"]);
    expect(result.items[1]).toMatchObject({ reason: "not_sent" });
    expect(result.stopped).toMatch(/stopped after 2 minutes/);
  });

  it("an export already saved still counts as exported if the change can't be published after it", async () => {
    const [a, b] = [await makeLead(), await makeLead()];
    publish.failNext = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { result, events } = await capture(() => exportAs([a.lead.id, b.lead.id]));
      expect(result.items[0]).toMatchObject({ outcome: "exported", reason: null, organizationName: a.name });
      expect(result.items[1]).toMatchObject({ outcome: "exported" });
      expect(result).toMatchObject({ exported: 2, skipped: 0 });
      expect(result.leads.map((l) => l.id)).toEqual([b.lead.id]);
      expect(await leadRow(a.lead.id)).toMatchObject({ justcallExportedById: admin.id });
      expect(events).toHaveLength(1);
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});
