import { and, desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/db/client";
import {
  leadCampaigns,
  leadEmailMessages,
  leadStatusHistory,
  leads,
  organizations,
  outreachRemovals,
  reviewItems,
} from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { CRM_ACTOR_LABEL } from "@/lib/outreach-removals";
import type { LeadStatus } from "@/lib/status-values";
import { ForbiddenError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { handleInstantlyWebhook, resetInstantlyLimits } from "@/server/instantly";
import { connectInstantlyWebhooks, setInstantlyClientForTests } from "@/server/instantly-settings";
import { createJustCallClient, type JustCallClient } from "@/server/justcall-api";
import { applyLeadChangeInTx, CRM_ACTOR, getLead, markLeadDoNotCall } from "@/server/leads";
import { loadOutreachRemovals, setOutreachRemovalSchedulerForTests } from "@/server/outreach-removal-queue";
import {
  listOutreachRemovals,
  queueBlockedLeads,
  queueRemovalsForBlockedLeads,
  retryOutreachRemoval,
  runOutreachRemovals,
  type RunnerDeps,
} from "@/server/outreach-removals";
import { updateOrganizationDetails } from "@/server/organizations";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { restoreOrganization, trashOrganization } from "@/server/trash";
import { createFakeInstantly, type FakeInstantly } from "../helpers/fake-instantly";
import { createFakeJustCall } from "../helpers/fake-justcall";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.12, "Leaving outreach automatically" (done rule phase2-followups.md
 * 3; all-features 2 and 5; instantly 3, 4 and 6; justcall-sync 1). The real
 * server functions against a seeded in-memory database, a fetch-level fake
 * JustCall (tests/helpers/fake-justcall.ts) and an in-memory Instantly
 * (tests/helpers/fake-instantly.ts). Nothing reaches the real services.
 *
 * - What queues a removal, and that a lead in neither place queues nothing.
 * - The runner: success, retry, final failure with its Review item, the
 *   timeline rows and link fields, a second run doing nothing, no API call
 *   inside a transaction, do not call staying set, the replies read before
 *   the campaign removal.
 * - Retry, the back-fill and its count, unit 2.7's unsubscribe recording.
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

const KEY = "test-key";
const SECRET = "test-secret";
const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let instantly: FakeInstantly;
let webhookSecret: string;
const justcall = createFakeJustCall({ key: KEY, secret: SECRET });
let client: JustCallClient;
/** Kicks asked for since the test began (the runner isn't started by them here). */
let kicks: number;

/** How many transactions are open on the watched database right now. */
let openTransactions = 0;
/** API calls made while a transaction was open (must stay empty). */
const callsInTransaction: string[] = [];

/** The database as the runner gets it, counting open transactions. */
function watchedDb(): Database {
  const target = db();
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "transaction") {
        return async (work: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
          (t.transaction as (...args: unknown[]) => Promise<unknown>)(async (tx: unknown) => {
            openTransactions++;
            try {
              return await work(tx);
            } finally {
              openTransactions--;
            }
          }, ...rest);
      }
      const value = Reflect.get(t, prop, receiver);
      return typeof value === "function" ? value.bind(t) : value;
    },
  }) as Database;
}

/** Runner dependencies with a clock that moves when the runner waits. */
function deps(extra: Partial<RunnerDeps> = {}): RunnerDeps {
  let clock = Date.now() + 1_000;
  return {
    db: watchedDb(),
    justcall: client,
    instantly,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    log: silent,
    ...extra,
  };
}

let n = 0;
function unique(label: string): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(
  values: {
    status?: LeadStatus;
    doNotCall?: boolean;
    doNotEmail?: boolean;
    emailAllowed?: "yes" | "no" | "unknown";
    phone?: string | null;
    repId?: string | null;
    deleted?: boolean;
    /** Exported to JustCall: a contact in the fake with this lead's phone. */
    exported?: boolean;
    /** In an Instantly campaign the CRM put it in (and in the fake's campaign). */
    campaign?: { id: string; name: string };
  } = {},
) {
  const name = `Removal Org ${unique("o")}`;
  const deletedAt = values.deleted ? new Date() : null;
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, deletedAt })
    .returning();
  const email = `${unique("maria")}@example.org`;
  const phone = values.phone === undefined ? `555${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}` : values.phone;
  const contact = values.exported ? justcall.addContact({ first_name: "Maria", contact_number: phone ?? "5550000000" }) : null;
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria Lopez",
      phone,
      workingEmail: email,
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? false,
      doNotEmail: values.doNotEmail ?? false,
      assignedRepId: values.repId ?? null,
      justcallContactId: contact ? String(contact.id) : null,
      justcallExportedAt: contact ? new Date() : null,
      justcallExportedById: contact ? admin.id : null,
      deletedAt,
    })
    .returning();
  if (values.campaign) {
    instantly.addLead(email, values.campaign.id);
    await db().insert(leadCampaigns).values({
      leadId: lead.id,
      campaignId: values.campaign.id,
      campaignName: values.campaign.name,
      email,
      addedById: admin.id,
    });
  }
  return { org, lead, email, contact };
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function removalsOf(leadId: string) {
  return db().select().from(outreachRemovals).where(eq(outreachRemovals.leadId, leadId)).orderBy(desc(outreachRemovals.createdAt));
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

async function openCampaignRows(leadId: string) {
  return (await db().select().from(leadCampaigns).where(eq(leadCampaigns.leadId, leadId))).filter((r) => !r.removedAt);
}

const deletesOf = (contactId: number | string) =>
  justcall.requests.filter((r) => r.method === "DELETE" && r.url.searchParams.get("id") === String(contactId));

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
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  instantly = createFakeInstantly();
  setInstantlyClientForTests(() => instantly);
  client = createJustCallClient({ apiKey: KEY, apiSecret: SECRET, baseUrl: "https://api.justcall.io", fetch: justcall.fetch, sleep: async () => {} });
  session.user = admin;
  vi.stubEnv("AUTH_URL", "https://crm.example.com");
  await connectInstantlyWebhooks();
  webhookSecret = instantly.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
});

beforeEach(async () => {
  session.user = admin;
  kicks = 0;
  setOutreachRemovalSchedulerForTests(() => {
    kicks++;
  });
  justcall.requests.length = 0;
  instantly.calls.length = 0;
  resetInstantlyLimits();
  callsInTransaction.length = 0;
  // Anything an earlier test left queued is settled first, so each test sees only its own work.
  await runOutreachRemovals(deps());
  justcall.requests.length = 0;
  instantly.calls.length = 0;
  // An API call while a transaction is open is recorded (and must never happen).
  const realFetch = justcall.fetch;
  vi.stubGlobal("fetch", async () => {
    throw new Error("No network in unit tests");
  });
  client = createJustCallClient({
    apiKey: KEY,
    apiSecret: SECRET,
    baseUrl: "https://api.justcall.io",
    sleep: async () => {},
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (openTransactions > 0) callsInTransaction.push(`JustCall ${init?.method ?? "GET"}`);
      return realFetch(input, init);
    }) as typeof fetch,
  });
  const realDelete = instantly.deleteLead.bind(instantly);
  instantly.deleteLead = async (id: string) => {
    if (openTransactions > 0) callsInTransaction.push("Instantly deleteLead");
    return realDelete(id);
  };
});

afterEach(() => {
  setOutreachRemovalSchedulerForTests(null);
  vi.unstubAllGlobals();
});

// --- What queues a removal ------------------------------------------------------------------

describe("the change that blocks a lead queues its removal in the same transaction", () => {
  it("marking an exported, campaigned lead do not call queues JustCall and Instantly, and asks for a run", async () => {
    const campaign = instantly.addCampaign("Spring outreach");
    const { lead } = await makeLead({ exported: true, campaign });
    await markLeadDoNotCall(lead.id);
    const rows = await removalsOf(lead.id);
    expect(rows.map((r) => [r.target, r.reason, r.status]).sort()).toEqual([
      ["instantly", "do_not_call", "queued"],
      ["justcall", "do_not_call", "queued"],
    ]);
    expect(kicks).toBe(1);
    // Nothing was asked of JustCall or Instantly by the change itself.
    expect(justcall.requests).toHaveLength(0);
    expect(instantly.calls.filter((c) => c.method === "deleteLead")).toHaveLength(0);
  });

  it("queues nothing for a lead in neither place", async () => {
    const { lead } = await makeLead();
    await markLeadDoNotCall(lead.id);
    expect(await removalsOf(lead.id)).toHaveLength(0);
    expect(kicks).toBe(0);
  });

  it("queues only the place the lead is in", async () => {
    const { lead } = await makeLead({ exported: true });
    await markLeadDoNotCall(lead.id);
    expect((await removalsOf(lead.id)).map((r) => r.target)).toEqual(["justcall"]);
  });

  it("moving the organization to Trash queues both, as trashed", async () => {
    const campaign = instantly.addCampaign("Trash test");
    const { org, lead } = await makeLead({ exported: true, campaign });
    await trashOrganization(org.id);
    const rows = await removalsOf(lead.id);
    expect(rows.map((r) => [r.target, r.reason]).sort()).toEqual([
      ["instantly", "trashed"],
      ["justcall", "trashed"],
    ]);
    expect(kicks).toBeGreaterThan(0);
  });

  it("a lead paused by another lead's do-not-call mark (same phone) is queued as paused", async () => {
    const campaign = instantly.addCampaign("Paused test");
    const phone = "5551230001";
    const { lead: marked } = await makeLead({ phone });
    const { lead: sharer } = await makeLead({ phone, exported: true, campaign });
    await markLeadDoNotCall(marked.id);
    const rows = await removalsOf(sharer.id);
    expect(rows.map((r) => [r.target, r.reason]).sort()).toEqual([
      ["instantly", "paused"],
      ["justcall", "paused"],
    ]);
    expect(await removalsOf(marked.id)).toHaveLength(0);
  });

  it("a phone edit that pauses the lead (a do-not-call lead's number) queues it as paused", async () => {
    const { lead: dnc } = await makeLead({ phone: "5551230002", doNotCall: true, status: "do_not_call" });
    void dnc;
    const { org, lead } = await makeLead({ exported: true });
    await updateOrganizationDetails(org.id, { phone: "5551230002" });
    expect((await removalsOf(lead.id)).map((r) => [r.target, r.reason])).toEqual([["justcall", "paused"]]);
    expect(kicks).toBe(1);
  });

  it("Email allowed set to No queues Instantly only", async () => {
    const campaign = instantly.addCampaign("Email allowed test");
    const { org, lead } = await makeLead({ exported: true, campaign });
    await updateOrganizationDetails(org.id, { emailAllowed: "no" });
    expect((await removalsOf(lead.id)).map((r) => [r.target, r.reason])).toEqual([["instantly", "email_not_allowed"]]);
  });

  it("one queued removal per lead and place: a second trigger doesn't add another", async () => {
    const { org, lead } = await makeLead({ exported: true });
    await markLeadDoNotCall(lead.id);
    await trashOrganization(org.id);
    const rows = await removalsOf(lead.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target: "justcall", reason: "do_not_call", status: "queued" });
  });
});

// --- The runner -----------------------------------------------------------------------------

describe("the runner takes the lead out (after the response, never inside a transaction)", () => {
  it("deletes the JustCall contact, clears the link, writes the timeline row and publishes; do not call stays set", async () => {
    const { lead, contact } = await makeLead({ exported: true, status: "interested", repId: sehar.id });
    await markLeadDoNotCall(lead.id);
    const { result, events } = await capture(() => runOutreachRemovals(deps()));
    expect(result.done).toBeGreaterThanOrEqual(1);

    expect(deletesOf(contact!.id)).toHaveLength(1);
    expect(justcall.contacts.some((c) => c.id === contact!.id)).toBe(false);
    const row = await leadRow(lead.id);
    expect(row).toMatchObject({ justcallContactId: null, justcallExportedAt: null, justcallExportedById: null });
    // Never clears do not call, never changes the status or the rep.
    expect(row.doNotCall).toBe(true);
    expect(row.status).toBe("do_not_call");
    expect(row.assignedRepId).toBe(sehar.id);

    const [latest] = await historyOf(lead.id);
    expect(latest).toMatchObject({
      kind: "outreach_removed",
      source: "crm",
      actorLabel: CRM_ACTOR_LABEL,
      changedById: null,
      note: "Removed from JustCall: marked do not call.",
    });
    expect(CRM_ACTOR_LABEL).toBe("CRM (automatic)");
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "done", attempts: 1 });
    expect(events.some((e) => e.type === "lead.changed" && e.lead.id === lead.id && e.change.kind === "outreach_removed")).toBe(true);
    expect(callsInTransaction).toEqual([]);

    // The record shows it removed.
    const detail = await getLead(lead.id);
    expect(detail.outreachRemovals.justcall).toMatchObject({ status: "done", reason: "do_not_call" });
    expect(detail.justcallExportedAt).toBeNull();
  });

  it("reads the replies first, then takes the lead out of its campaign and closes the CRM's row", async () => {
    const campaign = instantly.addCampaign("Replies first");
    const { lead, email } = await makeLead({ campaign });
    // The lead replied in that campaign: Instantly has the email, the CRM a stand-in.
    instantly.addEmail({ campaignId: campaign.id, lead: email, fromEmail: email, toEmails: "sales@properlypr.com", subject: "Re: hello", text: "Tell me more", ueType: 2 });
    await db().insert(leadEmailMessages).values({
      leadId: lead.id,
      campaignId: campaign.id,
      campaignName: campaign.name,
      direction: "in",
      messageAt: new Date(),
      source: "webhook",
      fromEmail: email,
      subject: "Re: hello",
    });
    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(deps());

    const order = instantly.calls.map((c) => c.method).filter((m) => m === "listEmails" || m === "deleteLead");
    expect(order[0]).toBe("listEmails");
    expect(order).toContain("deleteLead");
    expect(order.indexOf("listEmails")).toBeLessThan(order.indexOf("deleteLead"));
    expect(instantly.leads.some((l) => l.email === email)).toBe(false);

    expect(await openCampaignRows(lead.id)).toHaveLength(0);
    const [closed] = await db().select().from(leadCampaigns).where(eq(leadCampaigns.leadId, lead.id));
    expect(closed.removedReason).toBe("do_not_call");
    const notes = (await historyOf(lead.id)).map((h) => h.note);
    expect(notes).toContain("Removed from Instantly campaign “Replies first”: marked do not call.");
    const stored = await db().select().from(leadEmailMessages).where(and(eq(leadEmailMessages.leadId, lead.id), eq(leadEmailMessages.source, "instantly")));
    expect(stored.length).toBeGreaterThan(0);
    expect((await removalsOf(lead.id))[0]).toMatchObject({ target: "instantly", status: "done" });
    expect(callsInTransaction).toEqual([]);
  });

  it("retries after a failure and succeeds on the next attempt", async () => {
    const { lead, contact } = await makeLead({ exported: true });
    await markLeadDoNotCall(lead.id);
    justcall.answerNext("DELETE", { status: 422, body: { status: "failed", message: "Try later" } });
    const summary = await runOutreachRemovals(deps());
    expect(summary.retried).toBe(1);
    expect(summary.done).toBe(1);
    expect(deletesOf(contact!.id)).toHaveLength(2);
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "done", attempts: 2 });
    expect((await leadRow(lead.id)).justcallContactId).toBeNull();
  });

  it("fails after three attempts: shown on the record, the timeline and Review (admins only); Retry then succeeds", async () => {
    const { lead, contact } = await makeLead({ exported: true, repId: sehar.id });
    await markLeadDoNotCall(lead.id);
    for (let i = 0; i < 3; i++) justcall.answerNext("DELETE", { status: 422, body: { status: "failed", message: "Contact is locked" } });
    const { result: summary, events } = await capture(() => runOutreachRemovals(deps()));
    expect(summary).toMatchObject({ failed: 1, retried: 2 });
    expect(deletesOf(contact!.id)).toHaveLength(3);
    const [failed] = await removalsOf(lead.id);
    expect(failed).toMatchObject({ status: "failed", attempts: 3 });
    expect(failed.lastError).toContain("Contact is locked");
    // The link stays: it is still in JustCall.
    expect((await leadRow(lead.id)).justcallContactId).toBe(String(contact!.id));
    const [latest] = await historyOf(lead.id);
    expect(latest.note).toMatch(/^Removal from JustCall failed \(.*Contact is locked.*\); remove it in JustCall by hand\.$/);
    expect(events.some((e) => e.type === "lead.changed" && e.lead.id === lead.id)).toBe(true);

    const detail = await getLead(lead.id);
    expect(detail.outreachRemovals.justcall).toMatchObject({ status: "failed" });
    expect(detail.canRetryRemovals).toBe(true);

    // Review: admins see it, the rep doesn't and can't resolve it.
    const forAdmin = await listReviewItems({ reason: "removal_failed" });
    const item = forAdmin.groups.flatMap((g) => g.items).find((i) => i.leadId === lead.id);
    expect(item).toBeTruthy();
    expect(item!.details.target).toBe("justcall");
    session.user = sehar;
    const forRep = await listReviewItems();
    expect(forRep.groups.flatMap((g) => g.items).some((i) => i.reason === "removal_failed")).toBe(false);
    expect((await getLead(lead.id)).canRetryRemovals).toBe(false);
    await expect(resolveReviewItem(item!.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(retryOutreachRemoval(failed.id)).rejects.toBeInstanceOf(ForbiddenError);

    // An admin retries: queued again, then done; the Review item is settled by the success.
    session.user = admin;
    await retryOutreachRemoval(failed.id);
    expect(kicks).toBeGreaterThan(0);
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "queued", attempts: 0, requestedById: admin.id });
    expect((await getLead(lead.id)).outreachRemovals.justcall).toMatchObject({ status: "queued" });
    await runOutreachRemovals(deps());
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "done" });
    expect((await leadRow(lead.id)).justcallContactId).toBeNull();
    const [settled] = await db().select().from(reviewItems).where(eq(reviewItems.id, item!.id));
    expect(settled.resolvedAt).not.toBeNull();
  });

  it("a second run does nothing more (no second delete, no second timeline row)", async () => {
    const { lead, contact } = await makeLead({ exported: true });
    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(deps());
    const rowsBefore = (await historyOf(lead.id)).length;
    await runOutreachRemovals(deps());
    expect(deletesOf(contact!.id)).toHaveLength(1);
    expect((await historyOf(lead.id)).length).toBe(rowsBefore);
    // Marking it again (already do not call) queues nothing.
    await markLeadDoNotCall(lead.id);
    expect((await removalsOf(lead.id)).filter((r) => r.status === "queued")).toHaveLength(0);
  });

  it("a contact JustCall no longer has counts as removed (the link is cleared)", async () => {
    const { lead, contact } = await makeLead({ exported: true });
    justcall.contacts.splice(
      justcall.contacts.findIndex((c) => c.id === contact!.id),
      1,
    );
    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(deps());
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "done", result: { removed: true, alreadyGone: true } });
    expect((await leadRow(lead.id)).justcallContactId).toBeNull();
  });

  it("a lead restored before the run isn't removed (the removal is cancelled); restoring never re-exports", async () => {
    const { org, lead, contact } = await makeLead({ exported: true });
    await trashOrganization(org.id);
    await restoreOrganization(org.id);
    await runOutreachRemovals(deps());
    expect(deletesOf(contact!.id)).toHaveLength(0);
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "cancelled" });
    expect((await leadRow(lead.id)).justcallContactId).toBe(String(contact!.id));
  });

  it("a contact another lead still uses (same number, not blocked) is kept: only the trashed lead is unlinked", async () => {
    // The export reuses JustCall's contact for a number, so a duplicate organization shares it.
    const a = await makeLead({ exported: true });
    const b = await makeLead({ phone: a.lead.phone });
    await db()
      .update(leads)
      .set({ justcallContactId: String(a.contact!.id), justcallExportedAt: new Date(), justcallExportedById: admin.id })
      .where(eq(leads.id, b.lead.id));
    await trashOrganization(a.org.id);
    await runOutreachRemovals(deps());

    expect(deletesOf(a.contact!.id)).toHaveLength(0);
    expect(justcall.contacts.some((c) => c.id === a.contact!.id)).toBe(true);
    expect((await leadRow(a.lead.id)).justcallContactId).toBeNull();
    // The other organization keeps its contact and its link, and gets nothing queued.
    expect((await leadRow(b.lead.id)).justcallContactId).toBe(String(a.contact!.id));
    expect(await removalsOf(b.lead.id)).toHaveLength(0);
    expect((await removalsOf(a.lead.id))[0]).toMatchObject({
      status: "done",
      result: { removed: true, kept: true, keptFor: [b.org.name] },
    });
    const [latest] = await historyOf(a.lead.id);
    expect(latest.note).toBe(
      `Unlinked from JustCall: moved to Trash. The JustCall contact was not deleted, because “${b.org.name}” uses it too and is still being called.`,
    );
    expect(latest.actorLabel).toBe(CRM_ACTOR_LABEL);
    expect((await loadOutreachRemovals(db(), a.lead.id)).justcall).toMatchObject({ status: "done", keptFor: [b.org.name] });
  });

  it("a contact shared only with blocked leads is deleted once, and each of them is unlinked", async () => {
    const a = await makeLead({ exported: true });
    // Blocked before 2.12 (do not call, still linked), sharing the contact.
    const b = await makeLead({ doNotCall: true, status: "do_not_call" });
    await db()
      .update(leads)
      .set({ justcallContactId: String(a.contact!.id), justcallExportedAt: new Date(), justcallExportedById: admin.id })
      .where(eq(leads.id, b.lead.id));
    await markLeadDoNotCall(a.lead.id);
    await runOutreachRemovals(deps());

    expect(justcall.contacts.some((c) => c.id === a.contact!.id)).toBe(false);
    expect((await leadRow(a.lead.id)).justcallContactId).toBeNull();
    expect((await leadRow(b.lead.id)).justcallContactId).toBeNull();
    expect((await removalsOf(a.lead.id))[0]).toMatchObject({ status: "done", result: { removed: true, alreadyGone: false } });
    // B's own removal was queued by A's and found the contact gone.
    expect((await removalsOf(b.lead.id))[0]).toMatchObject({ status: "done", reason: "do_not_call", result: { removed: true, alreadyGone: true } });
    expect((await historyOf(b.lead.id))[0].note).toBe("Removed from JustCall: marked do not call.");
    expect((await leadRow(b.lead.id)).doNotCall).toBe(true);
    expect(callsInTransaction).toEqual([]);
  });

  it("an admin's Retry after the lead was restored cancels the removal and settles its Review item", async () => {
    const { org, lead, contact } = await makeLead({ exported: true });
    await trashOrganization(org.id);
    // JustCall isn't set up: three attempts, then failed with a Review item.
    await runOutreachRemovals(deps({ justcall: null }));
    const [failed] = await removalsOf(lead.id);
    expect(failed).toMatchObject({ status: "failed", attempts: 3 });
    const open = () =>
      db()
        .select()
        .from(reviewItems)
        .where(and(eq(reviewItems.leadId, lead.id), eq(reviewItems.reason, "removal_failed")));
    expect((await open()).filter((i) => !i.resolvedAt)).toHaveLength(1);

    await restoreOrganization(org.id);
    await retryOutreachRemoval(failed.id);
    await runOutreachRemovals(deps());
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "cancelled" });
    expect(deletesOf(contact!.id)).toHaveLength(0);
    expect((await open()).filter((i) => !i.resolvedAt)).toHaveLength(0);
    expect((await leadRow(lead.id)).justcallContactId).toBe(String(contact!.id));
  });

  it("a trashed lead is removed too, with no live event (it is on no screen)", async () => {
    const campaign = instantly.addCampaign("Trashed lead");
    const { org, lead, contact, email } = await makeLead({ exported: true, campaign });
    await trashOrganization(org.id);
    const { events } = await capture(() => runOutreachRemovals(deps()));
    expect(deletesOf(contact!.id)).toHaveLength(1);
    expect(instantly.leads.some((l) => l.email === email)).toBe(false);
    expect(await openCampaignRows(lead.id)).toHaveLength(0);
    expect((await leadRow(lead.id)).deletedAt).not.toBeNull();
    expect(events.some((e) => e.type === "lead.changed" && e.lead.id === lead.id)).toBe(false);
    expect(callsInTransaction).toEqual([]);
  });

  it("without Instantly set up, it fails after its attempts and goes on Review", async () => {
    const campaign = instantly.addCampaign("Not configured");
    const { lead } = await makeLead({ campaign });
    await markLeadDoNotCall(lead.id);
    await runOutreachRemovals(deps({ instantly: null }));
    const [row] = await removalsOf(lead.id);
    expect(row).toMatchObject({ status: "failed", attempts: 3 });
    expect(row.lastError).toContain("INSTANTLY_API_KEY");
    const review = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, lead.id), eq(reviewItems.reason, "removal_failed")));
    expect(review).toHaveLength(1);
    expect(await openCampaignRows(lead.id)).toHaveLength(1);
  });

  it("the CRM's own actor can't change the status, the rep or do not call", async () => {
    const { lead } = await makeLead({ exported: true, doNotCall: true, status: "do_not_call" });
    const attempt = (set: Record<string, unknown>, kind: "outreach_removed" | "note" = "outreach_removed") =>
      db().transaction((tx) =>
        applyLeadChangeInTx(tx, CRM_ACTOR, lead.id, (current) => ({
          set,
          history: { kind, fromStatus: current.status, toStatus: current.status, source: "manual", note: "x" },
        })),
      );
    await expect(attempt({ status: "new" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ doNotCall: false })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ assignedRepId: sehar.id })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ justcallContactId: "123" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({}, "note")).rejects.toBeInstanceOf(ForbiddenError);
    expect(await leadRow(lead.id)).toMatchObject({ doNotCall: true, status: "do_not_call" });
  });

  it("several kicks in one process share one run", async () => {
    const { lead } = await makeLead({ exported: true });
    await markLeadDoNotCall(lead.id);
    const d = deps();
    const [a, b] = await Promise.all([runOutreachRemovals(d), runOutreachRemovals(d)]);
    expect(a).toBe(b);
    expect((await removalsOf(lead.id))[0].status).toBe("done");
  });
});

// --- The back-fill --------------------------------------------------------------------------

describe("Queue removals for existing blocked leads (admins)", () => {
  it("queues each blocked lead still in JustCall or a campaign once, and reports how many", async () => {
    // Clear anything left from other tests.
    await runOutreachRemovals(deps());
    await queueBlockedLeads(db(), null);
    await runOutreachRemovals(deps());

    const campaign = instantly.addCampaign("Backfill");
    const dnc = await makeLead({ exported: true, campaign, doNotCall: true, status: "do_not_call" });
    const dne = await makeLead({ campaign, doNotEmail: true });
    const noEmail = await makeLead({ exported: true, campaign, emailAllowed: "no" });
    const trashed = await makeLead({ exported: true, deleted: true });
    const fine = await makeLead({ exported: true, campaign });

    session.user = sehar;
    await expect(queueRemovalsForBlockedLeads()).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin;
    const counts = await queueRemovalsForBlockedLeads();
    expect(counts).toMatchObject({ queued: 5, justcall: 2, instantly: 3 });
    expect(kicks).toBeGreaterThan(0);
    expect((await removalsOf(dnc.lead.id)).map((r) => [r.target, r.reason, r.requestedById]).sort()).toEqual([
      ["instantly", "do_not_call", admin.id],
      ["justcall", "do_not_call", admin.id],
    ]);
    expect((await removalsOf(dne.lead.id)).map((r) => [r.target, r.reason])).toEqual([["instantly", "do_not_email"]]);
    // Email allowed No: Instantly only (JustCall isn't about email).
    expect((await removalsOf(noEmail.lead.id)).map((r) => [r.target, r.reason])).toEqual([["instantly", "email_not_allowed"]]);
    expect((await removalsOf(trashed.lead.id)).map((r) => [r.target, r.reason])).toEqual([["justcall", "trashed"]]);
    expect(await removalsOf(fine.lead.id)).toHaveLength(0);

    // Pressed again: nothing new; the five are still waiting, and the runner is asked again.
    const kicksBefore = kicks;
    const again = await queueRemovalsForBlockedLeads();
    expect(again).toMatchObject({ queued: 0, justcall: 0, instantly: 0 });
    expect(again.waiting).toBeGreaterThanOrEqual(5);
    expect(kicks).toBe(kicksBefore + 1);
    // Once done, nothing is left to queue either.
    await runOutreachRemovals(deps());
    expect(await queueRemovalsForBlockedLeads()).toMatchObject({ queued: 0, justcall: 0, instantly: 0 });
    expect((await leadRow(dnc.lead.id)).doNotCall).toBe(true);

    const list = await listOutreachRemovals();
    expect(list.length).toBeLessThanOrEqual(50);
    expect(list.find((r) => r.leadId === trashed.lead.id)).toMatchObject({ inTrash: true, status: "done", target: "justcall" });
  });

  it("restarts a removal a stopped instance left running (its lease has run out), without queueing a second one", async () => {
    const { lead, contact } = await makeLead({ exported: true });
    await markLeadDoNotCall(lead.id);
    // The instance stopped in the middle of the first attempt.
    await db()
      .update(outreachRemovals)
      .set({ status: "running", attempts: 1, lockedUntil: new Date(Date.now() - 1_000) })
      .where(eq(outreachRemovals.leadId, lead.id));
    const kicksBefore = kicks;
    const counts = await queueRemovalsForBlockedLeads();
    expect(counts.waiting).toBeGreaterThanOrEqual(1);
    expect(kicks).toBe(kicksBefore + 1);
    expect(await removalsOf(lead.id)).toHaveLength(1);
    // The run the button asked for takes it back and finishes it.
    await runOutreachRemovals(deps());
    expect((await removalsOf(lead.id))[0]).toMatchObject({ status: "done", attempts: 2 });
    expect(deletesOf(contact!.id)).toHaveLength(1);
    expect((await leadRow(lead.id)).justcallContactId).toBeNull();
  });

  it("the list is for admins only", async () => {
    session.user = sehar;
    await expect(listOutreachRemovals()).rejects.toBeInstanceOf(ForbiddenError);
  });
});

// --- Unit 2.7's unsubscribe -----------------------------------------------------------------

describe("an unsubscribe (unit 2.7) is recorded the same way", () => {
  async function deliver(payload: Record<string, unknown>) {
    const text = JSON.stringify(payload);
    return handleInstantlyWebhook(
      { body: text, headers: new Headers({ authorization: `Bearer ${webhookSecret}` }), bodyBytes: Buffer.byteLength(text) },
      { db: async () => db(), log: silent, client: () => instantly, sleep: async () => {} },
    );
  }

  it("writes the timeline row and a done removal for each lead that left a campaign", async () => {
    const campaign = instantly.addCampaign("Unsubscribe recorded");
    const { lead, email } = await makeLead({ campaign });
    const result = await deliver({ event_type: "lead_unsubscribed", lead_email: email, campaign_id: campaign.id, timestamp: new Date().toISOString() });
    await result.followUp?.();
    expect(await openCampaignRows(lead.id)).toHaveLength(0);
    const notes = (await historyOf(lead.id)).map((h) => h.note);
    expect(notes).toContain("Removed from Instantly campaign “Unsubscribe recorded”: marked do not email.");
    expect((await removalsOf(lead.id)).map((r) => [r.target, r.reason, r.status])).toEqual([["instantly", "do_not_email", "done"]]);
    expect((await getLead(lead.id)).outreachRemovals.instantly).toMatchObject({ status: "done" });
  });

  it("reads the replies first, and queues the lead's other campaign (another address) for removal", async () => {
    const campaign = instantly.addCampaign("Unsubscribe with replies");
    const other = instantly.addCampaign("Other address");
    const { lead, email } = await makeLead({ campaign });
    // The same lead is in another campaign under an older address.
    const older = `${unique("older")}@example.org`;
    instantly.addLead(older, other.id);
    await db().insert(leadCampaigns).values({ leadId: lead.id, campaignId: other.id, campaignName: other.name, email: older });
    instantly.addEmail({ campaignId: campaign.id, lead: email, fromEmail: email, toEmails: "sales@properlypr.com", subject: "Re: hi", text: "Stop", ueType: 2 });
    await db().insert(leadEmailMessages).values({
      leadId: lead.id,
      campaignId: campaign.id,
      campaignName: campaign.name,
      direction: "in",
      messageAt: new Date(),
      source: "webhook",
      fromEmail: email,
    });
    const result = await deliver({ event_type: "lead_unsubscribed", lead_email: email, campaign_id: campaign.id, timestamp: new Date().toISOString() });
    instantly.calls.length = 0;
    await result.followUp?.();
    const order = instantly.calls.map((c) => c.method).filter((m) => m === "listEmails" || m === "deleteLead");
    expect(order[0]).toBe("listEmails");
    expect(order).toContain("deleteLead");
    // The other campaign is queued for the runner (the lead is do not email now).
    expect((await removalsOf(lead.id)).map((r) => [r.reason, r.status]).sort()).toEqual([
      ["do_not_email", "done"],
      ["do_not_email", "queued"],
    ]);
    await runOutreachRemovals(deps());
    expect(await openCampaignRows(lead.id)).toHaveLength(0);
    expect(instantly.leads.some((l) => l.email === older)).toBe(false);
    expect((await leadRow(lead.id)).doNotEmail).toBe(true);
  });

  it("when Instantly can't be reached, the lead gets a removal of its own (retried, shown)", async () => {
    const campaign = instantly.addCampaign("Unsubscribe failed");
    const { lead, email } = await makeLead({ campaign });
    const result = await deliver({ event_type: "lead_unsubscribed", lead_email: email, campaign_id: campaign.id, timestamp: new Date().toISOString() });
    instantly.failNext(2);
    await result.followUp?.();
    expect(await openCampaignRows(lead.id)).toHaveLength(1);
    expect((await removalsOf(lead.id)).map((r) => [r.target, r.reason, r.status])).toEqual([["instantly", "do_not_email", "queued"]]);
    expect(kicks).toBeGreaterThan(0);
    await runOutreachRemovals(deps());
    expect(await openCampaignRows(lead.id)).toHaveLength(0);
    expect((await removalsOf(lead.id))[0].status).toBe("done");
  });
});
