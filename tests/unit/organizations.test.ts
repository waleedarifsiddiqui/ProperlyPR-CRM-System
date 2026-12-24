import { and, desc, eq, isNull } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { importBatches, leadStatusHistory, leads, organizations, reviewItems, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { parseCsv } from "@/lib/csv";
import { EMPTY_QUERY, type LeadQuery } from "@/lib/lead-query";
import { describeFields, parseOrganizationEdit } from "@/lib/organization-record";
import { easternDate } from "@/lib/time";
import { InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { assignRep, changeLeadStatus, exportLeadsCsv, listBoardLeads, listLeads } from "@/server/leads";
import { getOrganizationRecord, updateOrganizationDetails } from "@/server/organizations";
import { listTeam } from "@/server/team";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 1.5: the organization record (read, visibility, Trash, review items,
 * editing), the rep filter's team list, the Overdue filter and do-not-call,
 * and the hidden-row events for bulk reassignment. Server functions run
 * against a seeded in-memory database with `requireUser()` mocked, as in
 * leads.test.ts.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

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

const db = setupTestDb();
const NOW = new Date();
const TODAY = easternDate(NOW);

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

const q = (overrides: Partial<LeadQuery> = {}): LeadQuery => ({ ...EMPTY_QUERY, ...overrides });

/** A fresh organization with one lead, so each test changes its own. */
async function makeOrg(
  values: { repId?: string | null; doNotCall?: boolean; status?: "new" | "voicemail" | "do_not_call"; dueDate?: string | null; ein?: string | null } = {},
) {
  const name = `Record test ${++n}`;
  const [org] = await db()
    .insert(organizations)
    .values({ name, industry: "Nonprofit", ein: values.ein ?? null, assignedRepId: values.repId ?? null, website: "https://example.org" })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: `20155${String(10000 + n).padStart(5, "0")}`,
      workingEmail: "pat@example.org",
      emailAllowed: "yes",
      importedStatus: "Cold calls",
      workTab: "Cold Call Sequence",
      nextStep: "Cold call 2",
      status: values.status ?? "new",
      doNotCall: values.doNotCall ?? values.status === "do_not_call",
      dueDate: values.dueDate ?? null,
      assignedRepId: values.repId ?? null,
    })
    .returning();
  await db().insert(leadStatusHistory).values({ leadId: lead.id, kind: "status_change", fromStatus: null, toStatus: lead.status, source: "import" });
  return { org, lead, name };
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: NOW, env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
});

describe("the organization record", () => {
  it("refuses when nobody is signed in", async () => {
    const { org } = await makeOrg();
    session.user = null;
    await expect(getOrganizationRecord(org.id)).rejects.toThrow("NEXT_REDIRECT");
    await expect(updateOrganizationDetails(org.id, { name: "X" })).rejects.toThrow("NEXT_REDIRECT");
  });

  it("gives an admin every field, the lead with its timeline, and edit rights", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id, ein: "237057664" });
    const record = await getOrganizationRecord(org.id);
    expect(record.state).toBe("ready");
    if (record.state !== "ready") return;
    expect(record.organization).toMatchObject({ id: org.id, name: org.name, ein: "237057664", website: "https://example.org", assignedRepName: "Sehar" });
    expect(record.lead).toMatchObject({ id: lead.id, personName: "Pat Doe", importedStatus: "Cold calls", workTab: "Cold Call Sequence", nextStep: "Cold call 2" });
    expect(record.lead?.timeline.length).toBe(1);
    expect(record.canEdit).toBe(true);
  });

  it("lets a rep see and edit their own and unassigned organizations (unit 1.6), and offers the claim only on unassigned", async () => {
    const mine = await makeOrg({ repId: sehar.id });
    const open = await makeOrg();
    session.user = sehar;
    const own = await getOrganizationRecord(mine.org.id);
    expect(own.state === "ready" && own.canEdit).toBe(true);
    expect(own.state === "ready" && own.lead?.canClaim).toBe(false);
    const shared = await getOrganizationRecord(open.org.id);
    expect(shared.state === "ready" && shared.canEdit).toBe(true);
    expect(shared.state === "ready" && shared.lead?.canClaim).toBe(true);
  });

  it("answers not found for another rep's organization, a missing id and a bad id", async () => {
    const theirs = await makeOrg({ repId: eman.id });
    session.user = sehar;
    await expect(getOrganizationRecord(theirs.org.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getOrganizationRecord("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
    await expect(getOrganizationRecord("nope")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("is not found for a rep when the lead belongs to another rep, even if the organization row says otherwise", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id });
    await db().update(leads).set({ assignedRepId: eman.id }).where(eq(leads.id, lead.id));
    session.user = sehar;
    await expect(getOrganizationRecord(org.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("shows a deleted organization as in Trash, without its details; another rep's stays not found", async () => {
    const mine = await makeOrg({ repId: sehar.id });
    const theirs = await makeOrg({ repId: eman.id });
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, mine.org.id));
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, theirs.org.id));
    session.user = sehar;
    const record = await getOrganizationRecord(mine.org.id);
    expect(record).toMatchObject({ state: "trash", id: mine.org.id, name: mine.name });
    expect(record).not.toHaveProperty("lead");
    await expect(getOrganizationRecord(theirs.org.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(updateOrganizationDetails(mine.org.id, { name: "Back again" })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("lists the organization's open review items with the Review rules, and the import it came from for admins and the rep who imported it", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id });
    const [batch] = await db().insert(importBatches).values({ fileName: "orgs.csv", uploadedById: admin.id }).returning();
    await db().update(organizations).set({ importBatchId: batch.id }).where(eq(organizations.id, org.id));
    await db().insert(reviewItems).values([
      { organizationId: org.id, leadId: lead.id, reason: "duplicate_phone", details: { phone: lead.phone, organizations: ["Other Org"], otherCount: 1 } },
      { organizationId: org.id, leadId: lead.id, reason: "missing_phone", details: { problem: "blank" }, resolvedAt: new Date() },
    ]);

    const forAdmin = await getOrganizationRecord(org.id);
    if (forAdmin.state !== "ready") throw new Error("expected ready");
    expect(forAdmin.reviewItems.map((i) => i.reason)).toEqual(["duplicate_phone"]);
    expect(forAdmin.reviewItems[0]).toMatchObject({ canResolve: true, details: { organizations: ["Other Org"] } });
    expect(forAdmin.importBatch).toMatchObject({ id: batch.id, fileName: "orgs.csv" });

    session.user = sehar;
    const forRep = await getOrganizationRecord(org.id);
    if (forRep.state !== "ready") throw new Error("expected ready");
    // Same as Review: the assigned rep may resolve it, and never sees the other organizations' names.
    expect(forRep.reviewItems[0]).toMatchObject({ canResolve: true, details: { organizations: [], otherCount: 1 } });
    // An admin's import: not the rep's to see.
    expect(forRep.importBatch).toBeNull();

    // The rep's own import: they see where it came from.
    const [own] = await db().insert(importBatches).values({ fileName: "mine.csv", uploadedById: sehar.id }).returning();
    await db().update(organizations).set({ importBatchId: own.id }).where(eq(organizations.id, org.id));
    const fromOwn = await getOrganizationRecord(org.id);
    if (fromOwn.state !== "ready") throw new Error("expected ready");
    expect(fromOwn.importBatch).toMatchObject({ id: own.id, fileName: "mine.csv" });
  });
});

describe("editing an organization", () => {
  it("an admin saves organization and contact fields: stored, version bumped, an edit on the timeline, published live", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id });
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    try {
      const result = await updateOrganizationDetails(org.id, {
        name: "  Renamed   Org  ",
        ein: "12-3456789",
        reportedRevenueUsd: "$1,250,000",
        taxPeriod: "2025-06",
        domain: "https://www.Renamed.org/about",
        phone: "(609) 555-0142",
        workingEmail: "Director@Renamed.org",
        emailAllowed: "no",
      });
      expect(result.changed.sort()).toEqual(
        ["domain", "ein", "emailAllowed", "name", "phone", "reportedRevenueUsd", "taxPeriod", "workingEmail"].sort(),
      );
      const [savedOrg] = await db().select().from(organizations).where(eq(organizations.id, org.id));
      expect(savedOrg).toMatchObject({ name: "Renamed Org", ein: "123456789", reportedRevenueUsd: 1250000, taxPeriod: "2025-06", domain: "renamed.org" });
      const [savedLead] = await db().select().from(leads).where(eq(leads.id, lead.id));
      expect(savedLead).toMatchObject({ phone: "6095550142", workingEmail: "director@renamed.org", emailAllowed: "no", version: lead.version + 1, status: "new" });
      const [entry] = await db()
        .select()
        .from(leadStatusHistory)
        .where(eq(leadStatusHistory.leadId, lead.id))
        .orderBy(desc(leadStatusHistory.createdAt))
        .limit(1);
      expect(entry).toMatchObject({ kind: "edit", source: "manual", changedById: admin.id, fromStatus: "new", toStatus: "new" });
      expect(entry.note).toMatch(/^Edited .*organization name.*EIN.*phone.*\.$/);

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "lead.changed", lead: { id: lead.id, organizationName: "Renamed Org", phone: "6095550142" }, change: { kind: "edit" } });
      // Seen by the assigned rep and admins, not by another rep.
      expect(eventForViewer(events[0], { id: sehar.id, role: "rep" })?.type).toBe("lead.changed");
      expect(eventForViewer(events[0], { id: eman.id, role: "rep" })).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("a rep may edit their own and unassigned organizations (unit 1.6), not another rep's", async () => {
    const mine = await makeOrg({ repId: sehar.id });
    const open = await makeOrg();
    const theirs = await makeOrg({ repId: eman.id });
    session.user = sehar;
    await updateOrganizationDetails(mine.org.id, { researchNotes: "Board meets on Tuesdays." });
    expect((await db().select().from(organizations).where(eq(organizations.id, mine.org.id)))[0].researchNotes).toBe("Board meets on Tuesdays.");
    // Unassigned: editable, and it stays unassigned.
    await updateOrganizationDetails(open.org.id, { researchNotes: "Shared lead, notes by Sehar." });
    const [openOrg] = await db().select().from(organizations).where(eq(organizations.id, open.org.id));
    expect(openOrg).toMatchObject({ researchNotes: "Shared lead, notes by Sehar.", assignedRepId: null });
    await expect(updateOrganizationDetails(theirs.org.id, { name: "Mine now" })).rejects.toBeInstanceOf(NotFoundError);
    const [theirOrg] = await db().select().from(organizations).where(eq(organizations.id, theirs.org.id));
    expect(theirOrg.name).not.toBe("Mine now");
  });

  it("refuses a rep whose unassigned organization was taken by another rep meanwhile", async () => {
    const { org, lead } = await makeOrg();
    // The organization row still says unassigned; the lead (the one that counts) went to Eman.
    await db().update(leads).set({ assignedRepId: eman.id }).where(eq(leads.id, lead.id));
    session.user = sehar;
    await expect(updateOrganizationDetails(org.id, { name: "Mine now" })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("refuses values that don't fit, and unknown fields, and changes nothing", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id });
    const historyBefore = await db().$count(leadStatusHistory, eq(leadStatusHistory.leadId, lead.id));
    for (const changes of [
      { name: "" },
      { phone: "555-0100" },
      { ein: "12345" },
      { reportedRevenueUsd: "about 2M" },
      { taxPeriod: "June 2025" },
      { workingEmail: "not an email" },
      { emailAllowed: "maybe" },
      { status: "interested" },
      { doNotCall: "false" },
    ] as Record<string, string>[]) {
      await expect(updateOrganizationDetails(org.id, changes), JSON.stringify(changes)).rejects.toBeInstanceOf(InvalidInputError);
    }
    const [after] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(after.name).toBe(org.name);
    expect(await db().$count(leadStatusHistory, eq(leadStatusHistory.leadId, lead.id))).toBe(historyBefore);
  });

  it("saving values that are already stored writes nothing", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id });
    const result = await updateOrganizationDetails(org.id, { name: org.name, phone: lead.phone! });
    expect(result.changed).toEqual([]);
    const [after] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(after.version).toBe(lead.version);
  });

  it("editing a do-not-call lead's contact keeps it do-not-call (done rules 2 and 5)", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id, status: "do_not_call" });
    await updateOrganizationDetails(org.id, { phone: "6095550199", workingEmail: "new@example.org", emailAllowed: "yes" });
    const [after] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(after).toMatchObject({ phone: "6095550199", doNotCall: true, status: "do_not_call" });
  });

  it("an empty optional field clears it; nonprofit fields can stay empty", async () => {
    const { org } = await makeOrg({ repId: sehar.id, ein: "237057664" });
    await updateOrganizationDetails(org.id, { ein: "", website: "" });
    const [after] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(after).toMatchObject({ ein: null, website: null });
  });
});

describe("edit rules (pure)", () => {
  it("names the changed fields in plain words", () => {
    expect(describeFields(["name"])).toBe("organization name");
    expect(describeFields(["phone", "ein", "focusArea"])).toBe("phone, EIN and focus area");
  });
  it("reads values the way the import does", () => {
    expect(parseOrganizationEdit({ reportedRevenueUsd: "" })).toEqual({ ok: true, organization: { reportedRevenueUsd: null }, lead: {} });
    expect(parseOrganizationEdit({ phone: "+1 609.555.0100" })).toEqual({ ok: true, organization: {}, lead: { phone: "6095550100" } });
    expect(parseOrganizationEdit({ phone: 6095550100 })).toMatchObject({ ok: false, field: "phone" });
    expect(parseOrganizationEdit(null)).toMatchObject({ ok: false });
  });
});

describe("rep filter and assign picker: approved people only (1.3 note)", () => {
  it("leaves out people waiting for approval and disabled people", async () => {
    await db().insert(users).values([
      { email: "waiting.rep@properlypr.com", name: "Waiting Rep", status: "pending" },
      { email: "gone.rep@properlypr.com", name: "Gone Rep", status: "disabled" },
    ]);
    for (const viewer of [sehar, admin]) {
      session.user = viewer;
      const team = await listTeam();
      expect(team.map((t) => t.email)).toContain("eman@properlypr.com");
      expect(team.map((t) => t.email)).not.toContain("waiting.rep@properlypr.com");
      expect(team.map((t) => t.email)).not.toContain("gone.rep@properlypr.com");
      expect(team.every((t) => t.status === "approved")).toBe(true);
      expect((await listTeam("waiting")).length).toBe(0);
    }
  });
});

describe("Overdue leaves out do-not-call leads, like Today", () => {
  it("in the table, on the board and in Download CSV", async () => {
    const past = "2020-01-02";
    const open = await makeOrg({ repId: sehar.id, dueDate: past, status: "voicemail" });
    // Marked do not call, then moved back to an open status: the flag stays.
    const dnc = await makeOrg({ repId: sehar.id, dueDate: past, status: "voicemail", doNotCall: true });
    const query = q({ due: "overdue", q: "Record test" });

    const table = await listLeads(query, { now: NOW });
    const ids = table.rows.map((r) => r.id);
    expect(ids).toContain(open.lead.id);
    expect(ids).not.toContain(dnc.lead.id);
    for (const row of table.rows) expect(row.doNotCall).toBe(false);

    const board = await listBoardLeads(query, { now: NOW });
    expect(board.rows.map((r) => r.id)).toContain(open.lead.id);
    expect(board.rows.map((r) => r.id)).not.toContain(dnc.lead.id);

    const { csv, leftOutDoNotCall } = await exportLeadsCsv(query, { now: NOW });
    expect(csv).toContain(open.name);
    expect(csv).not.toContain(dnc.name);
    expect(leftOutDoNotCall).toBe(0);
    expect(parseCsv(csv).length - 1).toBe(table.total);
    expect(TODAY > past).toBe(true);
  });

  it("the table reports how many rows Download CSV would write", async () => {
    await makeOrg({ status: "do_not_call" });
    const page = await listLeads(q({ q: "Record test" }), { now: NOW });
    const dnc = page.total - page.downloadable;
    expect(dnc).toBeGreaterThan(0);
    const exported = await exportLeadsCsv(q({ q: "Record test" }), { now: NOW });
    expect(exported).toMatchObject({ matchingRows: page.downloadable, rowCount: page.downloadable, truncated: false, leftOutDoNotCall: dnc });
  });
});

describe("hidden rows when a rep loses a lead", () => {
  it("a bulk assign tells the rep who could see each lead to hide it", async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    try {
      await assignRep([a.lead.id, b.lead.id], eman.id);
      // Unit 3.2a: each assignment also tells Eman's bell (notification.changed, checked in notifications.test.ts).
      const notices = events.filter((e) => e.type === "notification.changed");
      expect(notices.flatMap((e) => (e.type === "notification.changed" ? e.userIds : []))).toEqual([eman.id, eman.id]);
      const leadEvents = events.filter((e) => e.type !== "notification.changed");
      expect(leadEvents).toHaveLength(2);
      for (const event of leadEvents) {
        expect(eventForViewer(event, { id: sehar.id, role: "rep" })).toMatchObject({ type: "lead.hidden" });
        expect(eventForViewer(event, { id: eman.id, role: "rep" })).toMatchObject({ type: "lead.changed" });
        expect(eventForViewer(event, { id: admin.id, role: "admin" })).toMatchObject({ type: "lead.changed" });
      }
      // The record follows too: Sehar can no longer open it.
      session.user = sehar;
      await expect(getOrganizationRecord(a.org.id)).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      unsubscribe();
    }
  });

  it("a status change made elsewhere reaches the record's live store as lead.changed", async () => {
    const { lead } = await makeOrg({ repId: sehar.id });
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    try {
      await changeLeadStatus(lead.id, "interested");
      expect(eventForViewer(events[0], { id: sehar.id, role: "rep" })).toMatchObject({
        type: "lead.changed",
        lead: { id: lead.id, status: "interested" },
      });
    } finally {
      unsubscribe();
    }
    const [row] = await db().select().from(leads).where(and(eq(leads.id, lead.id), isNull(leads.deletedAt)));
    expect(row.status).toBe("interested");
  });
});
