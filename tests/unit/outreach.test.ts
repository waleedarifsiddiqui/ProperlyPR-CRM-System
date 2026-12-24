import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { importBatches, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase, seedId } from "@/db/seed-data";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import type { LeadStatus } from "@/lib/status-values";
import { clearDoNotCall, statusAfterClearingDoNotCall } from "@/server/do-not-call";
import { DoNotCallError, ForbiddenError, NotFoundError, OutreachPausedError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import { importOrganizations, previewOrganizationImport } from "@/server/imports";
import {
  applyLeadChangeInTx,
  bulkChangeLeadStatus,
  changeLeadStatus,
  getLead,
  JUSTCALL_ACTOR,
  listLeads,
  markLeadDoNotCall,
  publishAppliedChange,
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

/**
 * The events a change published: `events`, everything but unit 3.2a's
 * `notification.changed`, which comes back apart as `notified` (whose bell
 * was told of a new notification), so tests can check both.
 */
async function capture<T>(work: () => Promise<T>): Promise<{ result: T; events: WorkspaceEvent[]; notified: string[] }> {
  const events: WorkspaceEvent[] = [];
  const notified: string[] = [];
  const unsubscribe = subscribeToEvents((e) => (e.type === "notification.changed" ? notified.push(...e.userIds) : events.push(e)));
  try {
    return { result: await work(), events, notified };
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

// --- Unit 2.4b: a do-not-call mark pauses the leads already sharing the phone ---------------

async function openDncItems(leadId: string) {
  return (await itemsOf(leadId)).filter((i) => i.reason === "dnc_phone" && !i.resolvedAt);
}

describe("marking a lead do not call pauses the other leads with its phone (unit 2.4b)", () => {
  it("gives every other lead outside Trash with the number one dnc_phone item, a timeline note, a version bump and a live event", async () => {
    const number = phone();
    const marked = await makeOrg({ repId: sehar.id, phone: number });
    const emans = await makeOrg({ repId: eman.id, phone: number });
    const unassigned = await makeOrg({ phone: number });
    const alreadyDnc = await makeOrg({ status: "do_not_call", phone: number });
    const trashed = await makeOrg({ phone: number });
    await trashOrganization(trashed.org.id);
    const other = await makeOrg({ phone: phone() });
    // Already paused (its phone was set to a do-not-call lead's number earlier): no second item.
    const prior = await makeOrg({ phone: number });
    const [priorItem] = await db()
      .insert(reviewItems)
      .values({ leadId: prior.lead.id, organizationId: prior.org.id, reason: "dnc_phone", details: { phone: number } })
      .returning();
    const versionsBefore = new Map<string, number>();
    for (const o of [alreadyDnc, trashed, other]) versionsBefore.set(o.org.id, (await leadOf(o.org.id)).version);

    session.user = sehar;
    const { result, events, notified } = await capture(() => markLeadDoNotCall(marked.lead.id, "Asked us never to call this number"));
    expect(result).toMatchObject({ doNotCall: true, outreachBlock: "do_not_call" });
    // Unit 3.2a: the paused lead's rep is told of its Review item; the unassigned one tells nobody.
    expect(notified).toEqual([eman.id]);
    session.user = admin;

    for (const paused of [emans, unassigned]) {
      const items = await openDncItems(paused.lead.id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ organizationId: paused.org.id, resolvedAt: null });
      // 2.3c's shape, plus which lead was marked, by whom and when.
      expect(items[0].details).toEqual({
        phone: number,
        organizations: [marked.name],
        otherCount: 1,
        doNotCallCount: 1,
        source: "dnc_propagation",
        markedLeadId: marked.lead.id,
        markedOrganizationId: marked.org.id,
        markedById: sehar.id,
        markedByName: "Sehar",
        markedVia: "manual",
        markedAt: expect.any(String),
      });
      const row = await leadOf(paused.org.id);
      expect(row).toMatchObject({ version: paused.lead.version + 1, doNotCall: false, status: "new" });
      const [entry] = await historyOf(paused.lead.id);
      expect(entry).toMatchObject({ kind: "note", source: "manual", changedById: sehar.id, fromStatus: "new", toStatus: "new" });
      // The note names no other lead (another rep's may read it).
      expect(entry.note).toContain("Outreach paused");
      expect(entry.note).not.toContain(marked.name);
      await expect(db().transaction((tx) => assertOutreachAllowed(tx, paused.lead.id))).rejects.toBeInstanceOf(OutreachPausedError);
      expect((await getLead(paused.lead.id)).outreachBlock).toBe("dnc_phone_review");
    }
    expect(await openDncItems(prior.lead.id)).toEqual([expect.objectContaining({ id: priorItem.id })]);
    expect((await leadOf(prior.org.id)).version).toBe(prior.lead.version);
    for (const untouched of [alreadyDnc, trashed, other]) {
      expect(await itemsOf(untouched.lead.id)).toHaveLength(0);
      expect((await leadOf(untouched.org.id)).version).toBe(versionsBefore.get(untouched.org.id));
    }
    expect(Object.fromEntries(await outreachBlocks(db(), [emans.lead.id, unassigned.lead.id, other.lead.id]))).toEqual({
      [emans.lead.id]: "dnc_phone_review",
      [unassigned.lead.id]: "dnc_phone_review",
    });

    // One event for the mark, one for each paused lead; each goes only to people who may see that lead.
    expect(events.map((e) => (e as LeadChangeEvent).lead.id).sort()).toEqual([marked.lead.id, emans.lead.id, unassigned.lead.id].sort());
    const forEman = events.map((e) => eventForViewer(e, eman)).filter(Boolean) as LeadChangeEvent[];
    expect(forEman.find((e) => e.lead.id === emans.lead.id)).toMatchObject({
      type: "lead.changed",
      lead: { outreachBlock: "dnc_phone_review" },
      change: { kind: "note", actorName: "Sehar" },
    });
    expect(forEman.some((e) => e.lead.id === marked.lead.id)).toBe(false);
    expect(eventForViewer(events.find((e) => (e as LeadChangeEvent).lead.id === emans.lead.id)!, sehar)).toBeNull();

    // Nothing more when the lead is already do not call.
    session.user = sehar;
    await markLeadDoNotCall(marked.lead.id);
    await changeLeadStatus(marked.lead.id, "not_interested");
    expect(await openDncItems(emans.lead.id)).toHaveLength(1);
  });

  it("names the marked lead and who marked it only to people who may see it", async () => {
    const number = phone();
    const marked = await makeOrg({ repId: sehar.id, phone: number });
    const emans = await makeOrg({ repId: eman.id, phone: number });
    const unassigned = await makeOrg({ phone: number });
    session.user = sehar;
    await markLeadDoNotCall(marked.lead.id);
    const [emansItem] = await openDncItems(emans.lead.id);
    const [unassignedItem] = await openDncItems(unassigned.lead.id);

    session.user = admin;
    const adminView = (await listReviewItems({ reason: "dnc_phone" })).groups[0].items.find((i) => i.id === emansItem.id)!;
    expect(adminView.dncMark).toMatchObject({
      visible: true,
      name: marked.name,
      leadId: marked.lead.id,
      byName: "Sehar",
      via: "manual",
      day: "today",
    });
    expect(adminView.details).toMatchObject({ markedLeadId: marked.lead.id, markedByName: "Sehar" });
    const record = await getOrganizationRecord(emans.org.id);
    expect(record.state === "ready" && record.reviewItems[0].dncMark).toMatchObject({ visible: true, name: marked.name });

    // Eman's lead was paused by Sehar's: no name, no id, no one who marked it.
    session.user = eman;
    const emanList = await listReviewItems({ reason: "dnc_phone" });
    const emanView = emanList.groups[0].items.find((i) => i.id === emansItem.id)!;
    expect(emanView.dncMark).toEqual({
      visible: false,
      name: null,
      leadId: null,
      byName: null,
      via: "manual",
      cause: "mark",
      at: expect.any(String),
      day: "today",
    });
    expect(emanView.matches).toEqual([{ visible: false, organizationId: null, leadId: null, name: null, reasons: [] }]);
    const emanJson = JSON.stringify(emanList);
    expect(emanJson).not.toContain(marked.name);
    expect(emanJson).not.toContain(marked.lead.id);
    expect(emanJson).not.toContain(marked.org.id);
    // Nor who marked it (other items' own details may name their authors).
    expect(JSON.stringify(emanView)).not.toContain(sehar.id);
    expect(JSON.stringify(emanView)).not.toContain("Sehar");
    expect(emanView.canResolve).toBe(true);

    // Sehar may see her own lead, so the unassigned lead's item names it.
    session.user = sehar;
    const seharView = (await listReviewItems({ reason: "dnc_phone" })).groups[0].items.find((i) => i.id === unassignedItem.id)!;
    expect(seharView.dncMark).toMatchObject({ visible: true, name: marked.name, byName: "Sehar" });
    expect(seharView.canMarkDoNotCall).toBe(true);
    // Sehar can't see Eman's lead, so she doesn't see its item.
    expect(JSON.stringify(await listReviewItems({ reason: "dnc_phone" }))).not.toContain(emansItem.id);
  });

  it("clearing the marked lead's flag doesn't lift the pause; resolving each item does", async () => {
    const number = phone();
    const marked = await makeOrg({ phone: number });
    const paused = await makeOrg({ repId: sehar.id, phone: number });
    await markLeadDoNotCall(marked.lead.id);
    await clearDoNotCall(marked.lead.id, "Marked on the wrong record");
    expect((await leadOf(marked.org.id)).doNotCall).toBe(false);
    const [item] = await openDncItems(paused.lead.id);
    expect(item).toBeDefined();
    await expect(assertOutreachAllowed(db(), paused.lead.id)).rejects.toBeInstanceOf(OutreachPausedError);
    // Review says no do-not-call lead has the number now; the mark is still named.
    const view = (await listReviewItems({ reason: "dnc_phone" })).groups[0].items.find((i) => i.id === item.id)!;
    expect(view.matches).toEqual([]);
    expect(view.dncMark).toMatchObject({ visible: true, name: marked.name });

    session.user = sehar;
    await resolveReviewItem(item.id);
    await expect(assertOutreachAllowed(db(), paused.lead.id)).resolves.toBeUndefined();
    const [entry] = await historyOf(paused.lead.id);
    expect(entry.note).toContain("Outreach is no longer paused");
  });

  it("happens on every path that sets the flag: status change, bulk change, CSV import (existing and new rows) and Review's one click", async () => {
    // The status select.
    const viaStatus = phone();
    const a = await makeOrg({ phone: viaStatus });
    const aShare = await makeOrg({ phone: viaStatus });
    await changeLeadStatus(a.lead.id, "do_not_call");
    expect(await openDncItems(aShare.lead.id)).toHaveLength(1);

    // The bulk bar: two marked leads sharing one number with a third.
    const viaBulk = phone();
    const b1 = await makeOrg({ phone: viaBulk });
    const b2 = await makeOrg({ phone: viaBulk });
    const bShare = await makeOrg({ phone: viaBulk });
    const bulk = await bulkChangeLeadStatus([b1.lead.id, b2.lead.id], "do_not_call");
    expect(bulk.refused).toEqual([]);
    expect(await openDncItems(bShare.lead.id)).toHaveLength(1);
    // b2 was paused by b1's mark, then marked itself: its own item is resolved.
    expect(await openDncItems(b2.lead.id)).toHaveLength(0);

    // A CSV row that says do not call, for an organization already in the CRM (the importer's own, and another rep's).
    const viaImport = phone();
    const own = await makeOrg({ ein: "771234570", phone: viaImport });
    const ownShare = await makeOrg({ repId: eman.id, phone: viaImport });
    const othersNumber = phone();
    const emans = await makeOrg({ repId: eman.id, ein: "771234571", phone: othersNumber });
    const emansShare = await makeOrg({ repId: eman.id, phone: othersNumber });
    session.user = sehar;
    await importOrganizations({
      fileName: "dnc.csv",
      text: csv([
        { Organization: own.name, EIN: "77-1234570", Status: "DNC" },
        { Organization: emans.name, EIN: "77-1234571", Status: "DNC" },
      ]),
    });
    expect((await leadOf(own.org.id)).doNotCall).toBe(true);
    expect((await leadOf(emans.org.id)).doNotCall).toBe(true);
    for (const share of [ownShare, emansShare]) {
      const [item] = await openDncItems(share.lead.id);
      expect(item.details).toMatchObject({ source: "dnc_propagation", markedVia: "import", markedByName: "Sehar" });
      const [entry] = await historyOf(share.lead.id);
      expect(entry).toMatchObject({ source: "import", changedById: sehar.id });
    }

    // A new row that says do not call pauses the CRM's lead with its number.
    const viaNewRow = phone();
    const crmLead = await makeOrg({ phone: viaNewRow });
    const newName = tag("Outreachnewdncrow");
    session.user = admin;
    await importOrganizations({ fileName: "new.csv", text: csv([{ Organization: newName, Phone: viaNewRow, Status: "Do not call" }]) });
    const [crmItem] = await openDncItems(crmLead.lead.id);
    expect(crmItem.details).toMatchObject({ organizations: [newName], markedVia: "import", markedByName: "Waleed" });
    await expect(assertOutreachAllowed(db(), crmLead.lead.id)).rejects.toBeInstanceOf(OutreachPausedError);

    // "Mark do not call" on a paused lead's Review item: its item is settled, and a third lead with the number is paused.
    const viaReview = phone();
    const first = await makeOrg({ phone: viaReview });
    const second = await makeOrg({ phone: viaReview });
    const third = await makeOrg({ phone: viaReview });
    await markLeadDoNotCall(first.lead.id);
    expect(await openDncItems(second.lead.id)).toHaveLength(1);
    expect(await openDncItems(third.lead.id)).toHaveLength(1);
    await markLeadDoNotCall(second.lead.id, "Its phone is also the number of a do-not-call lead (marked from Review).");
    expect(await openDncItems(second.lead.id)).toHaveLength(0);
    // Already paused by the first mark: still one item.
    expect(await openDncItems(third.lead.id)).toHaveLength(1);
  });

  it("gives a lead one item when the same import sets its phone and marks the other lead", async () => {
    const number = phone();
    const marked = await makeOrg({ ein: "771234580", phone: number });
    const gettingPhone = await makeOrg({ ein: "771234581", phone: null });
    // The row that gives the phone comes first, so the mark finds it already set.
    const result = await importOrganizations({
      fileName: "both-ways.csv",
      text: csv([
        { Organization: gettingPhone.name, EIN: "77-1234581", Phone: number },
        { Organization: marked.name, EIN: "77-1234580", Status: "DNC" },
      ]),
    });
    expect((await leadOf(gettingPhone.org.id)).phone).toBe(number);
    expect(await openDncItems(gettingPhone.lead.id)).toHaveLength(1);
    // The import's own item was dropped, so its result and batch don't count it.
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, result.batchId));
    expect(batch.reviewCount).toBe(result.counts.reviewItems);
    const written = (await db().select().from(reviewItems).where(eq(reviewItems.reason, "dnc_phone"))).filter(
      (i) => (i.details as { batchId?: string }).batchId === result.batchId,
    );
    expect(written).toHaveLength(0);
    expect(result.reasons.find((r) => r.reason === "dnc_phone")).toBeUndefined();
    await expect(assertOutreachAllowed(db(), gettingPhone.lead.id)).rejects.toBeInstanceOf(OutreachPausedError);
  });

  it("pauses a few dozen leads sharing the number in one quick change", async () => {
    const number = phone();
    const marked = await makeOrg({ phone: number });
    const shares = [];
    for (let i = 0; i < 40; i++) shares.push(await makeOrg({ phone: number, repId: i % 2 ? sehar.id : null }));
    const started = performance.now();
    const { events, notified } = await capture(() => markLeadDoNotCall(marked.lead.id));
    const took = performance.now() - started;
    // Unit 3.2a: Sehar's 20 paused leads tell her once, in one event.
    expect(notified).toEqual([sehar.id]);
    expect(took).toBeLessThan(5_000);
    const items = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.reason, "dnc_phone"), inArray(reviewItems.leadId, shares.map((s) => s.lead.id))));
    expect(items).toHaveLength(40);
    expect(new Set(items.map((i) => i.leadId)).size).toBe(40);
    expect(events).toHaveLength(41);
    const blocks = await outreachBlocks(db(), shares.map((s) => s.lead.id));
    expect([...blocks.values()].every((b) => b === "dnc_phone_review")).toBe(true);
  });
});

// --- Unit 2.4d: a do-not-call lead given a phone pauses the leads already sharing it ---------

/** Inserts an open `dnc_phone` item on the lead, as an earlier pause would have left it. */
async function openItemOn(o: { org: { id: string }; lead: { id: string } }, number: string) {
  const [item] = await db()
    .insert(reviewItems)
    .values({ leadId: o.lead.id, organizationId: o.org.id, reason: "dnc_phone", details: { phone: number } })
    .returning();
  return item;
}

describe("giving a lead that is already do not call a new phone pauses the other leads with it (unit 2.4d)", () => {
  it("on the record's Edit: one item, a version bump, a timeline note and a live event for each other lead outside Trash with the number", async () => {
    const number = phone();
    const dnc = await makeOrg({ repId: sehar.id, status: "do_not_call", phone: phone() });
    // Its own open dnc_phone item (from an earlier pause) is left as it is.
    const ownItem = await openItemOn(dnc, "8625550000");
    const emans = await makeOrg({ repId: eman.id, phone: number });
    const unassigned = await makeOrg({ phone: number });
    const alreadyDnc = await makeOrg({ status: "do_not_call", phone: number });
    const trashed = await makeOrg({ phone: number });
    await trashOrganization(trashed.org.id);
    const other = await makeOrg({ phone: phone() });
    const prior = await makeOrg({ phone: number });
    const priorItem = await openItemOn(prior, number);
    const versionsBefore = new Map<string, number>();
    for (const o of [alreadyDnc, trashed, other, prior]) versionsBefore.set(o.org.id, (await leadOf(o.org.id)).version);

    session.user = sehar;
    const { result, events, notified } = await capture(() => updateOrganizationDetails(dnc.org.id, { phone: number }));
    expect(result.changed).toEqual(["phone"]);
    // Unit 3.2a: Eman's paused lead's Review item tells her.
    expect(notified).toEqual([eman.id]);
    expect(result.lead).toMatchObject({ phone: number, doNotCall: true, outreachBlock: "do_not_call" });
    session.user = admin;
    const [edit] = await historyOf(dnc.lead.id);
    expect(edit).toMatchObject({ kind: "edit", note: "Edited phone.", changedById: sehar.id });

    for (const paused of [emans, unassigned]) {
      const items = await openDncItems(paused.lead.id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ organizationId: paused.org.id, resolvedAt: null });
      // 2.4b's details; `markedAt` is when the phone was changed, `markedVia` the path that changed it.
      expect(items[0].details).toEqual({
        phone: number,
        organizations: [dnc.name],
        otherCount: 1,
        doNotCallCount: 1,
        source: "dnc_propagation",
        cause: "phone_change",
        markedLeadId: dnc.lead.id,
        markedOrganizationId: dnc.org.id,
        markedById: sehar.id,
        markedByName: "Sehar",
        markedVia: "manual",
        markedAt: edit.createdAt.toISOString(),
      });
      const row = await leadOf(paused.org.id);
      expect(row).toMatchObject({ version: paused.lead.version + 1, doNotCall: false, status: "new", phone: number });
      const [entry] = await historyOf(paused.lead.id);
      expect(entry).toMatchObject({ kind: "note", source: "manual", changedById: sehar.id, fromStatus: "new", toStatus: "new" });
      expect(entry.note).toBe(
        "Outreach paused: this phone was just added to another lead that is marked do not call. Nothing in the CRM will call, text, email or export this lead to JustCall until the Review item is resolved.",
      );
      expect(entry.note).not.toContain(dnc.name);
      await expect(db().transaction((tx) => assertOutreachAllowed(tx, paused.lead.id))).rejects.toBeInstanceOf(OutreachPausedError);
      expect((await getLead(paused.lead.id)).outreachBlock).toBe("dnc_phone_review");
    }
    // Already paused: no second item, no version bump. Do not call, in Trash or another number: untouched.
    expect(await openDncItems(prior.lead.id)).toEqual([expect.objectContaining({ id: priorItem.id })]);
    for (const untouched of [alreadyDnc, trashed, other]) expect(await itemsOf(untouched.lead.id)).toHaveLength(0);
    for (const o of [alreadyDnc, trashed, other, prior]) expect((await leadOf(o.org.id)).version).toBe(versionsBefore.get(o.org.id));
    // The do-not-call lead stays so, and its own item is untouched.
    expect(await leadOf(dnc.org.id)).toMatchObject({ doNotCall: true, status: "do_not_call" });
    expect(await openDncItems(dnc.lead.id)).toEqual([expect.objectContaining({ id: ownItem.id, resolvedAt: null })]);
    expect(Object.fromEntries(await outreachBlocks(db(), [emans.lead.id, unassigned.lead.id, other.lead.id]))).toEqual({
      [emans.lead.id]: "dnc_phone_review",
      [unassigned.lead.id]: "dnc_phone_review",
    });

    // One event for the edit, one for each paused lead; each goes only to people who may see that lead.
    expect(events.map((e) => (e as LeadChangeEvent).lead.id).sort()).toEqual([dnc.lead.id, emans.lead.id, unassigned.lead.id].sort());
    const forEman = events.map((e) => eventForViewer(e, eman)).filter(Boolean) as LeadChangeEvent[];
    expect(forEman.find((e) => e.lead.id === emans.lead.id)).toMatchObject({
      type: "lead.changed",
      lead: { outreachBlock: "dnc_phone_review" },
      change: { kind: "note", actorName: "Sehar" },
    });
    expect(forEman.some((e) => e.lead.id === dnc.lead.id)).toBe(false);

    // The same number again, or another field, adds nothing.
    session.user = sehar;
    const { events: quiet } = await capture(async () => {
      await updateOrganizationDetails(dnc.org.id, { phone: number });
      await updateOrganizationDetails(dnc.org.id, { personName: "Someone Else" });
    });
    expect(quiet.map((e) => (e as LeadChangeEvent).lead.id)).toEqual([dnc.lead.id]);
    expect(await openDncItems(emans.lead.id)).toHaveLength(1);
    // Another number later pauses the leads with that one; back again, the paused ones stay at one item.
    await updateOrganizationDetails(dnc.org.id, { phone: other.lead.phone! });
    expect(await openDncItems(other.lead.id)).toHaveLength(1);
    await updateOrganizationDetails(dnc.org.id, { phone: number });
    expect(await openDncItems(emans.lead.id)).toHaveLength(1);
    expect(await openDncItems(unassigned.lead.id)).toHaveLength(1);
  });

  it("says on Review which do-not-call lead was given the number and by whom, only to people who may see it", async () => {
    const number = phone();
    const dnc = await makeOrg({ repId: sehar.id, status: "do_not_call", phone: null });
    const emans = await makeOrg({ repId: eman.id, phone: number });
    session.user = sehar;
    await updateOrganizationDetails(dnc.org.id, { phone: number });
    const [item] = await openDncItems(emans.lead.id);

    session.user = admin;
    const adminView = (await listReviewItems({ reason: "dnc_phone" })).groups[0].items.find((i) => i.id === item.id)!;
    expect(adminView.dncMark).toMatchObject({
      visible: true,
      name: dnc.name,
      leadId: dnc.lead.id,
      byName: "Sehar",
      via: "manual",
      cause: "phone_change",
      day: "today",
    });
    const record = await getOrganizationRecord(emans.org.id);
    expect(record.state === "ready" && record.reviewItems[0].dncMark).toMatchObject({ visible: true, name: dnc.name, cause: "phone_change" });

    session.user = eman;
    const emanList = await listReviewItems({ reason: "dnc_phone" });
    const emanView = emanList.groups[0].items.find((i) => i.id === item.id)!;
    expect(emanView.dncMark).toEqual({
      visible: false,
      name: null,
      leadId: null,
      byName: null,
      via: "manual",
      cause: "phone_change",
      at: expect.any(String),
      day: "today",
    });
    const emanJson = JSON.stringify(emanList);
    expect(emanJson).not.toContain(dnc.name);
    expect(emanJson).not.toContain(dnc.lead.id);
    expect(emanJson).not.toContain(dnc.org.id);
    expect(JSON.stringify(emanView)).not.toContain(sehar.id);
    expect(JSON.stringify(emanView)).not.toContain("Sehar");
    expect(emanView.canResolve).toBe(true);

    // Resolving it lifts the pause.
    await resolveReviewItem(item.id);
    await expect(assertOutreachAllowed(db(), emans.lead.id)).resolves.toBeUndefined();
  });

  it("happens in any lead change that gives a do-not-call lead a new phone, which returns the paused leads for publishing", async () => {
    const number = phone();
    const dnc = await makeOrg({ status: "do_not_call", phone: null });
    const sharer = await makeOrg({ repId: eman.id, phone: number });
    const setPhone = (to: string) => (current: typeof leads.$inferSelect) => ({
      set: { phone: to },
      history: { kind: "edit" as const, fromStatus: current.status, toStatus: current.status, source: "manual" as const, note: "Edited phone." },
    });
    const outcome = await db().transaction((tx) => applyLeadChangeInTx(tx, admin, dnc.lead.id, setPhone(number)));
    expect(outcome.paused?.map((p) => p.leadId)).toEqual([sharer.lead.id]);
    const { events, notified } = await capture(() => publishAppliedChange(db(), admin, dnc.lead.id, outcome));
    expect(events.map((e) => (e as LeadChangeEvent).lead.id).sort()).toEqual([dnc.lead.id, sharer.lead.id].sort());
    // Unit 3.2a: the paused lead's rep was told in the transaction; publishing tells her bell.
    expect(outcome.paused?.[0].notified).toEqual([eman.id]);
    expect(notified).toEqual([eman.id]);
    expect(eventForViewer(events.find((e) => (e as LeadChangeEvent).lead.id === sharer.lead.id)!, eman)).toMatchObject({
      lead: { id: sharer.lead.id, outreachBlock: "dnc_phone_review" },
    });
    const [item] = await openDncItems(sharer.lead.id);
    expect(item.details).toMatchObject({ cause: "phone_change", markedVia: "manual", markedById: admin.id, markedByName: "Waleed" });

    // The phone it already has, or a change without one, pauses nothing.
    const same = await db().transaction((tx) => applyLeadChangeInTx(tx, admin, dnc.lead.id, setPhone(number)));
    expect(same.paused).toBeUndefined();
    const note = await db().transaction((tx) =>
      applyLeadChangeInTx(tx, admin, dnc.lead.id, (current) => ({
        set: {},
        history: { kind: "note", fromStatus: current.status, toStatus: current.status, source: "manual", note: "Checked." },
      })),
    );
    expect(note.paused).toBeUndefined();
    expect(await openDncItems(sharer.lead.id)).toHaveLength(1);
  });

  it("does nothing new when a lead that isn't do not call changes its phone", async () => {
    const number = phone();
    const a = await makeOrg({ phone: number });
    const b = await makeOrg({ phone: phone() });
    const { events } = await capture(() => updateOrganizationDetails(b.org.id, { phone: number }));
    expect(events.map((e) => (e as LeadChangeEvent).lead.id)).toEqual([b.lead.id]);
    expect(await itemsOf(a.lead.id)).toHaveLength(0);
    expect(await itemsOf(b.lead.id)).toHaveLength(0);
    // Taking a do-not-call lead's number is still 2.3c's one item on the lead that took it; nobody else is paused.
    const dncNumber = phone();
    await makeOrg({ status: "do_not_call", phone: dncNumber });
    const c = await makeOrg({ phone: dncNumber });
    await updateOrganizationDetails(b.org.id, { phone: dncNumber });
    expect((await openDncItems(b.lead.id)).map((i) => i.details)).toEqual([expect.objectContaining({ editedByName: "Waleed" })]);
    expect(await itemsOf(c.lead.id)).toHaveLength(0);
  });

  it("happens when a CSV import fills a do-not-call lead's empty phone, with one item for a lead the same file gives the number", async () => {
    const number = phone();
    const dnc = await makeOrg({ repId: sehar.id, status: "do_not_call", phone: null, ein: "771234690" });
    const emans = await makeOrg({ repId: eman.id, phone: number });
    const trashed = await makeOrg({ phone: number });
    await trashOrganization(trashed.org.id);
    const prior = await makeOrg({ phone: number });
    const priorItem = await openItemOn(prior, number);
    // An organization in the same file also gets the number, in the row before.
    const alsoGetting = await makeOrg({ repId: sehar.id, phone: null, ein: "771234691" });

    session.user = sehar;
    const { result, events } = await capture(() =>
      importOrganizations({
        fileName: "phones-for-dnc.csv",
        text: csv([
          { Organization: alsoGetting.name, EIN: "77-1234691", Phone: number },
          { Organization: dnc.name, EIN: "77-1234690", Phone: number },
        ]),
      }),
    );
    session.user = admin;
    expect(await leadOf(dnc.org.id)).toMatchObject({ phone: number, doNotCall: true, status: "do_not_call" });

    const [emansItem] = await openDncItems(emans.lead.id);
    expect(emansItem.details).toMatchObject({
      source: "dnc_propagation",
      cause: "phone_change",
      markedLeadId: dnc.lead.id,
      markedVia: "import",
      markedById: sehar.id,
      markedByName: "Sehar",
    });
    const [entry] = await historyOf(emans.lead.id);
    expect(entry).toMatchObject({ kind: "note", source: "import", changedById: sehar.id });
    expect(entry.note).toContain("this phone was just added to another lead that is marked do not call");
    expect((await leadOf(emans.org.id)).version).toBe(emans.lead.version + 1);
    // One item for the lead the file gave the number too: the pause, not a second one from the file.
    const alsoItems = await openDncItems(alsoGetting.lead.id);
    expect(alsoItems).toHaveLength(1);
    expect(alsoItems[0].details).toMatchObject({ cause: "phone_change", markedLeadId: dnc.lead.id });
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, result.batchId));
    expect(batch.reviewCount).toBe(result.counts.reviewItems);
    expect(await itemsOf(trashed.lead.id)).toHaveLength(0);
    expect(await openDncItems(prior.lead.id)).toEqual([expect.objectContaining({ id: priorItem.id })]);
    for (const paused of [emans, alsoGetting]) {
      await expect(assertOutreachAllowed(db(), paused.lead.id)).rejects.toBeInstanceOf(OutreachPausedError);
    }
    // Open screens refresh on the import's one event, which reaches Eman too.
    const imported = events.filter((e) => e.type === "leads.imported");
    expect(imported).toHaveLength(1);
    expect(eventForViewer(imported[0], eman)).toMatchObject({ type: "leads.imported", batchId: result.batchId });
  });
});
