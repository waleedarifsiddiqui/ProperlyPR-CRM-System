import { desc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { canOfferPromote, parsePromotedEmailNote, promotedEmailNote, promoteEmailQuestion } from "@/lib/promote-email";
import { promoteEmailCandidateAction } from "@/app/actions/organizations";
import { AddressUnsubscribedError, InvalidInputError, NotFoundError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { assertAddressNotUnsubscribed } from "@/server/outreach";
import { getOrganizationRecord, promoteEmailCandidate } from "@/server/organizations";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.13 (done rule phase2-followups.md 8): "Use as working email" copies
 * the published email candidate into the working email, through the same
 * path as Edit details. Server functions against a seeded in-memory database
 * with `requireUser()` mocked, as in organizations.test.ts.
 *
 * - Who: admins, and reps on their own and unassigned leads (`canEditLead`);
 *   another rep's lead is refused and nothing changes.
 * - Nothing happens (and nothing is written) when the lead already has a
 *   working email, has no candidate, the candidate changed since the person
 *   confirmed it, or it isn't an email address.
 * - An address that unsubscribed (do not email on another lead, or on this
 *   one) is refused, saying why.
 * - The timeline gets one "edit" row naming the address; `lead.changed`
 *   follows the commit; the candidate stays as it is.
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
vi.mock("next/cache", () => ({ refresh: vi.fn() }));

const db = setupTestDb();
let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

async function makeLead(
  values: {
    repId?: string | null;
    working?: string | null;
    candidate?: string | null;
    doNotEmail?: boolean;
    doNotCall?: boolean;
    deleted?: boolean;
  } = {},
) {
  n++;
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Promote test ${n}`, assignedRepId: values.repId ?? null, deletedAt: values.deleted ? new Date() : null })
    .returning();
  const candidate = values.candidate === undefined ? `info.${n}.${Math.floor(Math.random() * 1e6)}@example.org` : values.candidate;
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: null,
      workingEmail: values.working ?? null,
      publishedEmailCandidate: candidate,
      emailAllowed: "yes",
      status: values.doNotCall ? "do_not_call" : "new",
      doNotCall: values.doNotCall ?? false,
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId ?? null,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  await db().insert(leadStatusHistory).values({ leadId: lead.id, kind: "status_change", fromStatus: null, toStatus: lead.status, source: "import" });
  // The address as the test confirms it ("" when the lead has none).
  return { org, lead, candidate: candidate ?? "" };
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function historyOf(leadId: string) {
  return db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(desc(leadStatusHistory.createdAt));
}

/** Runs `work`, expects it to throw `type`, and checks the lead didn't change at all. */
async function refusedUnchanged(leadId: string, work: () => Promise<unknown>, type: new (...args: never[]) => Error, message?: RegExp) {
  const before = await leadRow(leadId);
  const rows = (await historyOf(leadId)).length;
  const events: WorkspaceEvent[] = [];
  const unsubscribe = subscribeToEvents((e) => events.push(e));
  try {
    const error = await work().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(type);
    if (message) expect((error as Error).message).toMatch(message);
  } finally {
    unsubscribe();
  }
  expect(await leadRow(leadId)).toEqual(before);
  expect(await historyOf(leadId)).toHaveLength(rows);
  expect(events).toEqual([]);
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

describe("wording", () => {
  it("the timeline note names the address and reads back; other notes don't", () => {
    expect(promotedEmailNote("info@example.org")).toBe("Working email set from the published candidate: info@example.org");
    expect(parsePromotedEmailNote(promotedEmailNote("info@example.org"))).toBe("info@example.org");
    expect(parsePromotedEmailNote("Edited working email.")).toBeNull();
    expect(parsePromotedEmailNote(null)).toBeNull();
    expect(promoteEmailQuestion("info@example.org")).toBe("Use info@example.org as the working email? The CRM will send to it.");
  });

  it("the button is offered only with no working email, a candidate, and edit rights", () => {
    expect(canOfferPromote({ workingEmail: null, publishedEmailCandidate: "a@b.org", canEdit: true })).toBe(true);
    expect(canOfferPromote({ workingEmail: "  ", publishedEmailCandidate: "a@b.org", canEdit: true })).toBe(true);
    expect(canOfferPromote({ workingEmail: "x@b.org", publishedEmailCandidate: "a@b.org", canEdit: true })).toBe(false);
    expect(canOfferPromote({ workingEmail: null, publishedEmailCandidate: null, canEdit: true })).toBe(false);
    expect(canOfferPromote({ workingEmail: null, publishedEmailCandidate: " ", canEdit: true })).toBe(false);
    expect(canOfferPromote({ workingEmail: null, publishedEmailCandidate: "a@b.org", canEdit: false })).toBe(false);
  });
});

describe("Use as working email", () => {
  it("copies the candidate into the working email, keeps the candidate, writes one timeline row, and publishes lead.changed after the commit", async () => {
    const { org, lead, candidate } = await makeLead({ repId: sehar.id, candidate: "  Info.Desk@Example.org " });
    session.user = sehar;
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    let result;
    try {
      result = await promoteEmailCandidate(lead.id, candidate);
    } finally {
      unsubscribe();
    }
    // Edit's rules: trimmed and lower case, as Edit details would store it.
    expect(result.email).toBe("info.desk@example.org");
    expect(result.lead).toMatchObject({ id: lead.id, workingEmail: "info.desk@example.org", version: lead.version + 1 });
    const row = await leadRow(lead.id);
    expect(row.workingEmail).toBe("info.desk@example.org");
    expect(row.publishedEmailCandidate).toBe("  Info.Desk@Example.org ");
    expect(row.status).toBe("new");
    expect(row.assignedRepId).toBe(sehar.id);

    const [latest, ...older] = await historyOf(lead.id);
    expect(older).toHaveLength(1);
    expect(latest).toMatchObject({
      kind: "edit",
      fromStatus: "new",
      toStatus: "new",
      source: "manual",
      changedById: sehar.id,
      note: "Working email set from the published candidate: info.desk@example.org",
    });
    const changed = events.filter((e) => e.type === "lead.changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ lead: { id: lead.id, workingEmail: "info.desk@example.org" } });

    // The record shows it on the timeline, by the person who did it.
    const record = await getOrganizationRecord(org.id);
    expect(record.state === "ready" && record.lead?.timeline[0]).toMatchObject({
      kind: "edit",
      actorName: "Sehar",
      note: "Working email set from the published candidate: info.desk@example.org",
    });
  });

  it("admins may on any lead; reps on their own and unassigned; another rep's lead is refused and nothing changes", async () => {
    const theirs = await makeLead({ repId: eman.id });
    session.user = sehar;
    await refusedUnchanged(theirs.lead.id, () => promoteEmailCandidate(theirs.lead.id, theirs.candidate), NotFoundError);

    const open = await makeLead({ repId: null });
    await expect(promoteEmailCandidate(open.lead.id, open.candidate)).resolves.toMatchObject({ email: open.candidate });

    session.user = admin;
    await expect(promoteEmailCandidate(theirs.lead.id, theirs.candidate)).resolves.toMatchObject({ email: theirs.candidate });
    expect((await historyOf(theirs.lead.id))[0].changedById).toBe(admin.id);

    session.user = null;
    const any = await makeLead();
    await expect(promoteEmailCandidate(any.lead.id, any.candidate)).rejects.toThrow("NEXT_REDIRECT");
  });

  it("does nothing when the lead already has a working email, has no candidate, or the candidate changed since it was confirmed", async () => {
    const has = await makeLead({ working: "maria@example.org" });
    await refusedUnchanged(has.lead.id, () => promoteEmailCandidate(has.lead.id, has.candidate), InvalidInputError, /already has a working email \(maria@example\.org\)/);

    const none = await makeLead({ candidate: null });
    await refusedUnchanged(none.lead.id, () => promoteEmailCandidate(none.lead.id, "info@example.org"), InvalidInputError, /no published email/);

    const changed = await makeLead();
    await refusedUnchanged(
      changed.lead.id,
      () => promoteEmailCandidate(changed.lead.id, "old.address@example.org"),
      InvalidInputError,
      /has changed to/,
    );
    // The same address in another case or with spaces is the same address.
    await expect(promoteEmailCandidate(changed.lead.id, ` ${changed.candidate.toUpperCase()} `)).resolves.toMatchObject({ email: changed.candidate });
    // A second press after it worked: already set, nothing more is written.
    await refusedUnchanged(changed.lead.id, () => promoteEmailCandidate(changed.lead.id, changed.candidate), InvalidInputError, /already has a working email/);
  });

  it("refuses a candidate that isn't an email address by Edit's rules", async () => {
    const bad = await makeLead({ candidate: "info at example dot org" });
    await refusedUnchanged(bad.lead.id, () => promoteEmailCandidate(bad.lead.id, bad.candidate), InvalidInputError, /isn't an email address/);
  });

  it("refuses an address that is do not email on another lead, saying why, and writes nothing", async () => {
    const address = `unsub.${Date.now()}@example.org`;
    await makeLead({ working: address, candidate: null, doNotEmail: true });
    const { lead } = await makeLead({ candidate: address });
    await expect(assertAddressNotUnsubscribed(db(), address)).rejects.toBeInstanceOf(AddressUnsubscribedError);
    await refusedUnchanged(
      lead.id,
      () => promoteEmailCandidate(lead.id, address),
      AddressUnsubscribedError,
      new RegExp(`^${address.replace(/\./g, "\\.")} unsubscribed: a lead with this address is marked do not email`),
    );
    // Also when the other lead is in Trash, and when the address is this lead's own do-not-email mark.
    const trashedAddress = `unsub.trash.${Date.now()}@example.org`;
    await makeLead({ candidate: trashedAddress, doNotEmail: true, deleted: true });
    const second = await makeLead({ candidate: trashedAddress });
    await refusedUnchanged(second.lead.id, () => promoteEmailCandidate(second.lead.id, trashedAddress), AddressUnsubscribedError);
    const own = await makeLead({ doNotEmail: true });
    await refusedUnchanged(own.lead.id, () => promoteEmailCandidate(own.lead.id, own.candidate), AddressUnsubscribedError);
  });

  it("refuses a lead in Trash or an id that isn't a lead", async () => {
    const trashed = await makeLead({ deleted: true });
    // Edit's own answer for Trash.
    await refusedUnchanged(trashed.lead.id, () => promoteEmailCandidate(trashed.lead.id, trashed.candidate), InvalidInputError, /in Trash/);
    await expect(promoteEmailCandidate("not-a-uuid", "a@b.org")).rejects.toBeInstanceOf(NotFoundError);
    await expect(promoteEmailCandidate("00000000-0000-4000-8000-000000000000", "a@b.org")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("is allowed on a do-not-call lead, like Edit (it contacts nobody), and the flag stays", async () => {
    const { lead, candidate } = await makeLead({ doNotCall: true });
    await expect(promoteEmailCandidate(lead.id, candidate)).resolves.toMatchObject({ lead: { doNotCall: true, outreachBlock: "do_not_call" } });
    expect((await leadRow(lead.id)).doNotCall).toBe(true);
    // No Review item: phone checks run only when the phone changes.
    expect(await db().select().from(reviewItems).where(eq(reviewItems.leadId, lead.id))).toEqual([]);
  });

  it("the action returns the refusal's reason, and the lead on success", async () => {
    const theirs = await makeLead({ repId: eman.id });
    session.user = sehar;
    expect(await promoteEmailCandidateAction(theirs.lead.id, theirs.candidate)).toEqual({
      ok: false,
      error: "That organization no longer exists or isn't yours to see.",
    });
    const mine = await makeLead({ repId: sehar.id });
    const done = await promoteEmailCandidateAction(mine.lead.id, mine.candidate);
    expect(done).toMatchObject({ ok: true, data: { email: mine.candidate, lead: { workingEmail: mine.candidate } } });
  });

  it("the lead's rep counts: an unassigned organization whose lead is another rep's is refused to a rep", async () => {
    const { lead, candidate } = await makeLead({ repId: null });
    await db().update(leads).set({ assignedRepId: eman.id }).where(eq(leads.id, lead.id));
    session.user = sehar;
    await refusedUnchanged(lead.id, () => promoteEmailCandidate(lead.id, candidate), NotFoundError);
  });
});
