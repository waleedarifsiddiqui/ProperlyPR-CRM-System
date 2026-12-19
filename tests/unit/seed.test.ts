import { readFileSync } from "node:fs";
import path from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { seedDatabase, seedId, WORK_TABS } from "@/db/seed-data";
import { parseCsv } from "@/lib/csv";
import { LEAD_STATUSES } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
import { setupTestDb } from "../helpers/db";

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

  it("creates the team, ~60 organizations with one lead each, and their history", async () => {
    await seedDatabase(db(), { now: NOW, env: { NODE_ENV: "test" } });
    const c = await counts();
    expect(c.organizations).toBe(60);
    expect(c.leads).toBe(60);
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
});
