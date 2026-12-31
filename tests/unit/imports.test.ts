import { readFileSync } from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, DatabaseHandle } from "@/db/client";
import {
  importBatches,
  leadStatusHistory,
  leads,
  organizations,
  reviewItems,
  users,
  type User,
} from "@/db/schema";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import { REVIEW_REASON_LABELS } from "@/lib/import-types";
import { EMPTY_QUERY } from "@/lib/lead-query";
import { ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { importOrganizations, listImportBatches, previewOrganizationImport } from "@/server/imports";
import { changeLeadStatus, exportLeadsCsv, getLead, listLeads } from "@/server/leads";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { createTestDb, setupTestDb } from "../helpers/db";

/**
 * CSV import (unit 1.4) against a real in-memory database, through the REAL
 * requireUser()/requireAdmin(): only Auth.js's cookie decryption is replaced
 * (the session says "this user id"), as in user-admin.test.ts.
 */

const session = vi.hoisted(() => ({ userId: null as string | null, db: null as unknown }));

vi.mock("next-auth", () => ({
  default: () => ({
    handlers: {},
    auth: async () => (session.userId ? { user: { id: session.userId } } : null),
    signIn: async () => {},
    signOut: async () => {},
  }),
}));
vi.mock("next/cache", () => ({ io: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  },
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));

const db = setupTestDb();
const SAMPLE = readFileSync(path.join(process.cwd(), "docs", "samples", "organizations.csv"), "utf8");

type Column = (typeof ORGANIZATION_CSV_COLUMNS)[number];
type RowValues = Partial<Record<Column, string>>;

function csv(rows: RowValues[], columns: readonly string[] = ORGANIZATION_CSV_COLUMNS): string {
  return toCsv(
    columns,
    rows.map((r) => columns.map((c) => (r as Record<string, string | undefined>)[c] ?? "")),
  );
}

let admin: User;
let sehar: User;
let eman: User;
let samA: User;
let samB: User;
let n = 0;
/** A name no other test uses. */
const unique = (label: string) => `${label} ${++n}`;
/** A phone number no other test uses. */
const phone = () => `201555${String(1000 + ++n).padStart(4, "0")}`;
/** An EIN no other test uses. */
const ein = () => String(800000000 + ++n);

async function makeUser(email: string, values: Partial<Pick<User, "name" | "role" | "status">> = {}): Promise<User> {
  const [row] = await db()
    .insert(users)
    .values({ email, name: values.name ?? null, role: "rep", status: "approved", ...values })
    .returning();
  return row;
}

async function orgByName(name: string) {
  const [row] = await db()
    .select({ org: organizations, lead: leads })
    .from(organizations)
    .innerJoin(leads, eq(leads.organizationId, organizations.id))
    .where(eq(organizations.name, name));
  return row;
}

async function itemsFor(leadId: string) {
  return db().select().from(reviewItems).where(eq(reviewItems.leadId, leadId)).orderBy(asc(reviewItems.reason));
}

function signedInAs(user: { id: string } | null) {
  session.userId = user?.id ?? null;
}

beforeAll(async () => {
  session.db = db() as Database;
  admin = await makeUser("waleed@properlypr.com", { name: "Waleed", role: "admin" });
  sehar = await makeUser("sehar@properlypr.com", { name: "Sehar" });
  eman = await makeUser("eman@properlypr.com", { name: "Eman Ali" });
  samA = await makeUser("sam.lee@properlypr.com", { name: "Sam Lee" });
  samB = await makeUser("sam.ortiz@properlypr.com", { name: "Sam Ortiz" });
  // Not approved, so never matched.
  await makeUser("zara@properlypr.com", { name: "Zara", status: "pending" });
});

beforeEach(() => {
  session.db = db() as Database;
  signedInAs(admin);
});

describe("who may import", () => {
  it("every approved user, reps included (unit 1.6): a rep's preview works and saves nothing", async () => {
    signedInAs(sehar);
    const preview = await previewOrganizationImport({ fileName: "organizations.csv", text: SAMPLE });
    expect(preview.counts).toMatchObject({ total: 6, created: 6, otherReps: 0 });
    // Four of the six rows name Sehar, two name Eman: those two would leave her lists.
    expect(preview.counts.assignedToOthers).toBe(2);
    expect(await listImportBatches()).toEqual([]);
    const [{ count }] = (await db().execute<{ count: number }>(sql`select count(*)::int as count from import_batches`)).rows;
    expect(count).toBe(0);
  });

  it("redirects a signed-out or pending caller", async () => {
    signedInAs(null);
    await expect(previewOrganizationImport({ fileName: "a.csv", text: SAMPLE })).rejects.toThrow("NEXT_REDIRECT /sign-in");
    signedInAs(await makeUser("waiting@properlypr.com", { role: "admin", status: "pending" }));
    await expect(importOrganizations({ fileName: "a.csv", text: SAMPLE })).rejects.toThrow("NEXT_REDIRECT /pending");
  });
});

describe("importing the sample file", () => {
  let batchId: string;
  const events: WorkspaceEvent[] = [];

  beforeAll(async () => {
    signedInAs(admin);
    session.db = db() as Database;
    const stop = subscribeToEvents((e) => events.push(e));
    const result = await importOrganizations({ fileName: "C:\\Users\\me\\organizations.csv", text: SAMPLE });
    stop();
    batchId = result.batchId;
  });

  it("the preview said what the import then did", async () => {
    // A second preview of the same file now sees all six as already imported.
    const again = await previewOrganizationImport({ fileName: "organizations.csv", text: SAMPLE });
    expect(again.counts).toMatchObject({ total: 6, created: 0, updated: 6, unchanged: 6, invalid: 0, reviewItems: 0 });
  });

  it("records the batch with who uploaded it and the counts", async () => {
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, batchId));
    expect(batch).toMatchObject({ fileName: "organizations.csv", uploadedById: admin.id, rowCount: 6, importedCount: 6, reviewCount: 1 });
  });

  it("creates six organizations with one lead each, all New, reps matched by first name", async () => {
    const rows = await db()
      .select({ org: organizations, lead: leads })
      .from(organizations)
      .innerJoin(leads, eq(leads.organizationId, organizations.id))
      .where(eq(organizations.importBatchId, batchId))
      .orderBy(asc(organizations.name));
    expect(rows.map((r) => r.org.name)).toEqual([
      "101 INC",
      "109 JAMES PARKER INC",
      "120 EAST STATE INCORPORATED",
      "16 CRESCENT AVENUE INC",
      "176 CARES",
      "180 TURNING LIVES AROUND INC",
    ]);
    expect(new Set(rows.map((r) => r.lead.status))).toEqual(new Set(["new"]));
    expect(rows.map((r) => r.lead.assignedRepId)).toEqual([sehar.id, eman.id, sehar.id, eman.id, sehar.id, sehar.id]);
    expect(rows.map((r) => r.org.assignedRepId)).toEqual(rows.map((r) => r.lead.assignedRepId));
    expect(rows[0].lead).toMatchObject({ phone: "6095200900", importedStatus: "Contact review", workTab: "Review", dueDate: "2026-12-03", doNotCall: false });
    expect(rows[0].org).toMatchObject({ ein: "237057664", domain: "fund101.org", reportedRevenueUsd: 382497 });
  });

  it("writes a timeline row with source import for each lead", async () => {
    const { lead } = await orgByName("16 CRESCENT AVENUE INC");
    const history = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, lead.id));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      kind: "status_change",
      fromStatus: null,
      toStatus: "new",
      source: "import",
      changedById: admin.id,
    });
    expect(history[0].note).toContain("Imported from organizations.csv (row 5). Status in the file: Cold calls.");
  });

  it("creates a missing-phone review item for the row without a phone", async () => {
    const { lead, org } = await orgByName("109 JAMES PARKER INC");
    expect(lead.phone).toBeNull();
    const items = await itemsFor(lead.id);
    expect(items.map((i) => i.reason)).toEqual(["missing_phone"]);
    expect(items[0]).toMatchObject({ organizationId: org.id, details: { problem: "blank", batchId, line: 3 } });
  });

  it("publishes one leads.imported event that every signed-in person receives", () => {
    const imported = events.filter((e) => e.type === "leads.imported");
    expect(imported).toHaveLength(1);
    expect(eventForViewer(imported[0], { id: sehar.id, role: "rep" })).toMatchObject({ type: "leads.imported", batchId });
    expect(events.filter((e) => e.type === "lead.changed")).toHaveLength(0);
  });

  it("the batch filter lists exactly this import's leads", async () => {
    const page = await listLeads({ ...EMPTY_QUERY, batch: batchId });
    expect(page.total).toBe(6);
    expect(page.rows.every((r) => r.importBatchId === batchId)).toBe(true);
    const batches = await listImportBatches();
    expect(batches.map((b) => b.id)).toContain(batchId);
  });

  it("shows the file's Status on the lead record", async () => {
    const { lead } = await orgByName("176 CARES");
    expect((await getLead(lead.id)).importedStatus).toBe("Conversation review");
  });
});

describe("preview", () => {
  it("counts clean rows, rows with review items (and why) and invalid rows, and stores nothing", async () => {
    const shared = phone();
    const text = csv([
      { Organization: unique("Clean"), Phone: phone(), "Assigned rep": "Sehar" },
      { Organization: unique("Unmatched A"), Phone: phone(), "Assigned rep": "Sahar" },
      { Organization: unique("Unmatched B"), Phone: phone(), "Assigned rep": "sahar" },
      { Organization: unique("Two Sams"), Phone: phone(), "Assigned rep": "Sam" },
      { Organization: unique("No phone"), "Assigned rep": "Eman" },
      { Organization: unique("Shared 1"), Phone: shared },
      { Organization: unique("Shared 2"), Phone: shared },
      { Organization: "", Phone: phone() },
      { Organization: unique("Bad date"), "Due date": "31/31/2026" },
    ]);
    const before = (await db().select({ id: organizations.id }).from(organizations)).length;
    const preview = await previewOrganizationImport({ fileName: "p.csv", text });
    expect(preview.blocked).toBeNull();
    expect(preview.counts).toMatchObject({ total: 9, clean: 1, withReview: 6, invalid: 2, created: 7, updated: 0, merged: 0, reviewItems: 8 });
    expect(Object.fromEntries(preview.reasons.map((r) => [r.label, r.count]))).toEqual({
      'Rep "Sahar" not matched': 2,
      'Rep "Sam" matches 2 people': 1,
      "No phone number": 1,
      "Phone shared with another organization": 2,
      "Organization name missing": 1,
      "Due date isn't a date": 1,
    });
    expect(preview.rows).toHaveLength(9);
    expect(preview.rows[0]).toMatchObject({ action: "create", repName: "Sehar", reviews: [] });
    expect(preview.rows[1]).toMatchObject({ action: "create", repName: null, repCell: "Sahar", reviews: ['Rep "Sahar" not matched'] });
    expect(preview.rows[7]).toMatchObject({ action: "skip", errors: ["Organization name is missing"] });
    expect((await db().select({ id: organizations.id }).from(organizations)).length).toBe(before);
  });

  it("a revenue that can't be read imports the row with revenue left empty, not as invalid (user decision)", async () => {
    const vague = unique("Vague revenue");
    const text = csv([
      { Organization: vague, Phone: phone(), "Reported revenue (USD)": "about 2M", "Tax period": "2025-06", "Assigned rep": "Sehar" },
    ]);
    const preview = await previewOrganizationImport({ fileName: "revenue.csv", text });
    expect(preview.counts).toMatchObject({ total: 1, clean: 1, withReview: 0, invalid: 0, created: 1, reviewItems: 0 });
    expect(preview.reasons).toEqual([]);
    expect(preview.rows[0]).toMatchObject({ action: "create", errors: [], reviews: [] });

    const result = await importOrganizations({ fileName: "revenue.csv", text });
    expect(result.counts).toMatchObject({ created: 1, invalid: 0, reviewItems: 0 });
    const { org, lead } = await orgByName(vague);
    expect(org).toMatchObject({ reportedRevenueUsd: null, taxPeriod: "2025-06", assignedRepId: sehar.id });
    expect(await itemsFor(lead.id)).toEqual([]);
    const skipped = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.reason, "csv_row_invalid"), sql`${reviewItems.details}->>'batchId' = ${result.batchId}`));
    expect(skipped).toEqual([]);
  });

  it("shows only the first 20 rows", async () => {
    const rows = Array.from({ length: 25 }, () => ({ Organization: unique("Many"), Phone: phone() }));
    const preview = await previewOrganizationImport({ fileName: "many.csv", text: csv(rows) });
    expect(preview.counts.total).toBe(25);
    expect(preview.rows).toHaveLength(20);
  });

  it("reports the columns: missing optional ones are fine, extra ones are ignored", async () => {
    const text = toCsv(["organization", "PHONE", "Notes from Bob"], [[unique("Few columns"), phone(), "call after 3"]]);
    const preview = await previewOrganizationImport({ fileName: "few.csv", text });
    expect(preview.blocked).toBeNull();
    expect(preview.columns.matched.map((m) => m.column)).toEqual(["Organization", "Phone"]);
    expect(preview.columns.ignored).toEqual(["Notes from Bob"]);
    expect(preview.columns.missingOptional).toHaveLength(22);
  });

  it("a file without an Organization column can't be imported", async () => {
    const text = csv([{ Phone: phone() }], ["Company", "Phone"]);
    const preview = await previewOrganizationImport({ fileName: "nope.csv", text });
    expect(preview.blocked).toMatch(/no "Organization" column/);
    expect(preview.columns.missingRequired).toEqual(["Organization"]);
    await expect(importOrganizations({ fileName: "nope.csv", text })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("refuses text over 10 MB", async () => {
    const text = `Organization\r\n${"x".repeat(10 * 1024 * 1024)}\r\n`;
    await expect(previewOrganizationImport({ fileName: "huge.csv", text })).rejects.toThrow(/larger than 10 MB/);
    await expect(importOrganizations({ fileName: "huge.csv", text })).rejects.toThrow(/larger than 10 MB/);
  });
});

describe("reps", () => {
  it("matches exactly and ignoring case; no match or two matches leave it unassigned with a review item", async () => {
    const names = { exact: unique("Rep exact"), lower: unique("Rep lower"), none: unique("Rep none"), two: unique("Rep two"), pending: unique("Rep pending") };
    await importOrganizations({
      fileName: "reps.csv",
      text: csv([
        { Organization: names.exact, Phone: phone(), "Assigned rep": "Eman" },
        { Organization: names.lower, Phone: phone(), "Assigned rep": "SEHAR" },
        { Organization: names.none, Phone: phone(), "Assigned rep": "Sahar" },
        { Organization: names.two, Phone: phone(), "Assigned rep": "Sam" },
        { Organization: names.pending, Phone: phone(), "Assigned rep": "Zara" },
      ]),
    });
    expect((await orgByName(names.exact)).lead.assignedRepId).toBe(eman.id);
    expect((await orgByName(names.lower)).lead.assignedRepId).toBe(sehar.id);
    for (const [name, rep, candidates] of [
      [names.none, "Sahar", 0],
      [names.two, "Sam", 2],
      [names.pending, "Zara", 0],
    ] as const) {
      const { lead, org } = await orgByName(name);
      expect(lead.assignedRepId, name).toBeNull();
      expect(org.assignedRepId, name).toBeNull();
      const items = await itemsFor(lead.id);
      expect(items.map((i) => [i.reason, i.details]), name).toEqual([
        ["rep_not_matched", expect.objectContaining({ repName: rep, candidates })],
      ]);
    }
    expect([samA.id, samB.id]).not.toContain((await orgByName(names.two)).lead.assignedRepId);
  });
});

describe("an import that gives an existing lead to a rep (unit 1.5)", () => {
  it("tells everyone who could see the lead before, and can't now, to hide it", async () => {
    const name = unique("Reassigned by import");
    const number = ein();
    await importOrganizations({ fileName: "first.csv", text: csv([{ Organization: name, EIN: number, Phone: phone() }]) });
    const { lead } = await orgByName(name);
    expect(lead.assignedRepId).toBeNull();

    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      await importOrganizations({ fileName: "second.csv", text: csv([{ Organization: name, EIN: number, "Assigned rep": "Sehar" }]) });
    } finally {
      stop();
    }
    expect((await orgByName(name)).lead.assignedRepId).toBe(sehar.id);
    const [imported] = events.filter((e) => e.type === "leads.imported");
    expect(imported).toMatchObject({ reassigned: [{ leadId: lead.id, assignedRepId: sehar.id, previousAssignedRepId: null }] });
    // Eman could see it while it was unassigned: her table, board and slide-over drop it.
    expect(eventForViewer(imported, { id: eman.id, role: "rep" })).toMatchObject({ type: "leads.imported", hiddenLeadIds: [lead.id] });
    expect(eventForViewer(imported, { id: sehar.id, role: "rep" })).toMatchObject({ hiddenLeadIds: [] });
    expect(eventForViewer(imported, { id: admin.id, role: "admin" })).toMatchObject({ hiddenLeadIds: [] });
  });

  it("an import that only creates new organizations hides nothing", async () => {
    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      await importOrganizations({ fileName: "new.csv", text: csv([{ Organization: unique("Brand new"), Phone: phone(), "Assigned rep": "Eman" }]) });
    } finally {
      stop();
    }
    const [imported] = events.filter((e) => e.type === "leads.imported");
    expect(imported).toMatchObject({ reassigned: [] });
    expect(eventForViewer(imported, { id: sehar.id, role: "rep" })).toMatchObject({ hiddenLeadIds: [] });
  });
});

describe("do not call (done rules 2 and 5)", () => {
  it("Status 'Do not call' or 'No call-back' imports as New with the do-not-call flag set, and stays out of Download CSV", async () => {
    const dnc = unique("DNC status");
    const noCallBack = unique("No call-back status");
    await importOrganizations({
      fileName: "dnc.csv",
      text: csv([
        { Organization: dnc, Phone: phone(), Status: "Do not call" },
        { Organization: noCallBack, Phone: phone(), Status: "No call-back" },
      ]),
    });
    for (const name of [dnc, noCallBack]) {
      const { lead } = await orgByName(name);
      expect(lead, name).toMatchObject({ status: "new", doNotCall: true });
      const [history] = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, lead.id));
      expect(history.note).toContain("Marked do not call");
    }
    const { csv: exported } = await exportLeadsCsv({ ...EMPTY_QUERY, q: "status" });
    expect(exported).not.toContain(dnc);
    expect(exported).not.toContain(noCallBack);
  });

  it("the flag stays when the lead later moves to another status", async () => {
    const name = unique("DNC sticky");
    await importOrganizations({ fileName: "dnc.csv", text: csv([{ Organization: name, Phone: phone(), Status: "Do not call" }]) });
    const { lead } = await orgByName(name);
    await changeLeadStatus(lead.id, "interested");
    expect((await orgByName(name)).lead).toMatchObject({ status: "interested", doNotCall: true });
  });

  it("a skipped row that says do not call still marks the same organization, in the CRM or in the file", async () => {
    const inCrm = unique("DNC skipped crm");
    const inCrmEin = ein();
    const inFile = unique("DNC skipped file");
    const nowhere = unique("DNC skipped nowhere");
    await importOrganizations({ fileName: "first.csv", text: csv([{ Organization: inCrm, EIN: inCrmEin, Phone: phone() }]) });
    expect((await orgByName(inCrm)).lead.doNotCall).toBe(false);

    const preview = await previewOrganizationImport({
      fileName: "second.csv",
      text: csv([
        { Organization: inCrm, EIN: inCrmEin, Status: "Do not call", "Due date": "someday" },
        { Organization: inFile, Domain: "dnc-file.example.org", Phone: phone() },
        { Organization: inFile, Domain: "dnc-file.example.org", Status: "DNC", "Due date": "someday" },
        { Organization: nowhere, Status: "Do not call", "Due date": "someday" },
      ]),
    });
    expect(preview.counts).toMatchObject({ invalid: 3, created: 1 });
    expect(preview.rows.filter((r) => r.action === "skip").every((r) => r.doNotCall)).toBe(true);

    const result = await importOrganizations({
      fileName: "second.csv",
      text: csv([
        { Organization: inCrm, EIN: inCrmEin, Status: "Do not call", "Due date": "someday" },
        { Organization: inFile, Domain: "dnc-file.example.org", Phone: phone() },
        { Organization: inFile, Domain: "dnc-file.example.org", Status: "DNC", "Due date": "someday" },
        { Organization: nowhere, Status: "Do not call", "Due date": "someday" },
      ]),
    });
    const crmLead = (await orgByName(inCrm)).lead;
    expect(crmLead).toMatchObject({ doNotCall: true, dueDate: null });
    const notes = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, crmLead.id));
    expect(notes.some((h) => h.source === "import" && h.note?.includes("Marked do not call from second.csv (row 2)"))).toBe(true);
    expect((await orgByName(inFile)).lead.doNotCall).toBe(true);
    // Not in the CRM and not in the file: nothing to mark, and nothing is created.
    expect(await db().select().from(organizations).where(eq(organizations.name, nowhere))).toEqual([]);
    const skipped = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.reason, "csv_row_invalid"), sql`${reviewItems.details}->>'batchId' = ${result.batchId}`));
    expect(skipped).toHaveLength(3);
    expect(skipped.every((i) => (i.details as { doNotCall?: boolean }).doNotCall === true)).toBe(true);
  });

  it("a skipped row with no name but a known EIN still marks that organization", async () => {
    const inCrm = unique("DNC nameless crm");
    const inCrmEin = ein();
    const inFile = unique("DNC nameless file");
    const inFileEin = ein();
    await importOrganizations({ fileName: "first.csv", text: csv([{ Organization: inCrm, EIN: inCrmEin, Phone: phone() }]) });
    const text = csv([
      { Organization: "", EIN: `${inCrmEin.slice(0, 2)}-${inCrmEin.slice(2)}`, Status: "Do not call" },
      { Organization: inFile, EIN: inFileEin, Phone: phone() },
      { Organization: "", EIN: inFileEin, Status: "DNC" },
      { Organization: "", Status: "Do not call" },
    ]);
    const preview = await previewOrganizationImport({ fileName: "nameless.csv", text });
    expect(preview.rows.map((r) => [r.line, r.action, r.skippedDoNotCall])).toEqual([
      [2, "skip", "in_crm"],
      [3, "create", null],
      [4, "skip", "in_file"],
      [5, "skip", "not_found"],
    ]);
    // The in-file organization's own preview row shows the combined flag.
    expect(preview.rows[1].doNotCall).toBe(true);
    expect(preview.counts.doNotCallOnly).toBe(1);

    const result = await importOrganizations({ fileName: "nameless.csv", text });
    expect(result.counts.doNotCallOnly).toBe(1);
    expect((await orgByName(inCrm)).lead.doNotCall).toBe(true);
    expect((await orgByName(inFile)).lead.doNotCall).toBe(true);
    const items = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.reason, "csv_row_invalid"), sql`${reviewItems.details}->>'batchId' = ${result.batchId}`))
      .orderBy(sql`(${reviewItems.details}->>'line')::int`);
    expect(items.map((i) => (i.details as { doNotCallMarked?: boolean }).doNotCallMarked)).toEqual([true, true, false]);
  });

  it("a file whose only usable effect is do not call on a skipped row still imports", async () => {
    const name = unique("DNC only");
    const number = ein();
    await importOrganizations({ fileName: "a.csv", text: csv([{ Organization: name, EIN: number, Phone: phone() }]) });
    const text = csv([{ Organization: name, EIN: number, Status: "Do not call", "Due date": "later" }]);
    const preview = await previewOrganizationImport({ fileName: "b.csv", text });
    expect(preview.counts).toMatchObject({ created: 0, updated: 0, invalid: 1, doNotCallOnly: 1 });
    await importOrganizations({ fileName: "b.csv", text });
    expect((await orgByName(name)).lead.doNotCall).toBe(true);
    // Once it is marked, the same file has nothing left to do.
    await expect(importOrganizations({ fileName: "b.csv", text })).rejects.toBeInstanceOf(InvalidInputError);
  });
});

describe("phones", () => {
  it("flags a phone shared within the file and with an organization already in the CRM", async () => {
    const inFile = phone();
    const a = unique("Share A");
    const b = unique("Share B");
    await importOrganizations({ fileName: "a.csv", text: csv([{ Organization: a, Phone: inFile }]) });
    // a is in the CRM now; b and c share its number, and c also shares with b in the file.
    const c = unique("Share C");
    await importOrganizations({
      fileName: "b.csv",
      text: csv([
        { Organization: b, Phone: inFile },
        { Organization: c, Phone: `(${inFile.slice(0, 3)}) ${inFile.slice(3, 6)}-${inFile.slice(6)}` },
      ]),
    });
    const leadB = (await orgByName(b)).lead;
    const leadC = (await orgByName(c)).lead;
    expect(leadC.phone).toBe(inFile);
    const [itemB] = await itemsFor(leadB.id);
    expect(itemB).toMatchObject({ reason: "duplicate_phone", details: { phone: inFile, otherCount: 2 } });
    expect((itemB.details as { organizations: string[] }).organizations.sort()).toEqual([a, c].sort());
    const [itemC] = await itemsFor(leadC.id);
    expect(itemC.reason).toBe("duplicate_phone");
    // The organization that was there first isn't flagged by someone else's import.
    expect(await itemsFor((await orgByName(a)).lead.id)).toEqual([]);
  });

  it("a blank phone and a phone that isn't a US number are missing-phone items", async () => {
    const blank = unique("Blank phone");
    const odd = unique("Odd phone");
    await importOrganizations({
      fileName: "phones.csv",
      text: csv([
        { Organization: blank, Phone: "" },
        { Organization: odd, Phone: "+44 20 7946 0958" },
      ]),
    });
    expect((await itemsFor((await orgByName(blank)).lead.id)).map((i) => i.details)).toEqual([
      expect.objectContaining({ problem: "blank" }),
    ]);
    const oddLead = (await orgByName(odd)).lead;
    expect(oddLead.phone).toBeNull();
    expect((await itemsFor(oddLead.id)).map((i) => i.details)).toEqual([
      expect.objectContaining({ problem: "not_us_number", phone: "+44 20 7946 0958" }),
    ]);
  });
});

describe("organizations already in the CRM", () => {
  it("same EIN: fills only the empty fields, keeps the status and rep, and adds no organization", async () => {
    const theEin = ein();
    const name = unique("By EIN");
    await importOrganizations({
      fileName: "first.csv",
      text: csv([{ Organization: name, EIN: theEin, Phone: "", "Mailing address": "1 Old Rd", "Assigned rep": "Sehar", "Work tab": "Available" }]),
    });
    const before = await orgByName(name);
    await changeLeadStatus(before.lead.id, "voicemail");

    const newPhone = phone();
    const preview = await previewOrganizationImport({
      fileName: "second.csv",
      text: csv([
        {
          Organization: `${name} (renamed)`,
          EIN: `${theEin.slice(0, 2)}-${theEin.slice(2)}`,
          Phone: newPhone,
          "Mailing address": "99 New Rd",
          "Person name": "Grace Kim",
          "Assigned rep": "Eman",
          "Work tab": "Review",
          Status: "Do not call",
        },
      ]),
    });
    expect(preview.counts).toMatchObject({ created: 0, updated: 1, unchanged: 0 });
    expect(preview.rows[0]).toMatchObject({ action: "update", matchedName: name });

    await importOrganizations({
      fileName: "second.csv",
      text: csv([
        {
          Organization: `${name} (renamed)`,
          EIN: `${theEin.slice(0, 2)}-${theEin.slice(2)}`,
          Phone: newPhone,
          "Mailing address": "99 New Rd",
          "Person name": "Grace Kim",
          "Assigned rep": "Eman",
          "Work tab": "Review",
          Status: "Do not call",
        },
      ]),
    });
    const orgs = await db().select().from(organizations).where(eq(organizations.ein, theEin));
    expect(orgs).toHaveLength(1);
    const after = await orgByName(name);
    expect(after.org).toMatchObject({ name, mailingAddress: "1 Old Rd", assignedRepId: sehar.id, importBatchId: before.org.importBatchId });
    expect(after.lead).toMatchObject({
      status: "voicemail",
      phone: newPhone,
      personName: "Grace Kim",
      workTab: "Available",
      assignedRepId: sehar.id,
      doNotCall: true,
      version: before.lead.version + 2,
    });
    const history = await db()
      .select()
      .from(leadStatusHistory)
      .where(eq(leadStatusHistory.leadId, after.lead.id))
      .orderBy(asc(leadStatusHistory.createdAt));
    // Unit 3.7e: Voicemail chosen by a person started the No answer follow-up; the file's do not call
    // stopped it (the CRM's row comes after the import's).
    const imported = history.filter((h) => h.source === "import").at(-1);
    expect(imported).toMatchObject({ kind: "note", source: "import", fromStatus: "voicemail", toStatus: "voicemail" });
    expect(imported?.note).toContain("Filled in: contact name, phone");
    expect(imported?.note).toContain("Marked do not call");
    expect(history.at(-1)).toMatchObject({ kind: "track_ended", source: "crm" });
    expect(history.at(-1)?.note).toMatch(/^No answer follow-up stopped: the lead is do not call\./);
    // The missing-phone item from the first import is still open (a person resolves it), and no new one was added.
    expect((await itemsFor(after.lead.id)).map((i) => i.reason)).toEqual(["missing_phone"]);
  });

  it("same name and domain (no EIN): fills empty fields; a name match alone is a new organization", async () => {
    const name = unique("Plumbing Co");
    await importOrganizations({
      fileName: "first.csv",
      text: csv([{ Organization: name, Domain: "plumbco.example", Phone: phone() }]),
    });
    await importOrganizations({
      fileName: "second.csv",
      text: csv([
        { Organization: name.toUpperCase(), Website: "https://www.plumbco.example/", Domain: "www.PlumbCo.example", Phone: phone(), "Assigned rep": "eman" },
        { Organization: name, Domain: "other.example", Phone: phone() },
        { Organization: name, Phone: phone() },
      ]),
    });
    const all = await db()
      .select({ org: organizations, lead: leads })
      .from(organizations)
      .innerJoin(leads, eq(leads.organizationId, organizations.id))
      .where(sql`lower(${organizations.name}) = lower(${name})`)
      .orderBy(asc(organizations.createdAt));
    expect(all).toHaveLength(3);
    expect(all[0].org).toMatchObject({ name, website: "https://www.plumbco.example/", domain: "plumbco.example", assignedRepId: eman.id });
    expect(all[0].lead.assignedRepId).toBe(eman.id);
    const history = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, all[0].lead.id));
    expect(history.map((h) => h.kind).sort()).toEqual(["assignment", "status_change"]);
  });

  it("two rows of one file for the same organization become one", async () => {
    const theEin = ein();
    const name = unique("Twice");
    const preview = await previewOrganizationImport({
      fileName: "twice.csv",
      text: csv([
        { Organization: name, EIN: theEin, Phone: phone() },
        { Organization: name, EIN: theEin, "Person name": "Ann Lee" },
      ]),
    });
    expect(preview.counts).toMatchObject({ total: 2, created: 1, merged: 1 });
    expect(preview.rows[1]).toMatchObject({ action: "merge", mergedIntoLine: 2 });
  });

  it("a deleted organization doesn't count: the import creates a new one", async () => {
    const theEin = ein();
    const name = unique("Deleted");
    await importOrganizations({ fileName: "a.csv", text: csv([{ Organization: name, EIN: theEin, Phone: phone() }]) });
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.ein, theEin));
    const preview = await previewOrganizationImport({ fileName: "b.csv", text: csv([{ Organization: name, EIN: theEin, Phone: phone() }]) });
    expect(preview.counts).toMatchObject({ created: 1, updated: 0 });
  });
});

describe("one transaction", () => {
  it("a failure part-way through leaves nothing behind", async () => {
    // The database refuses one lead, after the batch and organizations were written.
    await db().execute(sql`
      create or replace function refuse_boom() returns trigger language plpgsql as $$
      begin
        if new.person_name = 'BOOM' then raise exception 'refused for the test'; end if;
        return new;
      end $$`);
    await db().execute(sql`create trigger refuse_boom before insert on leads for each row execute function refuse_boom()`);
    try {
      const before = await db().execute<{ b: number; o: number; l: number; r: number; h: number }>(sql`
        select (select count(*)::int from import_batches) as b, (select count(*)::int from organizations) as o,
               (select count(*)::int from leads) as l, (select count(*)::int from review_items) as r,
               (select count(*)::int from lead_status_history) as h`);
      const rows: RowValues[] = Array.from({ length: 1200 }, () => ({ Organization: unique("Atomic"), Phone: "" }));
      rows[1100]["Person name"] = "BOOM";
      rows.push({ Organization: "", Phone: phone() });
      await expect(importOrganizations({ fileName: "atomic.csv", text: csv(rows) })).rejects.toThrow();
      const after = await db().execute(sql`
        select (select count(*)::int from import_batches) as b, (select count(*)::int from organizations) as o,
               (select count(*)::int from leads) as l, (select count(*)::int from review_items) as r,
               (select count(*)::int from lead_status_history) as h`);
      expect(after.rows[0]).toEqual(before.rows[0]);
    } finally {
      await db().execute(sql`drop trigger refuse_boom on leads`);
    }
  });
});

describe("Download CSV round trip", () => {
  it("an exported file re-imports cleanly: into the same CRM it changes nothing, into an empty one it recreates the rows", async () => {
    const names = [unique("Roundtrip A"), unique("Roundtrip B"), unique("Roundtrip C")];
    await importOrganizations({
      fileName: "round.csv",
      text: csv([
        {
          Organization: names[0],
          EIN: ein(),
          Phone: phone(),
          "Person name": "Maria Alvarez",
          "Email allowed?": "Yes",
          "Assigned rep": "Sehar",
          "Reported revenue (USD)": "125000",
          "Research notes": "-starts with a dash, =and has formula characters",
          "Work tab": "Cold Call Sequence",
          Status: "Cold calls",
          "Next step": "Cold call 2",
          "Due date": "2026-12-22",
          "Agreed time (ET)": "2026-12-22 14:30",
        },
        { Organization: names[1], Domain: "roundb.example", Phone: phone(), "Assigned rep": "Eman", "Email allowed?": "No" },
        { Organization: names[2], Phone: "" },
      ]),
    });
    const { lead } = await orgByName(names[0]);
    await changeLeadStatus(lead.id, "interested");

    const { csv: exported, rowCount } = await exportLeadsCsv({ ...EMPTY_QUERY, q: "Roundtrip" });
    expect(rowCount).toBe(3);

    // The same CRM: everything is already there.
    const same = await previewOrganizationImport({ fileName: "export.csv", text: exported });
    expect(same.blocked).toBeNull();
    expect(same.columns.ignored).toEqual([]);
    // The organization with neither EIN nor domain can't be recognised (a name alone
    // isn't enough), so it would be added again; the other two change nothing.
    expect(same.counts).toMatchObject({ total: 3, invalid: 0, created: 1, updated: 2, unchanged: 2 });

    // An empty CRM with the same team.
    const other: DatabaseHandle = await createTestDb();
    try {
      session.db = other.db as Database;
      const copy = async (u: User) =>
        (await other.db.insert(users).values({ email: u.email, name: u.name, role: u.role, status: u.status }).returning())[0];
      const otherAdmin = await copy(admin);
      await copy(sehar);
      await copy(eman);
      signedInAs(otherAdmin);
      const result = await importOrganizations({ fileName: "export.csv", text: exported });
      expect(result.counts).toMatchObject({ total: 3, invalid: 0, created: 3, merged: 0 });
      const [copied] = await other.db
        .select({ org: organizations, lead: leads, rep: users.name })
        .from(organizations)
        .innerJoin(leads, eq(leads.organizationId, organizations.id))
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        .where(eq(organizations.name, names[0]));
      const original = await orgByName(names[0]);
      expect(copied.rep).toBe("Sehar");
      expect(copied.org).toMatchObject({
        ein: original.org.ein,
        reportedRevenueUsd: 125000,
        researchNotes: "-starts with a dash, =and has formula characters",
      });
      expect(copied.lead).toMatchObject({
        status: "new",
        importedStatus: "Interested",
        phone: original.lead.phone,
        personName: "Maria Alvarez",
        emailAllowed: "yes",
        workTab: "Cold Call Sequence",
        nextStep: "Cold call 2",
        dueDate: "2026-12-22",
        doNotCall: false,
      });
      expect(copied.lead.agreedTime?.toISOString()).toBe(original.lead.agreedTime?.toISOString());
      expect(copied.lead.agreedTime?.toISOString()).toBe("2026-12-22T19:30:00.000Z");
    } finally {
      session.db = db() as Database;
      await other.close();
    }
  });
});

describe("a large file", () => {
  it("imports 5,000 rows in one request in reasonable time", { timeout: 120_000 }, async () => {
    const rows: string[][] = [];
    for (let i = 0; i < 5000; i++) {
      rows.push(
        ORGANIZATION_CSV_COLUMNS.map((c) => {
          switch (c) {
            case "Organization":
              return `Bulk Org ${i}`;
            case "EIN":
              return String(700000000 + i);
            case "Phone":
              return i % 50 === 0 ? "" : String(7320000000 + i);
            case "Assigned rep":
              return i % 3 === 0 ? "Sehar" : i % 3 === 1 ? "Eman" : "Sahar";
            case "Mission / programs":
              return "Runs programs for the community. ".repeat(4);
            case "Status":
              return i % 100 === 0 ? "Do not call" : "Cold calls";
            case "Due date":
              return "2026-12-30";
            default:
              return "";
          }
        }),
      );
    }
    const text = toCsv(ORGANIZATION_CSV_COLUMNS, rows);
    const started = performance.now();
    const result = await importOrganizations({ fileName: "bulk.csv", text });
    const seconds = (performance.now() - started) / 1000;
    expect(seconds).toBeLessThan(30);
    expect(result.counts).toMatchObject({ total: 5000, created: 5000, invalid: 0 });
    const [{ count }] = (
      await db().execute<{ count: number }>(sql`select count(*)::int as count from organizations where import_batch_id = ${result.batchId}`)
    ).rows;
    expect(count).toBe(5000);
    const dnc = await db()
      .select({ id: leads.id })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(eq(organizations.importBatchId, result.batchId), eq(leads.doNotCall, true)));
    expect(dnc).toHaveLength(50);
    // 1,666 "Sahar" rows and 100 rows without a phone.
    expect(result.counts.reviewItems).toBe(1666 + 100);
  });
});

describe("Review", () => {
  it("lists unresolved items by reason; admins see everything, reps their own and unassigned leads", async () => {
    const mine = unique("Review mine");
    const theirs = unique("Review theirs");
    const unassigned = unique("Review unassigned");
    await importOrganizations({
      fileName: "review.csv",
      text: csv([
        { Organization: mine, Phone: "", "Assigned rep": "Sehar" },
        { Organization: theirs, Phone: "", "Assigned rep": "Eman" },
        { Organization: unassigned, Phone: "", "Assigned rep": "" },
        { Organization: "", Phone: phone() },
      ]),
    });
    const all = await listReviewItems();
    const names = (groups: typeof all.groups) => groups.flatMap((g) => g.items.map((i) => i.organizationName));
    expect(names(all.groups)).toEqual(expect.arrayContaining([mine, theirs, unassigned]));
    expect(all.groups.find((g) => g.reason === "csv_row_invalid")?.items.length).toBeGreaterThan(0);
    const order = Object.keys(REVIEW_REASON_LABELS);
    const reasons = all.groups.map((g) => g.reason);
    expect(reasons).toEqual([...reasons].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    expect(all.total).toBe(all.groups.reduce((sum, g) => sum + g.total, 0));

    signedInAs(sehar);
    const forSehar = await listReviewItems();
    const seen = names(forSehar.groups);
    expect(seen).toContain(mine);
    expect(seen).toContain(unassigned);
    expect(seen).not.toContain(theirs);
    expect(forSehar.groups.some((g) => g.reason === "csv_row_invalid")).toBe(false);
    const item = (name: string) => forSehar.groups.flatMap((g) => g.items).find((i) => i.organizationName === name)!;
    expect(item(mine).canResolve).toBe(true);
    expect(item(unassigned).canResolve).toBe(false);
  });

  it("the assigned rep and admins can mark an item resolved; other reps can't", async () => {
    const name = unique("Resolve me");
    const other = unique("Resolve other");
    await importOrganizations({
      fileName: "resolve.csv",
      text: csv([
        { Organization: name, Phone: "", "Assigned rep": "Sehar" },
        { Organization: other, Phone: "", "Assigned rep": "" },
      ]),
    });
    const [mine] = await itemsFor((await orgByName(name)).lead.id);
    const [unassigned] = await itemsFor((await orgByName(other)).lead.id);

    signedInAs(eman);
    await expect(resolveReviewItem(mine.id)).rejects.toBeInstanceOf(ForbiddenError);
    signedInAs(sehar);
    await expect(resolveReviewItem(unassigned.id)).rejects.toBeInstanceOf(ForbiddenError);
    await resolveReviewItem(mine.id);
    await expect(resolveReviewItem(mine.id)).rejects.toBeInstanceOf(NotFoundError);
    signedInAs(admin);
    await resolveReviewItem(unassigned.id);

    const rows = await db()
      .select()
      .from(reviewItems)
      .where(inArray(reviewItems.id, [mine.id, unassigned.id]))
      .orderBy(asc(reviewItems.resolvedAt));
    expect(rows.map((r) => r.resolvedById).sort()).toEqual([admin.id, sehar.id].sort());
    const listed = (await listReviewItems()).groups.flatMap((g) => g.items.map((i) => i.id));
    expect(listed).not.toContain(mine.id);
    expect(listed).not.toContain(unassigned.id);
    await expect(resolveReviewItem("not-an-id")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("leaves out items whose lead was deleted", async () => {
    const name = unique("Deleted review");
    await importOrganizations({ fileName: "d.csv", text: csv([{ Organization: name, Phone: "" }]) });
    const { lead } = await orgByName(name);
    await db().update(leads).set({ deletedAt: new Date() }).where(and(eq(leads.id, lead.id), isNull(leads.deletedAt)));
    const listed = (await listReviewItems()).groups.flatMap((g) => g.items.map((i) => i.organizationName));
    expect(listed).not.toContain(name);
    // ...and they can't be resolved either.
    const [item] = await itemsFor(lead.id);
    await expect(resolveReviewItem(item.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await db().select().from(reviewItems).where(eq(reviewItems.id, item.id)))[0].resolvedAt).toBeNull();
  });

  it("a shared phone names the other organizations to admins; reps only see how many there are", async () => {
    const number = phone();
    const theirs = unique("Shared theirs");
    const mine = unique("Shared mine");
    await importOrganizations({ fileName: "t.csv", text: csv([{ Organization: theirs, Phone: number, "Assigned rep": "Eman" }]) });
    await importOrganizations({ fileName: "m.csv", text: csv([{ Organization: mine, Phone: number, "Assigned rep": "Sehar" }]) });
    const shared = (groups: Awaited<ReturnType<typeof listReviewItems>>["groups"]) =>
      groups.flatMap((g) => g.items).find((i) => i.organizationName === mine && i.reason === "duplicate_phone")!;

    expect(shared((await listReviewItems()).groups).details).toMatchObject({ phone: number, organizations: [theirs], otherCount: 1 });
    signedInAs(sehar);
    const forSehar = shared((await listReviewItems()).groups).details;
    expect(forSehar).toMatchObject({ phone: number, organizations: [], otherCount: 1 });
    expect(JSON.stringify(forSehar)).not.toContain(theirs);
  });
});

describe("a rep's import (unit 1.6)", () => {
  it("creates organizations for whichever rep the file names; those given to others leave the rep's lists", async () => {
    const own = unique("Rep import own");
    const open = unique("Rep import open");
    const others = unique("Rep import others");
    signedInAs(sehar);
    const text = csv([
      { Organization: own, Phone: phone(), "Assigned rep": "Sehar" },
      { Organization: open, Phone: "" },
      { Organization: others, Phone: phone(), "Assigned rep": "Eman" },
    ]);
    const preview = await previewOrganizationImport({ fileName: "rep.csv", text });
    expect(preview.counts).toMatchObject({ created: 3, updated: 0, otherReps: 0, assignedToOthers: 1 });

    const result = await importOrganizations({ fileName: "rep.csv", text });
    expect(result.counts).toMatchObject({ created: 3, assignedToOthers: 1 });
    expect((await orgByName(own)).lead.assignedRepId).toBe(sehar.id);
    expect((await orgByName(open)).lead.assignedRepId).toBeNull();
    expect((await orgByName(others)).lead.assignedRepId).toBe(eman.id);

    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, result.batchId));
    expect(batch).toMatchObject({ uploadedById: sehar.id, importedCount: 3 });
    const [entry] = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, (await orgByName(own)).lead.id));
    expect(entry).toMatchObject({ source: "import", changedById: sehar.id });

    // Her batch filter: the two she can see; Eman's row isn't on her list.
    const page = await listLeads({ ...EMPTY_QUERY, batch: result.batchId });
    expect(page.rows.map((r) => r.organizationName).sort()).toEqual([own, open].sort());
    // The missing-phone item on the unassigned one is in her Review.
    const listed = (await listReviewItems()).groups.flatMap((g) => g.items.map((i) => i.organizationName));
    expect(listed).toContain(open);
  });

  it("fills in her own and unassigned organizations, and leaves another rep's alone except for do not call", async () => {
    const mineEin = ein();
    const openEin = ein();
    const theirsEin = ein();
    const mine = unique("Rep fill mine");
    const open = unique("Rep fill open");
    const theirs = unique("Rep fill theirs");
    const theirsPhone = phone();
    // An admin's earlier import.
    await importOrganizations({
      fileName: "admin.csv",
      text: csv([
        { Organization: mine, EIN: mineEin, Phone: phone(), "Assigned rep": "Sehar" },
        { Organization: open, EIN: openEin, Phone: phone() },
        { Organization: theirs, EIN: theirsEin, Phone: theirsPhone, "Assigned rep": "Eman" },
      ]),
    });
    const theirsBefore = await orgByName(theirs);

    signedInAs(sehar);
    const text = csv([
      { Organization: mine, EIN: mineEin, "Mailing address": "1 Mine St" },
      { Organization: open, EIN: openEin, "Mailing address": "2 Open St", "Assigned rep": "Eman" },
      {
        Organization: `${theirs} renamed`,
        EIN: theirsEin,
        "Mailing address": "3 Theirs St",
        "Person name": "Not Eman's contact",
        "Assigned rep": "Sehar",
        Status: "Do not call",
      },
    ]);
    const preview = await previewOrganizationImport({ fileName: "fill.csv", text });
    expect(preview.counts).toMatchObject({ created: 0, updated: 2, otherReps: 1, otherRepsDoNotCall: 1, assignedToOthers: 1 });
    const theirsRow = preview.rows.find((r) => r.line === 4)!;
    // Matched, but not named: the name in the CRM isn't hers to read.
    expect(theirsRow).toMatchObject({ action: "update", otherRep: true, matchedName: null, doNotCall: true });
    expect(preview.rows.find((r) => r.line === 2)).toMatchObject({ otherRep: false, matchedName: mine });

    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      await importOrganizations({ fileName: "fill.csv", text });
    } finally {
      stop();
    }
    expect((await orgByName(mine)).org.mailingAddress).toBe("1 Mine St");
    const openAfter = await orgByName(open);
    expect(openAfter.org.mailingAddress).toBe("2 Open St");
    // The file gave the unassigned one to Eman: it leaves Sehar's screens.
    expect(openAfter.lead.assignedRepId).toBe(eman.id);
    const [imported] = events.filter((e) => e.type === "leads.imported");
    expect(eventForViewer(imported, { id: sehar.id, role: "rep" })).toMatchObject({ hiddenLeadIds: [openAfter.lead.id] });

    // Eman's organization: no field filled, no rep change, no review item, but do not call.
    const theirsAfter = await orgByName(theirs);
    expect(theirsAfter.org).toMatchObject({ name: theirs, mailingAddress: null, assignedRepId: eman.id });
    expect(theirsAfter.lead).toMatchObject({
      personName: theirsBefore.lead.personName,
      assignedRepId: eman.id,
      status: "new",
      doNotCall: true,
      version: theirsBefore.lead.version + 1,
    });
    const history = await db()
      .select()
      .from(leadStatusHistory)
      .where(eq(leadStatusHistory.leadId, theirsAfter.lead.id))
      .orderBy(asc(leadStatusHistory.createdAt));
    expect(history.at(-1)).toMatchObject({ kind: "note", source: "import", changedById: sehar.id });
    expect(history.at(-1)?.note).toContain("Marked do not call from fill.csv (row 4)");
    expect(await itemsFor(theirsAfter.lead.id)).toEqual([]);
  });

  it("a skipped row that says do not call still marks another rep's organization", async () => {
    const theirsEin = ein();
    const theirs = unique("Rep skipped theirs");
    await importOrganizations({ fileName: "admin.csv", text: csv([{ Organization: theirs, EIN: theirsEin, Phone: phone(), "Assigned rep": "Eman" }]) });
    signedInAs(sehar);
    // No name: skipped, but its EIN finds Eman's organization.
    const text = csv([
      { Organization: "", EIN: theirsEin, Status: "Do not call" },
      { Organization: unique("Rep skipped new"), Phone: phone() },
    ]);
    await importOrganizations({ fileName: "skip.csv", text });
    expect((await orgByName(theirs)).lead).toMatchObject({ doNotCall: true, assignedRepId: eman.id });
  });

  it("a file of only other reps' organizations has nothing for her to import", async () => {
    const theirsEin = ein();
    const theirs = unique("Rep nothing theirs");
    await importOrganizations({ fileName: "admin.csv", text: csv([{ Organization: theirs, EIN: theirsEin, Phone: phone(), "Assigned rep": "Eman" }]) });
    signedInAs(sehar);
    const text = csv([{ Organization: theirs, EIN: theirsEin, "Mailing address": "Somewhere" }]);
    const preview = await previewOrganizationImport({ fileName: "nothing.csv", text });
    expect(preview.counts).toMatchObject({ created: 0, updated: 0, otherReps: 1, otherRepsDoNotCall: 0 });
    await expect(importOrganizations({ fileName: "nothing.csv", text })).rejects.toThrow(/already belongs to another rep/);
    expect((await orgByName(theirs)).org.mailingAddress).toBeNull();
  });

  it("the preview tells a rep how many organizations share a phone, never which; an admin sees the names", async () => {
    const number = phone();
    const theirs = unique("Rep phone theirs");
    await importOrganizations({ fileName: "admin.csv", text: csv([{ Organization: theirs, Phone: number, "Assigned rep": "Eman" }]) });
    const text = csv([{ Organization: unique("Rep phone mine"), Phone: number, "Assigned rep": "Sehar" }]);

    const forAdmin = await previewOrganizationImport({ fileName: "p.csv", text });
    expect(forAdmin.rows[0].reviews.join(" ")).toContain(theirs);
    signedInAs(sehar);
    const forRep = await previewOrganizationImport({ fileName: "p.csv", text });
    expect(forRep.rows[0].reviews).toHaveLength(1);
    expect(forRep.rows[0].reviews[0]).toMatch(/is also on 1 other organization$/);
    expect(JSON.stringify(forRep)).not.toContain(theirs);
  });

  it("the batch filter: a rep sees only her own imports; admins see every import", async () => {
    signedInAs(sehar);
    const mineResult = await importOrganizations({ fileName: "sehar-own.csv", text: csv([{ Organization: unique("Rep batch"), Phone: phone() }]) });
    signedInAs(admin);
    const adminResult = await importOrganizations({ fileName: "admin-own.csv", text: csv([{ Organization: unique("Admin batch"), Phone: phone() }]) });

    const all = (await listImportBatches()).map((b) => b.id);
    expect(all).toEqual(expect.arrayContaining([mineResult.batchId, adminResult.batchId]));

    signedInAs(sehar);
    const hers = await listImportBatches(adminResult.batchId);
    expect(hers.map((b) => b.id)).toContain(mineResult.batchId);
    // Not even when asked for by id.
    expect(hers.map((b) => b.id)).not.toContain(adminResult.batchId);
    const uploaders = await db()
      .select({ by: importBatches.uploadedById })
      .from(importBatches)
      .where(inArray(importBatches.id, hers.map((b) => b.id)));
    expect(new Set(uploaders.map((u) => u.by))).toEqual(new Set([sehar.id]));

    signedInAs(eman);
    expect((await listImportBatches()).map((b) => b.id)).not.toContain(mineResult.batchId);
  });
});
