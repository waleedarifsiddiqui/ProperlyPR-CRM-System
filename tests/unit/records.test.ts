import { readFileSync } from "node:fs";
import path from "node:path";
import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, reviewItems, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { EMPTY_QUERY, type LeadQuery } from "@/lib/lead-query";
import type { LeadStatus } from "@/lib/status-values";
import { INTERESTED_STATUSES } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import { clearDoNotCall, listDoNotCall } from "@/server/do-not-call";
import { ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import {
  applyLeadChangeInTx,
  changeLeadStatus,
  exportLeadsCsv,
  getLead,
  getToday,
  listLeads,
  markLeadDoNotCall,
} from "@/server/leads";
import { createOrganization, getOrganizationRecord } from "@/server/organizations";
import { listReviewItems, parseReviewReason, resolveReviewItem } from "@/server/review";
import {
  canRestoreOrganization,
  listTrash,
  restoreOrganization,
  restoreOrganizations,
  trashOrganization,
  trashOrganizations,
} from "@/server/trash";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 1.7: Trash (soft delete and restore), the Do Not Call section with an
 * admin's "Clear do not call", "Add organization" by hand, and Review's filter
 * by reason. Server functions run against a seeded in-memory database with
 * `requireUser()` mocked, as in lead-record.test.ts.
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

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

const q = (overrides: Partial<LeadQuery> = {}): LeadQuery => ({ ...EMPTY_QUERY, ...overrides });

/** Letters only (until unit 1.8 the list search read any three digits as a phone). */
function tag(): string {
  n++;
  return `Recordsunit ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26) % 26)}x`;
}

async function makeOrg(
  values: {
    name?: string;
    repId?: string | null;
    status?: LeadStatus;
    doNotCall?: boolean;
    phone?: string | null;
    ein?: string | null;
    domain?: string | null;
    dueDate?: string | null;
  } = {},
) {
  const name = values.name ?? tag();
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, ein: values.ein ?? null, domain: values.domain ?? null })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: values.phone === undefined ? null : values.phone,
      workingEmail: "pat@example.org",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
      dueDate: values.dueDate ?? null,
    })
    .returning();
  return { org, lead, name };
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

async function storedLead(leadId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
  return row;
}

async function storedOrg(id: string) {
  const [row] = await db().select().from(organizations).where(eq(organizations.id, id));
  return row;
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

describe("Move to Trash", () => {
  it("lets a rep trash their own organization: both rows deleted with who, a timeline entry, a new version, and open screens drop it", async () => {
    const { org, lead } = await makeOrg({ repId: sehar.id });
    session.user = sehar;
    const { result, events } = await capture(() => trashOrganization(org.id));
    expect(result).toMatchObject({ organizationId: org.id, leadIds: [lead.id] });

    const savedOrg = await storedOrg(org.id);
    const savedLead = await storedLead(lead.id);
    expect(savedOrg.deletedAt).toBeInstanceOf(Date);
    expect(savedOrg.deletedById).toBe(sehar.id);
    expect(savedLead.deletedAt?.getTime()).toBe(savedOrg.deletedAt?.getTime());
    expect(savedLead.deletedById).toBe(sehar.id);
    expect(savedLead.version).toBe(lead.version + 1);
    expect(savedLead.status).toBe(lead.status);
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({ kind: "trashed", changedById: sehar.id, fromStatus: "new", toStatus: "new" });

    // One event, marked trashed: whoever could see it is told to hide it; nobody else hears.
    expect(events).toHaveLength(1);
    const event = events[0] as LeadChangeEvent;
    expect(event.trashed).toBe(true);
    expect(eventForViewer(event, sehar)).toMatchObject({ type: "lead.hidden", leadId: lead.id, reason: "trashed" });
    expect(eventForViewer(event, admin)).toMatchObject({ type: "lead.hidden", leadId: lead.id, reason: "trashed" });
    expect(eventForViewer(event, eman)).toBeNull();
  });

  it("lets a rep trash an unassigned organization, but not another rep's (not found) or one already in Trash", async () => {
    const open = await makeOrg();
    const theirs = await makeOrg({ repId: eman.id });
    session.user = sehar;
    await trashOrganization(open.org.id);
    expect((await storedOrg(open.org.id)).deletedById).toBe(sehar.id);
    await expect(trashOrganization(theirs.org.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await storedOrg(theirs.org.id)).deletedAt).toBeNull();
    expect((await storedLead(theirs.lead.id)).deletedAt).toBeNull();
    await expect(trashOrganization(open.org.id)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(trashOrganization("nope")).rejects.toBeInstanceOf(NotFoundError);
    session.user = null;
    await expect(trashOrganization(theirs.org.id)).rejects.toThrow("NEXT_REDIRECT");
  });

  it("leaves a trashed lead off every list, Today, Interested, search, Download CSV and the lead sheet", async () => {
    const name = tag();
    const today = easternDate(NOW);
    const { org, lead } = await makeOrg({ name, status: "interested", dueDate: today, phone: "6095550177" });
    expect((await listLeads(q({ q: name }))).total).toBe(1);
    await trashOrganization(org.id);

    expect((await listLeads(q({ q: name }))).total).toBe(0);
    expect((await listLeads(q({ q: name, statuses: [...INTERESTED_STATUSES] }))).total).toBe(0);
    const day = await getToday({ now: NOW });
    expect([...day.agreed, ...day.dueToday, ...day.overdue].map((l) => l.id)).not.toContain(lead.id);
    expect(day.changes.map((c) => c.leadId)).not.toContain(lead.id);
    const csv = await exportLeadsCsv(q({ q: name }));
    expect(csv.csv).not.toContain(name);
    await expect(getLead(lead.id)).rejects.toBeInstanceOf(NotFoundError);
    // Nothing else can change it while it is in Trash.
    await expect(changeLeadStatus(lead.id, "voicemail")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("hides its review items and keeps them unresolvable", async () => {
    const { org, lead, name } = await makeOrg({ repId: sehar.id });
    const [item] = await db()
      .insert(reviewItems)
      .values({ leadId: lead.id, organizationId: org.id, reason: "missing_phone", details: { problem: "blank" } })
      .returning();
    const before = await listReviewItems({ reason: "missing_phone" });
    expect(JSON.stringify(before)).toContain(name);
    await trashOrganization(org.id);
    const after = await listReviewItems();
    expect(after.groups.flatMap((g) => g.items).map((i) => i.id)).not.toContain(item.id);
    await expect(resolveReviewItem(item.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("is admins-only in bulk, and reports what it couldn't move", async () => {
    const a = await makeOrg({ repId: sehar.id });
    const b = await makeOrg();
    session.user = sehar;
    await expect(trashOrganizations([a.org.id])).rejects.toBeInstanceOf(ForbiddenError);
    expect((await storedOrg(a.org.id)).deletedAt).toBeNull();

    session.user = admin;
    await trashOrganization(b.org.id);
    const { result, events } = await capture(() => trashOrganizations([a.org.id, b.org.id, "nope"]));
    expect(result.trashed.map((t) => t.organizationId)).toEqual([a.org.id]);
    expect(result.refused.map((r) => r.organizationId).sort()).toEqual([b.org.id, "nope"].sort());
    expect(events.filter((e) => e.type === "lead.changed" && e.trashed)).toHaveLength(1);
    await expect(trashOrganizations([])).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("shows the record as in Trash, with who moved it and whether this person may restore it", async () => {
    const { org } = await makeOrg();
    session.user = sehar;
    await trashOrganization(org.id);
    expect(await getOrganizationRecord(org.id)).toMatchObject({
      state: "trash",
      deletedByName: "Sehar",
      canRestore: true,
    });
    session.user = eman;
    expect(await getOrganizationRecord(org.id)).toMatchObject({ state: "trash", canRestore: false });
    session.user = admin;
    expect(await getOrganizationRecord(org.id)).toMatchObject({ state: "trash", canRestore: true });
  });
});

describe("Restore", () => {
  it("brings the organization back with its status, do-not-call flag and timeline, and open screens regain it", async () => {
    const name = tag();
    const { org, lead } = await makeOrg({ name, repId: sehar.id, phone: "6095550188" });
    session.user = sehar;
    await markLeadDoNotCall(lead.id, "Asked us to stop");
    await changeLeadStatus(lead.id, "voicemail");
    const before = await storedLead(lead.id);
    const historyBefore = await historyOf(lead.id);
    await trashOrganization(org.id);

    const { result, events } = await capture(() => restoreOrganization(org.id));
    expect(result.leads.map((l) => l.id)).toEqual([lead.id]);
    const after = await storedLead(lead.id);
    expect(after.deletedAt).toBeNull();
    expect(after.deletedById).toBeNull();
    expect(after.status).toBe("voicemail");
    expect(after.doNotCall).toBe(true);
    expect(after.version).toBe(before.version + 2);
    expect((await storedOrg(org.id)).deletedAt).toBeNull();
    const history = await historyOf(lead.id);
    expect(history.map((h) => h.kind).slice(0, 2)).toEqual(["restored", "trashed"]);
    expect(history.slice(2).map((h) => h.id)).toEqual(historyBefore.map((h) => h.id));

    expect(events).toHaveLength(1);
    const event = events[0] as LeadChangeEvent;
    expect(event.trashed).toBeUndefined();
    expect(eventForViewer(event, sehar)).toMatchObject({ type: "lead.changed", lead: { id: lead.id, version: after.version } });
    expect(eventForViewer(event, eman)).toBeNull();

    // Back on the lists, but still never in Download CSV (done rules 2 and 5).
    expect((await listLeads(q({ q: name }))).total).toBe(1);
    const csv = await exportLeadsCsv(q({ q: name }));
    expect(csv.leftOutDoNotCall).toBe(1);
    expect(csv.csv).not.toContain(name);
    expect((await listDoNotCall()).items.map((i) => i.leadId)).toContain(lead.id);
  });

  it("lets a rep restore only what they moved to Trash; admins restore anything", async () => {
    const mine = await makeOrg();
    const byAdmin = await makeOrg({ repId: sehar.id });
    session.user = sehar;
    await trashOrganization(mine.org.id);
    session.user = admin;
    await trashOrganization(byAdmin.org.id);

    session.user = eman;
    await expect(restoreOrganization(mine.org.id)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = sehar;
    await expect(restoreOrganization(byAdmin.org.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(restoreOrganizations([mine.org.id])).rejects.toBeInstanceOf(ForbiddenError);
    await restoreOrganization(mine.org.id);
    expect((await storedOrg(mine.org.id)).deletedAt).toBeNull();
    await expect(restoreOrganization(mine.org.id)).rejects.toBeInstanceOf(InvalidInputError);

    session.user = admin;
    const { restored } = await restoreOrganizations([byAdmin.org.id]);
    expect(restored.map((r) => r.organizationId)).toEqual([byAdmin.org.id]);
    expect((await storedLead(byAdmin.lead.id)).deletedAt).toBeNull();
  });

  it("follows the pure rule: admins always, a rep only their own deletion of something they can still see", () => {
    expect(canRestoreOrganization(admin, { deletedById: sehar.id, assignedRepId: eman.id })).toBe(true);
    expect(canRestoreOrganization(sehar, { deletedById: sehar.id, assignedRepId: null })).toBe(true);
    expect(canRestoreOrganization(sehar, { deletedById: sehar.id, assignedRepId: sehar.id })).toBe(true);
    expect(canRestoreOrganization(sehar, { deletedById: admin.id, assignedRepId: sehar.id })).toBe(false);
    expect(canRestoreOrganization(sehar, { deletedById: sehar.id, assignedRepId: eman.id })).toBe(false);
    expect(canRestoreOrganization(sehar, { deletedById: null, assignedRepId: null })).toBe(false);
  });
});

describe("the Trash list", () => {
  it("lists every deleted organization for admins, and a rep's own and unassigned ones for a rep", async () => {
    const mine = await makeOrg({ repId: sehar.id, status: "interested" });
    const theirs = await makeOrg({ repId: eman.id });
    const open = await makeOrg({ doNotCall: true, status: "do_not_call" });
    await trashOrganization(theirs.org.id);
    await trashOrganization(open.org.id);
    session.user = sehar;
    await trashOrganization(mine.org.id);

    const repView = await listTrash();
    const repIds = repView.items.map((i) => i.organizationId);
    expect(repIds).toContain(mine.org.id);
    expect(repIds).toContain(open.org.id);
    expect(repIds).not.toContain(theirs.org.id);
    expect(JSON.stringify(repView)).not.toContain(theirs.name);
    expect(repView.items.find((i) => i.organizationId === mine.org.id)).toMatchObject({
      name: mine.name,
      deletedByYou: true,
      deletedByName: "Sehar",
      assignedRepName: "Sehar",
      status: "interested",
      doNotCall: false,
      canRestore: true,
    });
    expect(repView.items.find((i) => i.organizationId === open.org.id)).toMatchObject({
      deletedByYou: false,
      deletedByName: "Waleed",
      doNotCall: true,
      status: "do_not_call",
      canRestore: false,
    });

    session.user = admin;
    const adminView = await listTrash();
    expect(adminView.items.map((i) => i.organizationId)).toEqual(expect.arrayContaining([mine.org.id, theirs.org.id, open.org.id]));
    expect(adminView.items.every((i) => i.canRestore)).toBe(true);
    // Newest first.
    const times = adminView.items.map((i) => i.deletedAt);
    expect([...times].sort().reverse()).toEqual(times);
  });
});

describe("the Do Not Call list", () => {
  it("lists do-not-call leads with when, by whom and why they were marked, for a rep their own and unassigned ones", async () => {
    const mine = await makeOrg({ repId: sehar.id, phone: "6095550199" });
    const theirs = await makeOrg({ repId: eman.id });
    const notDnc = await makeOrg({ repId: sehar.id });
    session.user = sehar;
    const before = Date.now();
    await markLeadDoNotCall(mine.lead.id, "Asked twice not to be called");
    session.user = eman;
    await markLeadDoNotCall(theirs.lead.id);

    session.user = sehar;
    const page = await listDoNotCall();
    expect(page.canClear).toBe(false);
    const ids = page.items.map((i) => i.leadId);
    expect(ids).toContain(mine.lead.id);
    expect(ids).not.toContain(theirs.lead.id);
    expect(ids).not.toContain(notDnc.lead.id);
    expect(JSON.stringify(page)).not.toContain(theirs.name);
    const item = page.items.find((i) => i.leadId === mine.lead.id)!;
    expect(item).toMatchObject({
      organizationName: mine.name,
      phone: "6095550199",
      workingEmail: "pat@example.org",
      status: "do_not_call",
      markedBy: "Sehar",
      reason: "Asked twice not to be called",
      assignedRepName: "Sehar",
    });
    expect(new Date(item.markedAt!).getTime()).toBeGreaterThanOrEqual(before - 1000);

    session.user = admin;
    const all = await listDoNotCall();
    expect(all.canClear).toBe(true);
    expect(all.items.map((i) => i.leadId)).toEqual(expect.arrayContaining([mine.lead.id, theirs.lead.id]));
    // The seed's do-not-call leads have their marking entry too (migration backfill / seed).
    const seeded = all.items.filter((i) => !i.organizationName.startsWith("Recordsunit"));
    expect(seeded.length).toBeGreaterThan(0);
    expect(seeded.every((i) => i.markedAt !== null)).toBe(true);
  });

  it("finds the marking entries of leads marked before this unit (the migration's backfill)", async () => {
    const byStatus = await makeOrg({ status: "do_not_call" });
    const byImport = await makeOrg({ doNotCall: true });
    const plain = await makeOrg();
    await db().insert(leadStatusHistory).values([
      { leadId: byStatus.lead.id, kind: "status_change", fromStatus: "new", toStatus: "do_not_call", note: "Asked not to" },
      {
        leadId: byImport.lead.id,
        kind: "status_change",
        fromStatus: null,
        toStatus: "new",
        source: "import",
        note: "Imported from a.csv (row 2). Marked do not call: the file says not to call them.",
      },
      { leadId: plain.lead.id, kind: "note", toStatus: "new", note: "We marked do not call by mistake? No." },
    ]);
    const migration = readFileSync(path.join(process.cwd(), "drizzle", "0005_trash_dnc.sql"), "utf8");
    const backfill = migration.slice(migration.indexOf('UPDATE "lead_status_history"'));
    expect(backfill).toMatch(/^UPDATE "lead_status_history" SET "marks_do_not_call" = true/);
    await db().execute(sql.raw(backfill));
    const marked = await db()
      .select({ leadId: leadStatusHistory.leadId })
      .from(leadStatusHistory)
      .where(eq(leadStatusHistory.marksDoNotCall, true));
    const ids = marked.map((m) => m.leadId);
    expect(ids).toContain(byStatus.lead.id);
    expect(ids).toContain(byImport.lead.id);
    // Only leads that carry the flag.
    expect(ids).not.toContain(plain.lead.id);
    const items = (await listDoNotCall()).items;
    expect(items.find((i) => i.leadId === byStatus.lead.id)).toMatchObject({ reason: "Asked not to" });
    expect(items.find((i) => i.leadId === byImport.lead.id)?.reason).toContain("Marked do not call");
  });

  it("leaves leads in Trash off the list", async () => {
    const { org, lead } = await makeOrg({ status: "do_not_call" });
    await trashOrganization(org.id);
    expect((await listDoNotCall()).items.map((i) => i.leadId)).not.toContain(lead.id);
  });
});

describe("Clear do not call", () => {
  it("is refused to reps on the server, whatever the lead", async () => {
    const { lead } = await makeOrg({ repId: sehar.id, status: "do_not_call" });
    session.user = sehar;
    await expect(clearDoNotCall(lead.id, "They asked for a call")).rejects.toBeInstanceOf(ForbiddenError);
    expect(await storedLead(lead.id)).toMatchObject({ doNotCall: true, status: "do_not_call" });
    // The low-level write refuses the option for a rep too.
    await expect(
      db().transaction((tx) =>
        applyLeadChangeInTx(
          tx,
          sehar,
          lead.id,
          () => ({ set: {}, history: { kind: "note", toStatus: "do_not_call", note: "x", source: "manual" } }),
          { clearDoNotCall: true },
        ),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await storedLead(lead.id)).doNotCall).toBe(true);
  });

  it("needs a reason, and a lead that is do not call", async () => {
    const dnc = await makeOrg({ status: "do_not_call" });
    const plain = await makeOrg();
    await expect(clearDoNotCall(dnc.lead.id, "   ")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(clearDoNotCall(plain.lead.id, "Because")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(clearDoNotCall("nope", "Because")).rejects.toBeInstanceOf(NotFoundError);
    expect((await storedLead(dnc.lead.id)).doNotCall).toBe(true);
  });

  it("clears the flag, moves Do not call to New with the admin's reason on the timeline, and publishes the change", async () => {
    const name = tag();
    const { lead } = await makeOrg({ name, repId: sehar.id, status: "do_not_call", phone: "6095550166" });
    const { result, events } = await capture(() => clearDoNotCall(lead.id, "Marked by mistake"));
    expect(result).toMatchObject({ id: lead.id, status: "new", doNotCall: false });
    const saved = await storedLead(lead.id);
    expect(saved).toMatchObject({ status: "new", doNotCall: false, version: lead.version + 1 });
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({
      kind: "dnc_cleared",
      fromStatus: "do_not_call",
      toStatus: "new",
      note: "Marked by mistake",
      changedById: admin.id,
      marksDoNotCall: false,
    });
    expect(events).toHaveLength(1);
    expect(eventForViewer(events[0], sehar)).toMatchObject({ type: "lead.changed", lead: { doNotCall: false } });

    // Off the list, and back in Download CSV.
    expect((await listDoNotCall()).items.map((i) => i.leadId)).not.toContain(lead.id);
    expect((await exportLeadsCsv(q({ q: name }))).csv).toContain(name);
  });

  // Unit 2.3c changed this (user decision 2026-12-19: "retain the lead's
  // previous status rather than resetting it to New"); 1.7 moved Not
  // interested to New. tests/unit/outreach.test.ts covers the rule in full.
  it("keeps a status that isn't Do not call, open or closed", async () => {
    const open = await makeOrg({ status: "voicemail", doNotCall: true });
    const closed = await makeOrg({ status: "not_interested", doNotCall: true });
    expect(await clearDoNotCall(open.lead.id, "Called us back")).toMatchObject({ status: "voicemail", doNotCall: false });
    expect(await clearDoNotCall(closed.lead.id, "Called us back")).toMatchObject({ status: "not_interested", doNotCall: false });
  });

  it("can be marked again afterwards, and the list shows the newest marking", async () => {
    const { lead } = await makeOrg({ repId: sehar.id, status: "do_not_call" });
    await clearDoNotCall(lead.id, "Mistake");
    session.user = sehar;
    await markLeadDoNotCall(lead.id, "Now they really asked");
    // Sticky again: a later status change keeps it.
    await changeLeadStatus(lead.id, "interested");
    expect((await storedLead(lead.id)).doNotCall).toBe(true);
    const item = (await listDoNotCall()).items.find((i) => i.leadId === lead.id);
    expect(item).toMatchObject({ markedBy: "Sehar", reason: "Now they really asked", status: "interested" });
  });
});

describe("Add organization", () => {
  // Unit 2.3c: unassigned by default (user decision 2026-12-19); 1.7 gave it
  // to the rep adding it.
  it("lets a rep add one, unassigned by default: New, the phone normalised, an 'Added by' entry and a live event", async () => {
    session.user = sehar;
    const name = tag();
    const { result, events } = await capture(() =>
      createOrganization({
        values: {
          name: `  ${name}  `,
          industry: "Plumbing",
          personName: "Jo Smith",
          phone: "(609) 555-0123",
          workingEmail: "Jo@Example.org",
          emailAllowed: "yes",
        },
      }),
    );
    expect(result.state).toBe("created");
    if (result.state !== "created") return;
    const org = await storedOrg(result.organizationId);
    expect(org).toMatchObject({ name, industry: "Plumbing", assignedRepId: null, deletedAt: null });
    const [lead] = await db().select().from(leads).where(eq(leads.organizationId, org.id));
    expect(lead).toMatchObject({
      status: "new",
      doNotCall: false,
      phone: "6095550123",
      workingEmail: "jo@example.org",
      emailAllowed: "yes",
      personName: "Jo Smith",
      assignedRepId: null,
    });
    const history = await historyOf(lead.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: "status_change", fromStatus: null, toStatus: "new", note: "Added by Sehar.", changedById: sehar.id });
    expect(events).toHaveLength(1);
    expect(eventForViewer(events[0], sehar)).toMatchObject({ type: "lead.changed", lead: { id: lead.id } });
    // Unassigned, so every rep's open lists gain it.
    expect(eventForViewer(events[0], eman)).toMatchObject({ type: "lead.changed", lead: { id: lead.id } });
    expect((await listLeads(q({ q: name }))).total).toBe(1);
  });

  it("lets a rep without the permission add it unassigned or for themselves, not for someone else", async () => {
    session.user = sehar;
    await expect(createOrganization({ values: { name: tag() }, assignedRepId: eman.id })).rejects.toBeInstanceOf(ForbiddenError);
    const nobody = await createOrganization({ values: { name: tag() }, assignedRepId: null });
    expect(nobody.state === "created" && (await storedOrg(nobody.organizationId)).assignedRepId).toBeNull();
    const mine = await createOrganization({ values: { name: tag() }, assignedRepId: sehar.id });
    expect(mine.state === "created" && (await storedOrg(mine.organizationId)).assignedRepId).toBe(sehar.id);
    session.user = { ...sehar, canAssignReps: true };
    const result = await createOrganization({ values: { name: tag() }, assignedRepId: eman.id });
    expect(result.state === "created" && (await storedOrg(result.organizationId)).assignedRepId).toBe(eman.id);
  });

  it("lets an admin pick any approved rep or nobody, but not a pending person", async () => {
    const [pending] = await db().insert(users).values({ email: "waiting.rep@properlypr.com", status: "pending" }).returning();
    const toEman = await createOrganization({ values: { name: tag() }, assignedRepId: eman.id });
    expect(toEman.state === "created" && (await storedOrg(toEman.organizationId)).assignedRepId).toBe(eman.id);
    const nobody = await createOrganization({ values: { name: tag() }, assignedRepId: null });
    expect(nobody.state === "created" && (await storedOrg(nobody.organizationId)).assignedRepId).toBeNull();
    await expect(createOrganization({ values: { name: tag() }, assignedRepId: pending.id })).rejects.toBeInstanceOf(
      InvalidInputError,
    );
    await expect(createOrganization({ values: { name: tag() }, assignedRepId: "nope" })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("checks the fields like an edit: the name is required, a phone must be a US number", async () => {
    await expect(createOrganization({ values: { name: "   " } })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(createOrganization({ values: { industry: "x" } })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(createOrganization({ values: { name: tag(), phone: "12345" } })).rejects.toThrow("10-digit US number");
    await expect(createOrganization({ values: { name: tag(), ein: "12" } })).rejects.toThrow("EIN");
    await expect(createOrganization({ values: { name: tag(), bogus: "x" } as never })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("warns, without adding, when the EIN, the name and domain, or the phone match; adds it once acknowledged", async () => {
    const existing = await makeOrg({ ein: "234567891", domain: "matchme.org", phone: "6095550111", repId: sehar.id });
    const before = (await db().select().from(organizations)).length;

    const byEin = await createOrganization({ values: { name: tag(), ein: "23-4567891" } });
    expect(byEin).toEqual({
      state: "duplicates",
      duplicates: [{ organizationId: existing.org.id, name: existing.name, reasons: ["ein"], doNotCall: false }],
    });
    const byNameDomain = await createOrganization({
      values: { name: existing.name.toUpperCase(), domain: "https://www.matchme.org/about" },
    });
    expect(byNameDomain).toMatchObject({ state: "duplicates", duplicates: [{ organizationId: existing.org.id, reasons: ["name_domain"] }] });
    const byPhone = await createOrganization({ values: { name: tag(), phone: "609-555-0111" } });
    expect(byPhone).toMatchObject({ state: "duplicates", duplicates: [{ organizationId: existing.org.id, reasons: ["phone"] }] });
    // Name alone is never enough, and a different domain isn't the same organization.
    expect((await createOrganization({ values: { name: existing.name, domain: "other.org" } })).state).toBe("created");
    expect((await db().select().from(organizations)).length).toBe(before + 1);

    const added = await createOrganization({ values: { name: tag(), phone: "6095550111" }, acknowledgeDuplicates: true });
    expect(added.state).toBe("created");
  });

  it("never tells a rep the name of another rep's matching organization, and ignores organizations in Trash", async () => {
    const theirs = await makeOrg({ repId: eman.id, phone: "6095550122" });
    session.user = sehar;
    const result = await createOrganization({ values: { name: tag(), phone: "6095550122" } });
    expect(result).toEqual({
      state: "duplicates",
      duplicates: [{ organizationId: null, name: null, reasons: ["phone"], doNotCall: false }],
    });
    expect(JSON.stringify(result)).not.toContain(theirs.name);
    expect(JSON.stringify(result)).not.toContain(theirs.org.id);

    session.user = admin;
    const gone = await makeOrg({ ein: "345678912" });
    await trashOrganization(gone.org.id);
    expect((await createOrganization({ values: { name: tag(), ein: "345678912" } })).state).toBe("created");
  });
});

describe("Review's filter and a rep's view", () => {
  it("reads the reason from the URL", () => {
    expect(parseReviewReason("missing_phone")).toBe("missing_phone");
    expect(parseReviewReason(["duplicate_phone", "x"])).toBe("duplicate_phone");
    expect(parseReviewReason("nope")).toBeNull();
    expect(parseReviewReason("toString")).toBeNull();
    expect(parseReviewReason(undefined)).toBeNull();
  });

  it("filters by reason and still counts every reason for the chips", async () => {
    const a = await makeOrg();
    const b = await makeOrg();
    await db().insert(reviewItems).values([
      { leadId: a.lead.id, organizationId: a.org.id, reason: "missing_phone", details: { problem: "blank" } },
      { leadId: b.lead.id, organizationId: b.org.id, reason: "rep_not_matched", details: { repName: "Sahar", candidates: 0 } },
    ]);
    const all = await listReviewItems();
    const only = await listReviewItems({ reason: "rep_not_matched" });
    expect(only.reason).toBe("rep_not_matched");
    expect(only.groups.map((g) => g.reason)).toEqual(["rep_not_matched"]);
    expect(only.total).toBe(only.groups[0].total);
    expect(only.counts).toEqual(all.counts);
    expect(all.counts.map((c) => c.reason)).toEqual(expect.arrayContaining(["missing_phone", "rep_not_matched"]));
    expect(all.reason).toBeNull();
  });

  it("never shows a rep another rep's organization names, filtered or not", async () => {
    const theirs = await makeOrg({ repId: eman.id, phone: "6095550133" });
    const mine = await makeOrg({ repId: sehar.id, phone: "6095550133" });
    await db().insert(reviewItems).values([
      {
        leadId: mine.lead.id,
        organizationId: mine.org.id,
        reason: "duplicate_phone",
        details: { phone: "6095550133", organizations: [theirs.name], otherCount: 1 },
      },
      {
        leadId: theirs.lead.id,
        organizationId: theirs.org.id,
        reason: "duplicate_phone",
        details: { phone: "6095550133", organizations: [mine.name], otherCount: 1 },
      },
    ]);
    session.user = sehar;
    for (const view of [await listReviewItems(), await listReviewItems({ reason: "duplicate_phone" })]) {
      const json = JSON.stringify(view);
      expect(json).toContain(mine.name);
      expect(json).not.toContain(theirs.name);
      const item = view.groups.flatMap((g) => g.items).find((i) => i.leadId === mine.lead.id);
      expect(item?.details).toMatchObject({ organizations: [], otherCount: 1 });
    }
    session.user = admin;
    expect(JSON.stringify(await listReviewItems({ reason: "duplicate_phone" }))).toContain(theirs.name);
  });

  it("leaves items on leads in Trash out of every filter", async () => {
    const { org, lead } = await makeOrg();
    const [item] = await db()
      .insert(reviewItems)
      .values({ leadId: lead.id, organizationId: org.id, reason: "missing_phone", details: { problem: "blank" } })
      .returning();
    await trashOrganization(org.id);
    for (const view of [await listReviewItems(), await listReviewItems({ reason: "missing_phone" })]) {
      expect(view.groups.flatMap((g) => g.items).map((i) => i.id)).not.toContain(item.id);
    }
    const [stillThere] = await db().select().from(reviewItems).where(and(eq(reviewItems.id, item.id)));
    expect(stillThere.resolvedAt).toBeNull();
  });
});
