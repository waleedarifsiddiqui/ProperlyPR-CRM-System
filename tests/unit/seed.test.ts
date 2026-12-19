import { readFileSync } from "node:fs";
import path from "node:path";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { seedDatabase, seedId, WORK_TABS } from "@/db/seed-data";
import { parseCsv } from "@/lib/csv";
import { EMPTY_QUERY } from "@/lib/lead-query";
import { LEAD_STATUSES } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
import { listDoNotCall } from "@/server/do-not-call";
import { getToday, listLeads } from "@/server/leads";
import { listTrash } from "@/server/trash";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

// The Trash and Do Not Call pages read the seed through the server functions,
// with requireUser() mocked as in records.test.ts.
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
const NOW = new Date("2026-12-19T15:00:00Z");

async function counts() {
  const n = async (table: string) =>
    (await db().execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${table}`))).rows[0].n;
  return {
    users: await n("users"),
    organizations: await n("organizations"),
    leads: await n("leads"),
    history: await n("lead_status_history"),
    review: await n("review_items"),
    batches: await n("import_batches"),
  };
}

describe("seedDatabase", () => {
  it("refuses NODE_ENV=production and writes nothing", async () => {
    await expect(seedDatabase(db(), { now: NOW, env: { NODE_ENV: "production" } })).rejects.toThrow(
      /production/,
    );
    expect((await counts()).organizations).toBe(0);
  });

  it("creates the team, 60 organizations with one lead each (and two more in Trash), and their history", async () => {
    const summary = await seedDatabase(db(), { now: NOW, env: { NODE_ENV: "test" } });
    const c = await counts();
    expect(c.organizations).toBe(62);
    expect(c.leads).toBe(62);
    expect(summary).toMatchObject({ organizations: 62, leads: 62, inTrash: 2, users: 5 });
    // Outside Trash: the 60 every list and test counts on.
    const live = await db().select({ id: leads.id }).from(leads).where(isNull(leads.deletedAt));
    expect(live).toHaveLength(60);
    expect(c.history).toBeGreaterThanOrEqual(60);
    expect(c.review).toBeGreaterThan(0);

    const team = await db().select().from(users).orderBy(asc(users.email));
    expect(team.map((u) => [u.email, u.role, u.status])).toEqual([
      ["eman@properlypr.com", "rep", "approved"],
      ["hunza@properlypr.com", "admin", "approved"],
      ["sehar@properlypr.com", "rep", "approved"],
      ["social@properlypr.com", "admin", "approved"],
      ["waleed@properlypr.com", "admin", "approved"],
    ]);
  });

  it("is idempotent: a second run adds nothing", async () => {
    const before = await counts();
    await seedDatabase(db(), { now: new Date("2026-12-22T15:00:00Z"), env: { NODE_ENV: "test" } });
    expect(await counts()).toEqual(before);
  });

  it("starts with the six sample rows, matched to their reps", async () => {
    const sample = parseCsv(
      readFileSync(path.join(process.cwd(), "docs", "samples", "organizations.csv"), "utf8"),
    ).slice(1);
    for (const row of sample) {
      const [org] = await db().select().from(organizations).where(eq(organizations.id, seedId(`org:${row[0]}`)));
      expect(org).toMatchObject({ name: row[0], ein: row[1], mailingAddress: row[11] });
      const [lead] = await db()
        .select({ lead: leads, repName: users.name })
        .from(leads)
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        .where(eq(leads.organizationId, org.id));
      expect(lead.repName).toBe(row[12]);
      expect(lead.lead.phone).toBe(row[4] || null);
      expect(lead.lead.workTab).toBe(row[19]);
      expect(lead.lead.dueDate).toBe(row[22] || null);
    }
  });

  it("spreads leads over every status, work tab and rep, with unassigned ones too", async () => {
    const rows = await db().select().from(leads);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(LEAD_STATUSES));
    for (const tab of WORK_TABS) expect(rows.some((r) => r.workTab === tab)).toBe(true);
    const team = await db().select().from(users);
    for (const member of team) expect(rows.some((r) => r.assignedRepId === member.id)).toBe(true);
    expect(rows.some((r) => r.assignedRepId === null)).toBe(true);
  });

  it("puts due dates and agreed times around today in Eastern time", async () => {
    const rows = await db().select().from(leads);
    const today = easternDate(NOW);
    expect(rows.filter((r) => r.dueDate === today).length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.dueDate && r.dueDate < today).length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.dueDate && r.dueDate > today).length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.agreedTime && easternDate(r.agreedTime) === today).length).toBeGreaterThan(3);
  });

  it("marks every Do not call lead, and keeps one that later moved on", async () => {
    const rows = await db().select().from(leads);
    for (const r of rows.filter((l) => l.status === "do_not_call")) expect(r.doNotCall).toBe(true);
    expect(rows.some((r) => r.doNotCall && r.status !== "do_not_call")).toBe(true);
  });

  it("gives every lead a history that ends at its current status", async () => {
    const rows = await db().select().from(leads);
    for (const lead of rows) {
      const history = await db()
        .select()
        .from(leadStatusHistory)
        .where(eq(leadStatusHistory.leadId, lead.id))
        .orderBy(asc(leadStatusHistory.createdAt));
      expect(history.length).toBeGreaterThan(0);
      expect(history[0].fromStatus).toBeNull();
      expect(history.at(-1)!.toStatus).toBe(lead.status);
      for (const h of history) expect(h.createdAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
  });

  it("gives every do-not-call lead the entry that marked it: who, when and why", async () => {
    const flagged = await db().select().from(leads).where(eq(leads.doNotCall, true));
    expect(flagged.length).toBeGreaterThan(1);
    const reasons = new Set<string>();
    for (const lead of flagged) {
      const marks = await db()
        .select()
        .from(leadStatusHistory)
        .where(and(eq(leadStatusHistory.leadId, lead.id), eq(leadStatusHistory.marksDoNotCall, true)));
      expect(marks).toHaveLength(1);
      expect(marks[0]).toMatchObject({ kind: "status_change", toStatus: "do_not_call" });
      expect(marks[0].changedById).not.toBeNull();
      expect(marks[0].note?.trim()).toBeTruthy();
      reasons.add(marks[0].note!);
    }
    expect(reasons.size).toBeGreaterThan(1);
  });

  it("puts two organizations in Trash, with who moved them, a Trash entry on the timeline, and keeps them off every list", async () => {
    const trashed = await db().select().from(organizations).where(isNotNull(organizations.deletedAt)).orderBy(asc(organizations.name));
    expect(trashed.map((o) => o.name)).toEqual(["Bayonne Chess Club", "Union City Auto Detailing"]);
    const sehar = await userByEmail(db(), "sehar@properlypr.com");
    const waleed = await userByEmail(db(), "waleed@properlypr.com");
    expect(trashed.map((o) => [o.assignedRepId, o.deletedById])).toEqual([
      [sehar.id, sehar.id],
      [null, waleed.id],
    ]);
    for (const org of trashed) {
      const [lead] = await db().select().from(leads).where(eq(leads.organizationId, org.id));
      // Restore brings back the leads that went to Trash at the same moment.
      expect(lead.deletedAt?.getTime()).toBe(org.deletedAt!.getTime());
      expect(lead.deletedById).toBe(org.deletedById);
      expect(lead.doNotCall).toBe(false);
      expect(org.deletedAt!.getTime()).toBeLessThan(NOW.getTime());
      const [last] = await db()
        .select()
        .from(leadStatusHistory)
        .where(eq(leadStatusHistory.leadId, lead.id))
        .orderBy(sql`${leadStatusHistory.createdAt} desc`)
        .limit(1);
      expect(last).toMatchObject({ kind: "trashed", fromStatus: lead.status, toStatus: lead.status, changedById: org.deletedById });
      expect(last.createdAt.getTime()).toBe(org.deletedAt!.getTime());
    }

    session.db = db();
    session.user = waleed;
    const all = await listLeads({ ...EMPTY_QUERY }, { now: NOW });
    expect(all.total).toBe(60);
    const today = await getToday({ now: NOW });
    const onToday = [...today.agreed, ...today.dueToday, ...today.overdue].map((l) => l.organizationName);
    for (const org of trashed) {
      expect(all.rows.map((r) => r.organizationName)).not.toContain(org.name);
      expect(onToday).not.toContain(org.name);
      expect(today.changes.map((c) => c.organizationName)).not.toContain(org.name);
    }
  });

  it("fills the Trash and Do Not Call pages on a fresh seed, by the pages' own rules", async () => {
    session.db = db();
    const waleed = await userByEmail(db(), "waleed@properlypr.com");
    const sehar = await userByEmail(db(), "sehar@properlypr.com");

    session.user = waleed;
    const adminTrash = await listTrash();
    expect(adminTrash.items.map((i) => [i.name, i.deletedByName, i.canRestore])).toEqual([
      ["Union City Auto Detailing", "Waleed", true],
      ["Bayonne Chess Club", "Sehar", true],
    ]);
    const adminDnc = await listDoNotCall();
    expect(adminDnc.items.length).toBeGreaterThan(1);
    for (const item of adminDnc.items) {
      expect(item.markedAt).not.toBeNull();
      expect(item.markedBy).toBeTruthy();
      expect(item.reason).toBeTruthy();
    }

    // Sehar restores what she moved herself; an admin's move only an admin can undo.
    session.user = sehar;
    const repTrash = await listTrash();
    expect(repTrash.items.map((i) => [i.name, i.deletedByYou, i.canRestore])).toEqual([
      ["Union City Auto Detailing", false, false],
      ["Bayonne Chess Club", true, true],
    ]);
  });
});
