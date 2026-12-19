import { and, asc, desc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase, seedId } from "@/db/seed-data";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import type { LeadStatus } from "@/lib/status-values";
import { clearDoNotCall, statusAfterClearingDoNotCall } from "@/server/do-not-call";
import { DoNotCallError, ForbiddenError, NotFoundError, OutreachPausedError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import { importOrganizations, previewOrganizationImport } from "@/server/imports";
import {
  applyLeadChangeInTx,
  changeLeadStatus,
  getLead,
  JUSTCALL_ACTOR,
  listLeads,
  markLeadDoNotCall,
} from "@/server/leads";
import { createOrganization, getOrganizationRecord, updateOrganizationDetails } from "@/server/organizations";
import { assertOutreachAllowed, outreachBlocks } from "@/server/outreach";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { trashOrganization } from "@/server/trash";
import { EMPTY_QUERY } from "@/lib/lead-query";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.3c: the user's second-batch decisions of 2026-12-19.
 *
 * - Clearing do not call keeps the lead's previous status.
 * - An organization added by hand is unassigned by default.
 * - Added by hand, it goes through the import's checks, and each issue is a
 *   Review item (never a merge).
 * - A phone that is a do-not-call lead's number gives a `dnc_phone` Review
 *   item, and while it is open the server refuses outreach
 *   (`assertOutreachAllowed`, src/server/outreach.ts); resolving it, or marking
 *   the lead do not call, ends that.
 *
 * Server functions against a seeded in-memory database with `requireUser()`
 * mocked, as in records.test.ts.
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

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

/** Letters only, so the list search never reads it as a phone. */
function tag(label = "Outreachunit"): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}q`;
}

/** A number no seeded lead has (the seed uses other area codes). */
function phone(): string {
  n++;
  return `862555${String(1000 + n).padStart(4, "0")}`;
}

async function makeOrg(
  values: { name?: string; repId?: string | null; status?: LeadStatus; doNotCall?: boolean; phone?: string | null; ein?: string | null } = {},
) {
  const name = values.name ?? tag();
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, ein: values.ein ?? null })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: values.phone ?? null,
      workingEmail: "pat@example.org",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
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

async function itemsOf(leadId: string) {
  return db().select().from(reviewItems).where(eq(reviewItems.leadId, leadId)).orderBy(asc(reviewItems.reason));
}

async function leadOf(organizationId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.organizationId, organizationId));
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

function csv(rows: Partial<Record<(typeof ORGANIZATION_CSV_COLUMNS)[number], string>>[]): string {
  return toCsv(
    ORGANIZATION_CSV_COLUMNS,
    rows.map((r) => ORGANIZATION_CSV_COLUMNS.map((c) => r[c] ?? "")),
  );
}

/** Adds an organization by hand and returns it (with "Add anyway" when asked). */
async function addByHand(values: Record<string, string>, extra: { assignedRepId?: string | null; acknowledgeDuplicates?: boolean } = {}) {
  const result = await createOrganization({ values, ...extra });
  if (result.state !== "created") throw new Error(`not created: ${JSON.stringify(result)}`);
  return result;
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
});

// --- 1. Clearing do not call keeps the previous status ------------------------------

describe("the status after clearing do not call", () => {
  it("goes back to the status before Do not call, keeps any other status, and falls back to New", () => {
    const rows = (...steps: [LeadStatus | null, LeadStatus][]) => steps.map(([fromStatus, toStatus]) => ({ fromStatus, toStatus }));
    // Newest first, as the timeline is read.
    expect(statusAfterClearingDoNotCall("do_not_call", rows(["interested", "do_not_call"], [null, "new"]))).toEqual({
      status: "interested",
      source: "previous",
    });
    // Notes while at Do not call don't count; the row that moved it there does.
    expect(
      statusAfterClearingDoNotCall("do_not_call", rows(["do_not_call", "do_not_call"], ["voicemail", "do_not_call"], ["new", "voicemail"])),
    ).toEqual({ status: "voicemail", source: "previous" });
    // A closed status is kept too (1.7 moved Not interested to New).
    expect(statusAfterClearingDoNotCall("not_interested", rows(["do_not_call", "not_interested"]))).toEqual({
      status: "not_interested",
      source: "current",
    });
    // Flagged at import: the status never was Do not call.
    expect(statusAfterClearingDoNotCall("new", rows([null, "new"]))).toEqual({ status: "new", source: "current" });
    // Created as Do not call, or no timeline: New.
    expect(statusAfterClearingDoNotCall("do_not_call", rows([null, "do_not_call"]))).toEqual({ status: "new", source: "none" });
    expect(statusAfterClearingDoNotCall("do_not_call", [])).toEqual({ status: "new", source: "none" });
  });

  it("gives a lead marked do not call by a rep its earlier status back, says so on the timeline and publishes it", async () => {
    const { lead } = await makeOrg({ repId: sehar.id, status: "interested", phone: phone() });
    session.user = sehar;
    await markLeadDoNotCall(lead.id, "Asked us to stop");
    session.user = admin;
    const { result, events } = await capture(() => clearDoNotCall(lead.id, "They called back and asked for the proposal"));
    expect(result).toMatchObject({ status: "interested", doNotCall: false, outreachBlock: null });
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({
      kind: "dnc_cleared",
      fromStatus: "do_not_call",
      toStatus: "interested",
      note: "They called back and asked for the proposal",
      changedById: admin.id,
    });
    expect(events).toHaveLength(1);
    expect(eventForViewer(events[0], sehar)).toMatchObject({ type: "lead.changed", lead: { status: "interested", doNotCall: false } });
  });

  it("gives back the status before a JustCall 'DNC Request', and the latest one when marked twice", async () => {
    const { lead } = await makeOrg({ status: "voicemail", phone: phone() });
    await db().transaction((tx) =>
      applyLeadChangeInTx(tx, JUSTCALL_ACTOR, lead.id, (current) => ({
        set: { status: "do_not_call", doNotCall: true },
        history: { kind: "status_change", fromStatus: current.status, toStatus: "do_not_call", source: "justcall", note: "DNC Request" },
      })),
    );
    expect(await clearDoNotCall(lead.id, "Wrong disposition")).toMatchObject({ status: "voicemail" });
    await changeLeadStatus(lead.id, "meeting_booked");
    await markLeadDoNotCall(lead.id, "Asked again");
    expect(await clearDoNotCall(lead.id, "Mistake again")).toMatchObject({ status: "meeting_booked" });
  });

  it("keeps the status of a lead flagged by a CSV import, also after it moved on, and gives New to one created as Do not call", async () => {
    const name = tag("Outreachimport");
    await importOrganizations({ fileName: "dnc.csv", text: csv([{ Organization: name, Phone: phone(), Status: "Do not call" }]) });
    const [row] = await db().select({ org: organizations }).from(organizations).where(eq(organizations.name, name));
    const imported = await leadOf(row.org.id);
    expect(imported).toMatchObject({ status: "new", doNotCall: true });
    expect(await clearDoNotCall(imported.id, "Imported by mistake")).toMatchObject({ status: "new", doNotCall: false });

    const moved = await makeOrg({ status: "new", doNotCall: true });
    await changeLeadStatus(moved.lead.id, "interested");
    expect(await clearDoNotCall(moved.lead.id, "They asked to hear from us")).toMatchObject({ status: "interested" });

    const created = await makeOrg({ status: "do_not_call" });
    await db().insert(leadStatusHistory).values({ leadId: created.lead.id, kind: "status_change", fromStatus: null, toStatus: "do_not_call" });
    expect(await clearDoNotCall(created.lead.id, "Marked by mistake")).toMatchObject({ status: "new" });
  });

  it("stays admins only", async () => {
    const { lead } = await makeOrg({ status: "do_not_call" });
    session.user = sehar;
    await expect(clearDoNotCall(lead.id, "Please")).rejects.toBeInstanceOf(ForbiddenError);
  });
});

// --- 2. Added by hand: unassigned by default ------------------------------------------

describe("adding an organization by hand", () => {
  it("leaves it unassigned by default for a rep and an admin; a rep may pick themselves", async () => {
    session.user = sehar;
    const plain = await addByHand({ name: tag(), phone: phone() });
    expect(plain.lead.assignedRepId).toBeNull();
    const mine = await addByHand({ name: tag(), phone: phone() }, { assignedRepId: sehar.id });
    expect(mine.lead.assignedRepId).toBe(sehar.id);
    await expect(createOrganization({ values: { name: tag() }, assignedRepId: eman.id })).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin;
    expect((await addByHand({ name: tag(), phone: phone() })).lead.assignedRepId).toBeNull();
    expect((await addByHand({ name: tag(), phone: phone() }, { assignedRepId: eman.id })).lead.assignedRepId).toBe(eman.id);
  });

  it("creates no Review item when nothing is wrong", async () => {
    const added = await addByHand({ name: tag(), phone: phone(), ein: "77-1234560" });
    expect(added.reviewReasons).toEqual([]);
    expect(await itemsOf(added.lead.id)).toEqual([]);
  });

  it("puts a missing phone on Review, saying who added it by hand and when", async () => {
    session.user = sehar;
    const name = tag();
    const added = await addByHand({ name });
    expect(added.reviewReasons).toEqual(["missing_phone"]);
    const [item] = await itemsOf(added.lead.id);
    expect(item).toMatchObject({ reason: "missing_phone", organizationId: added.organizationId, resolvedAt: null });
    expect(item.details).toMatchObject({ problem: "blank", addedBy: "hand", addedById: sehar.id, addedByName: "Sehar" });
    expect(Date.parse(String(item.details!.addedAt))).not.toBeNaN();
    expect(item.details).not.toHaveProperty("batchId");
    // Unassigned, so the rep sees it on Review.
    const view = (await listReviewItems({ reason: "missing_phone" })).groups.flatMap((g) => g.items).find((i) => i.id === item.id);
    expect(view).toMatchObject({ organizationName: name, details: { addedBy: "hand" } });
  });

  it("puts a shared phone on Review after 'Add anyway', naming the others to admins only", async () => {
    const number = phone();
    const theirs = await makeOrg({ repId: eman.id, phone: number });
    session.user = sehar;
    expect((await createOrganization({ values: { name: tag(), phone: number } })).state).toBe("duplicates");
    const added = await addByHand({ name: tag(), phone: number }, { acknowledgeDuplicates: true });
    expect(added.reviewReasons).toEqual(["duplicate_phone"]);
    const [item] = await itemsOf(added.lead.id);
    expect(item.details).toMatchObject({ phone: number, organizations: [theirs.name], otherCount: 1, addedBy: "hand" });
    const repView = JSON.stringify(await listReviewItems({ reason: "duplicate_phone" }));
    expect(repView).toContain(item.id);
    expect(repView).not.toContain(theirs.name);
    // A plain shared phone doesn't pause outreach.
    expect(added.lead.outreachBlock).toBeNull();
    await expect(db().transaction((tx) => assertOutreachAllowed(tx, added.lead.id))).resolves.toBeUndefined();
  });

  it("flags the same EIN, or the same name and domain, as a possible duplicate and never merges it", async () => {
    const existing = await makeOrg({ repId: eman.id, ein: "771234561", phone: phone() });
    await db().update(organizations).set({ domain: "samekey.org", industry: "Food bank" }).where(eq(organizations.id, existing.org.id));
    const before = await db().select().from(organizations).where(eq(organizations.id, existing.org.id));

    session.user = sehar;
    const warned = await createOrganization({ values: { name: tag(), ein: "77-1234561", phone: phone() } });
    expect(warned).toMatchObject({ state: "duplicates", duplicates: [{ organizationId: null, name: null, reasons: ["ein"] }] });
    const byEin = await addByHand({ name: tag(), ein: "77-1234561", phone: phone(), industry: "Church" }, { acknowledgeDuplicates: true });
    const byNameDomain = await addByHand(
      { name: existing.name.toLowerCase(), domain: "https://www.samekey.org/", phone: phone() },
      { acknowledgeDuplicates: true },
    );
    for (const added of [byEin, byNameDomain]) {
      expect(added.reviewReasons).toEqual(["possible_duplicate"]);
      expect(added.organizationId).not.toBe(existing.org.id);
    }
    // Nothing merged: the existing organization is exactly as it was.
    expect(await db().select().from(organizations).where(eq(organizations.id, existing.org.id))).toEqual(before);
    const [item] = await itemsOf(byEin.lead.id);
    expect(item.details).toMatchObject({
      matches: [{ organizationId: existing.org.id, name: existing.name, reasons: ["ein"] }],
      matchCount: 1,
      addedBy: "hand",
    });

    // A rep is told there is another rep's organization, never which.
    const repJson = JSON.stringify(await listReviewItems({ reason: "possible_duplicate" }));
    expect(repJson).not.toContain(existing.name);
    expect(repJson).not.toContain(existing.org.id);
    const repItem = (await listReviewItems({ reason: "possible_duplicate" })).groups[0].items.find((i) => i.id === item.id)!;
    expect(repItem.matches).toEqual([{ visible: false, organizationId: null, leadId: null, name: null, reasons: ["ein"] }]);
    session.user = admin;
    const adminItem = (await listReviewItems({ reason: "possible_duplicate" })).groups[0].items.find((i) => i.id === item.id)!;
    expect(adminItem.matches).toEqual([
      { visible: true, organizationId: existing.org.id, leadId: existing.lead.id, name: existing.name, reasons: ["ein"] },
    ]);
  });
});

// --- 3. A phone that is a do-not-call lead's number -------------------------------------

describe("a phone that matches a do-not-call lead", () => {
  it("warns on the form, then puts the new lead on Review and pauses outreach to it", async () => {
    const number = phone();
    const dnc = await makeOrg({ repId: eman.id, status: "do_not_call", phone: number });
    session.user = sehar;
    const warned = await createOrganization({ values: { name: tag(), phone: number } });
    expect(warned).toEqual({ state: "duplicates", duplicates: [{ organizationId: null, name: null, reasons: ["phone"], doNotCall: true }] });

    const { result: added, events } = await capture(() =>
      addByHand({ name: tag(), phone: number }, { acknowledgeDuplicates: true }),
    );
    expect(added.reviewReasons).toEqual(["dnc_phone"]);
    expect(added.lead.outreachBlock).toBe("dnc_phone_review");
    expect(eventForViewer(events[0], eman)).toMatchObject({ lead: { outreachBlock: "dnc_phone_review" } });
    const [item] = await itemsOf(added.lead.id);
    expect(item).toMatchObject({ reason: "dnc_phone", resolvedAt: null });
    expect(item.details).toMatchObject({ phone: number, doNotCallCount: 1, addedBy: "hand", addedByName: "Sehar" });

    // Every read of the lead says so.
    expect((await getLead(added.lead.id)).outreachBlock).toBe("dnc_phone_review");
    expect((await listLeads({ ...EMPTY_QUERY, q: added.name })).rows[0].outreachBlock).toBe("dnc_phone_review");
    const record = await getOrganizationRecord(added.organizationId);
    expect(record.state === "ready" && record.lead?.outreachBlock).toBe("dnc_phone_review");

    // The server refuses outreach: the guard, and the list version of it.
    const refusal = db().transaction((tx) => assertOutreachAllowed(tx, added.lead.id));
    await expect(refusal).rejects.toBeInstanceOf(OutreachPausedError);
    await expect(db().transaction((tx) => assertOutreachAllowed(tx, added.lead.id))).rejects.toBeInstanceOf(DoNotCallError);
    await expect(assertOutreachAllowed(db(), dnc.lead.id)).rejects.toThrow("do-not-call");
    const blocks = await outreachBlocks(db(), [added.lead.id, dnc.lead.id, "nope"]);
    expect(Object.fromEntries(blocks)).toEqual({
      [added.lead.id]: "dnc_phone_review",
      [dnc.lead.id]: "do_not_call",
      nope: "not_found",
    });
  });

  it("names the do-not-call lead to admins and never another rep's to a rep; only an admin or the lead's rep resolves it", async () => {
    const number = phone();
    const dnc = await makeOrg({ repId: eman.id, status: "do_not_call", phone: number });
    session.user = sehar;
    const added = await addByHand({ name: tag(), phone: number }, { acknowledgeDuplicates: true });
    const [item] = await itemsOf(added.lead.id);

    const repList = await listReviewItems({ reason: "dnc_phone" });
    const repItem = repList.groups[0].items.find((i) => i.id === item.id)!;
    expect(repItem.matches).toEqual([{ visible: false, organizationId: null, leadId: null, name: null, reasons: [] }]);
    expect(repItem.canMarkDoNotCall).toBe(true);
    expect(JSON.stringify(repList)).not.toContain(dnc.name);
    expect(JSON.stringify(repList)).not.toContain(dnc.lead.id);
    // The lead is unassigned: Review's 1.4 rule, an admin or its own rep resolves it.
    expect(repItem.canResolve).toBe(false);
    await expect(resolveReviewItem(item.id)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = eman;
    expect((await listReviewItems({ reason: "dnc_phone" })).groups.flatMap((g) => g.items).find((i) => i.id === item.id)?.matches).toEqual([
      { visible: true, organizationId: dnc.org.id, leadId: dnc.lead.id, name: dnc.name, reasons: [] },
    ]);

    session.user = admin;
    const adminItem = (await listReviewItems({ reason: "dnc_phone" })).groups[0].items.find((i) => i.id === item.id)!;
    expect(adminItem.matches?.[0]).toMatchObject({ visible: true, name: dnc.name });
    expect(adminItem.details).toMatchObject({ organizations: [dnc.name] });
    // On the organization's own record too.
    const record = await getOrganizationRecord(added.organizationId);
    expect(record.state === "ready" && record.reviewItems.map((i) => i.reason)).toEqual(["dnc_phone"]);
  });

  it("is lifted by resolving the item, which notes who lifted it and tells open screens", async () => {
    const number = phone();
    await makeOrg({ status: "do_not_call", phone: number });
    const added = await addByHand({ name: tag(), phone: number }, { acknowledgeDuplicates: true, assignedRepId: sehar.id });
    const [item] = await itemsOf(added.lead.id);

    session.user = sehar;
    const { events } = await capture(() => resolveReviewItem(item.id));
    expect(events).toHaveLength(1);
    const event = eventForViewer(events[0], sehar) as LeadChangeEvent;
    expect(event).toMatchObject({ type: "lead.changed", lead: { id: added.lead.id, outreachBlock: null }, change: { kind: "note" } });
    const [entry] = await historyOf(added.lead.id);
    expect(entry).toMatchObject({ kind: "note", changedById: sehar.id });
    expect(entry.note).toContain("Outreach is no longer paused");
    expect((await leadOf(added.organizationId)).version).toBe(added.lead.version + 1);
    await expect(db().transaction((tx) => assertOutreachAllowed(tx, added.lead.id))).resolves.toBeUndefined();
    expect((await getLead(added.lead.id)).outreachBlock).toBeNull();
    // Once only.
    await expect(resolveReviewItem(item.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("is settled by marking the lead do not call too, which resolves the item", async () => {
    const number = phone();
    await makeOrg({ status: "do_not_call", phone: number });
    session.user = sehar;
    const added = await addByHand({ name: tag(), phone: number }, { acknowledgeDuplicates: true });
    const lead = await markLeadDoNotCall(added.lead.id, "Same family, same number");
    expect(lead.outreachBlock).toBe("do_not_call");
    const [item] = await itemsOf(added.lead.id);
    expect(item).toMatchObject({ resolvedById: sehar.id });
    expect(item.resolvedAt).not.toBeNull();
    await expect(assertOutreachAllowed(db(), added.lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    await expect(assertOutreachAllowed(db(), added.lead.id)).rejects.not.toBeInstanceOf(OutreachPausedError);
  });

  it("ignores a do-not-call lead in Trash, and a lead that is do not call itself gets no such item", async () => {
    const number = phone();
    const gone = await makeOrg({ status: "do_not_call", phone: number });
    await trashOrganization(gone.org.id);
    const added = await addByHand({ name: tag(), phone: number });
    expect(added.reviewReasons).toEqual([]);
    expect(added.lead.outreachBlock).toBeNull();

    // Two do-not-call leads sharing a number: the import gives the second a plain shared phone.
    const other = phone();
    await makeOrg({ status: "do_not_call", phone: other });
    const name = tag("Outreachdncrow");
    await importOrganizations({ fileName: "both.csv", text: csv([{ Organization: name, Phone: other, Status: "DNC" }]) });
    const [row] = await db().select().from(organizations).where(eq(organizations.name, name));
    expect((await itemsOf((await leadOf(row.id)).id)).map((i) => i.reason)).toEqual(["duplicate_phone"]);
  });

  it("puts a lead on Review when its phone is changed on the record to a do-not-call lead's number, once", async () => {
    const number = phone();
    const dnc = await makeOrg({ status: "do_not_call", phone: number });
    const { org, lead } = await makeOrg({ repId: sehar.id, phone: phone() });
    session.user = sehar;
    const { events } = await capture(() => updateOrganizationDetails(org.id, { phone: number }));
    expect(eventForViewer(events[0], sehar)).toMatchObject({ lead: { outreachBlock: "dnc_phone_review" } });
    const items = await itemsOf(lead.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: "dnc_phone", organizationId: org.id });
    expect(items[0].details).toMatchObject({ phone: number, organizations: [dnc.name], editedByName: "Sehar" });
    // Another edit doesn't add a second item; editing to another number doesn't lift it.
    await updateOrganizationDetails(org.id, { personName: "Someone Else" });
    await updateOrganizationDetails(org.id, { phone: phone() });
    await updateOrganizationDetails(org.id, { phone: number });
    expect(await itemsOf(lead.id)).toHaveLength(1);
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(OutreachPausedError);
  });

  it("is what a CSV import gives a row with a do-not-call lead's number, in the CRM or earlier in the file", async () => {
    const number = phone();
    const dnc = await makeOrg({ status: "do_not_call", phone: number });
    const inCrm = tag("Outreachcrmrow");
    const fileDnc = tag("Outreachfiledncrow");
    const fileOther = tag("Outreachfileotherrow");
    const shared = phone();
    const text = csv([
      { Organization: inCrm, Phone: number },
      { Organization: fileDnc, Phone: shared, Status: "Do not call - requested" },
      { Organization: fileOther, Phone: shared },
    ]);
    const preview = await previewOrganizationImport({ fileName: "phones.csv", text });
    expect(preview.reasons).toEqual(
      expect.arrayContaining([{ reason: "dnc_phone", label: "Phone matches a do-not-call lead", count: 2 }]),
    );
    expect(preview.rows[0].reviews[0]).toContain("do-not-call");
    await importOrganizations({ fileName: "phones.csv", text });

    const reasonsOf = async (name: string) => {
      const [row] = await db().select().from(organizations).where(eq(organizations.name, name));
      return itemsOf((await leadOf(row.id)).id);
    };
    const [crmItem] = await reasonsOf(inCrm);
    expect(crmItem).toMatchObject({ reason: "dnc_phone" });
    expect(crmItem.details).toMatchObject({ phone: number, organizations: [dnc.name], doNotCallCount: 1, fileName: "phones.csv", line: 2 });
    expect((await reasonsOf(fileOther)).map((i) => i.reason)).toEqual(["dnc_phone"]);
    // The do-not-call row itself shares a number, nothing more (it can't be contacted anyway).
    expect((await reasonsOf(fileDnc)).map((i) => i.reason)).toEqual(["duplicate_phone"]);
    await expect(assertOutreachAllowed(db(), crmItem.leadId!)).rejects.toBeInstanceOf(OutreachPausedError);
  });

  it("is on the seeded data: the organization sharing a number with a do-not-call lead is paused", async () => {
    const [item] = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.id, seedId("review:dnc_phone:shared"))));
    expect(item).toMatchObject({ reason: "dnc_phone", resolvedAt: null });
    expect((await getLead(item.leadId!)).outreachBlock).toBe("dnc_phone_review");
  });
});
