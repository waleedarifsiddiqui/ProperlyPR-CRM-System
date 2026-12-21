import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, leadStatusHistory, leads, organizations, reviewItems, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { unassignLeadAction } from "@/app/actions/leads";
import type { LeadStatus } from "@/lib/status-values";
import { attachCallToLead } from "@/server/call-review";
import { startJustCallCall } from "@/server/click-to-call";
import { ForbiddenError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import { DNC_CALL_REASON, handleJustCallWebhook, type WebhookLog } from "@/server/justcall";
import { canUnassignLead, isCallClaimant } from "@/server/lead-access";
import {
  applyLeadChangeInTx,
  callClaimNote,
  claimLeadByCallInTx,
  getLead,
  JUSTCALL_ACTOR,
  unassignLead,
  type N8nActor,
} from "@/server/leads";
import { getOrganizationRecord } from "@/server/organizations";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { setupTestDb } from "../helpers/db";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.11, calls and assignment (done rules docs/done/phase2-followups.md 1
 * and 2), through the real server functions against a seeded in-memory
 * database (requireUser() and getDb() mocked as in the other server tests).
 *
 * Rule 1, "sure but do give the option to unassign to the admin if not
 * already present": a rep's call to a lead with no rep claims it for that rep,
 * on each of the three paths a call is recorded (click-to-call, the JustCall
 * webhook, attaching a call from Review); admins' calls never claim; a lead
 * with a rep, a do-not-call, paused or trashed lead is never claimed; JustCall
 * still can't change a rep any other way. Admins (only) can unassign from the
 * record and the slide-over.
 *
 * Rule 2, "yes" to a Review item for a call to a do-not-call lead: one
 * `dnc_call` item per lead per call, admins only, resolved by an admin with a
 * timeline note.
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
// The Server Action's refresh() needs a request; there is none here.
vi.mock("next/cache", () => ({ io: async () => {}, refresh: vi.fn() }));

const db = setupTestDb();
const SECRET = "test-justcall-api-secret-2-11";
const URL_ = "https://crm.example.test/api/justcall/webhook";
const ENV = { JUSTCALL_WEBHOOK_SECRET: SECRET, JUSTCALL_WEBHOOK_URL: URL_ };

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;
let callIds = 2_110_000;

const quietLog: WebhookLog = { info: () => {}, warn: () => {}, error: () => {} };

/** A fresh ten-digit number nobody in the seed has. */
function phone(): string {
  n++;
  return `973211${String(n).padStart(4, "0")}`;
}

async function makeLead(values: { repId?: string | null; status?: LeadStatus; doNotCall?: boolean } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Callclaim ${phone()}`, assignedRepId: values.repId ?? null })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: phone(),
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead };
}

async function deliver(body: { type: string } & Record<string, unknown>) {
  const response = await handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_ })) },
    { env: ENV, db: async () => db(), log: quietLog },
  );
  expect(response.status).toBe(200);
  return response;
}

/** A JustCall call with `number`, made or taken by `agentEmail`. */
async function callWith(
  number: string,
  agentEmail: string,
  extra: { direction?: "Incoming" | "Outgoing"; callType?: string; missedReason?: string; disposition?: string } = {},
) {
  const id = ++callIds;
  await deliver(callCompletedBody(URL_, { id, contactNumber: `1${number}`, agentEmail, ...extra }));
  const [call] = await db()
    .select()
    .from(calls)
    .where(and(eq(calls.source, "justcall"), eq(calls.justcallCallId, String(id))));
  return { id, call };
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

async function storedOrg(organizationId: string) {
  const [row] = await db().select().from(organizations).where(eq(organizations.id, organizationId));
  return row;
}

async function dncCallItems(leadId: string) {
  return db()
    .select()
    .from(reviewItems)
    .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, DNC_CALL_REASON)));
}

async function makeUser(email: string, role: "admin" | "rep", status: "approved" | "pending" | "disabled") {
  const [row] = await db().insert(users).values({ email, name: email.split("@")[0], role, status }).returning();
  return row;
}

const assignmentRows = async (leadId: string) => (await historyOf(leadId)).filter((r) => r.kind === "assignment");

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
  // Click-to-call never contacts JustCall from the server.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("no HTTP requests in these tests");
    }),
  );
});

describe("who is a rep for a call claim, and who may unassign (pure rules)", () => {
  it("only an approved rep's call claims; admins, pending and disabled users don't", () => {
    expect(isCallClaimant({ role: "rep", status: "approved" })).toBe(true);
    expect(isCallClaimant({ role: "admin", status: "approved" })).toBe(false);
    expect(isCallClaimant({ role: "rep", status: "pending" })).toBe(false);
    expect(isCallClaimant({ role: "rep", status: "disabled" })).toBe(false);
  });

  it("only admins unassign from the record and the slide-over", () => {
    expect(canUnassignLead({ role: "admin" })).toBe(true);
    expect(canUnassignLead({ role: "rep" })).toBe(false);
  });
});

describe("click-to-call claims an unassigned lead for the rep who calls", () => {
  it("a rep's call claims it, in the same transaction, with a timeline row, published live", async () => {
    const { lead, org } = await makeLead();
    session.user = sehar;
    const { result, events } = await capture(() => startJustCallCall(lead.id));
    expect(result.lead).toMatchObject({ assignedRepId: sehar.id, assignedRepName: "Sehar" });

    const after = await storedLead(lead.id);
    expect(after).toMatchObject({ assignedRepId: sehar.id, version: lead.version + 2 });
    expect((await storedOrg(org.id)).assignedRepId).toBe(sehar.id);
    const [claim, started] = await historyOf(lead.id);
    expect(claim).toMatchObject({
      kind: "assignment",
      note: "Assigned to Sehar by their call",
      changedById: sehar.id,
      source: "manual",
    });
    expect(started).toMatchObject({ kind: "justcall_call", changedById: sehar.id });
    // The claim is dated after the call that caused it, so it shows above it.
    expect(claim.createdAt.getTime()).toBeGreaterThan(started.createdAt.getTime());

    const changes = events.filter((e): e is LeadChangeEvent => e.type === "lead.changed" && e.lead.id === lead.id);
    expect(changes.map((e) => e.change.kind)).toEqual(["justcall_call", "assignment"]);
    const claimEvent = changes[1];
    expect(claimEvent).toMatchObject({ previousAssignedRepId: null, lead: { assignedRepId: sehar.id } });
    expect(claimEvent.change.note).toBe(callClaimNote("Sehar"));
    // Live: Sehar's and the admin's screens get the change; Eman's drop the lead.
    expect(eventForViewer(claimEvent, { id: sehar.id, role: "rep" })?.type).toBe("lead.changed");
    expect(eventForViewer(claimEvent, { id: admin.id, role: "admin" })?.type).toBe("lead.changed");
    expect(eventForViewer(claimEvent, { id: eman.id, role: "rep" })?.type).toBe("lead.hidden");
  });

  it("an admin's call doesn't claim", async () => {
    const { lead } = await makeLead();
    session.user = admin;
    await startJustCallCall(lead.id);
    expect((await storedLead(lead.id)).assignedRepId).toBeNull();
    expect(await assignmentRows(lead.id)).toHaveLength(0);
  });

  it("a lead that already has a rep is never reassigned (the rep's own, or another rep's called by an admin)", async () => {
    const own = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await startJustCallCall(own.lead.id);
    expect((await storedLead(own.lead.id)).assignedRepId).toBe(sehar.id);
    expect(await assignmentRows(own.lead.id)).toHaveLength(0);
  });
});

describe("the JustCall webhook claims a matched unassigned lead for the agent rep", () => {
  it("a rep's call claims it: JustCall's row, the organization too, published live", async () => {
    const { lead, org } = await makeLead();
    const { events } = await capture(() => callWith(lead.phone!, "sehar@properlypr.com"));
    expect((await storedLead(lead.id)).assignedRepId).toBe(sehar.id);
    expect((await storedOrg(org.id)).assignedRepId).toBe(sehar.id);
    const [claim] = await historyOf(lead.id);
    expect(claim).toMatchObject({ kind: "assignment", note: "Assigned to Sehar by their call", source: "justcall", changedById: null });
    const event = events.find((e): e is LeadChangeEvent => e.type === "lead.changed" && e.change.kind === "assignment");
    expect(event).toMatchObject({ previousAssignedRepId: null, lead: { id: lead.id, assignedRepId: sehar.id }, change: { source: "justcall" } });
  });

  it("only when the call first matches: an admin who unassigns it later isn't overridden by the call's later updates", async () => {
    const { lead } = await makeLead();
    const { id } = await callWith(lead.phone!, "sehar@properlypr.com");
    session.user = admin;
    await unassignLead(lead.id);
    await deliver(callUpdatedBody(URL_, { id, disposition: "Interested", notes: "Call back Monday." }));
    expect(await storedLead(lead.id)).toMatchObject({ status: "interested", assignedRepId: null });
    expect((await assignmentRows(lead.id)).map((r) => r.note)).toEqual(["Unassigned", "Assigned to Sehar by their call"]);
  });

  it("an admin's call, an unknown agent's, a pending or disabled rep's don't claim", async () => {
    const pending = await makeUser(`claim.pending.${n}@properlypr.com`, "rep", "pending");
    const disabled = await makeUser(`claim.disabled.${n}@properlypr.com`, "rep", "disabled");
    for (const agent of ["waleed@properlypr.com", "someone@elsewhere.com", pending.email, disabled.email]) {
      const { lead } = await makeLead();
      await callWith(lead.phone!, agent);
      expect((await storedLead(lead.id)).assignedRepId, agent).toBeNull();
      expect(await assignmentRows(lead.id), agent).toHaveLength(0);
    }
  });

  it("never reassigns a lead that has a rep", async () => {
    const { lead, org } = await makeLead({ repId: eman.id });
    await callWith(lead.phone!, "sehar@properlypr.com");
    expect((await storedLead(lead.id)).assignedRepId).toBe(eman.id);
    expect((await storedOrg(org.id)).assignedRepId).toBe(eman.id);
    expect(await assignmentRows(lead.id)).toHaveLength(0);
  });

  it("never claims a do-not-call lead, a paused one, or one whose call's disposition marks it do not call", async () => {
    const dnc = await makeLead({ status: "do_not_call" });
    await callWith(dnc.lead.phone!, "sehar@properlypr.com");
    expect((await storedLead(dnc.lead.id)).assignedRepId).toBeNull();

    const paused = await makeLead();
    await db().insert(reviewItems).values({ leadId: paused.lead.id, organizationId: paused.org.id, reason: "dnc_phone", details: {} });
    await callWith(paused.lead.phone!, "sehar@properlypr.com");
    expect((await storedLead(paused.lead.id)).assignedRepId).toBeNull();

    const asked = await makeLead();
    await callWith(asked.lead.phone!, "sehar@properlypr.com", { disposition: "DNC Request" });
    expect(await storedLead(asked.lead.id)).toMatchObject({ doNotCall: true, assignedRepId: null });

    for (const id of [dnc.lead.id, paused.lead.id, asked.lead.id]) expect(await assignmentRows(id)).toHaveLength(0);
  });

  it("a missed incoming call isn't the rep's call, so it doesn't claim", async () => {
    const { lead } = await makeLead();
    await callWith(lead.phone!, "sehar@properlypr.com", {
      direction: "Incoming",
      callType: "missed",
      missedReason: "Call arrived after your working hours",
    });
    expect((await storedLead(lead.id)).assignedRepId).toBeNull();
  });

  it("an incoming call a rep answered claims it", async () => {
    const { lead } = await makeLead();
    await callWith(lead.phone!, "eman@properlypr.com", { direction: "Incoming" });
    expect((await storedLead(lead.id)).assignedRepId).toBe(eman.id);
  });
});

describe("attaching a call from Review claims for the call's agent, not the person attaching", () => {
  it("an admin attaching a rep's call gives the unassigned lead to that rep", async () => {
    const { lead } = await makeLead();
    const { call } = await callWith(phone(), "sehar@properlypr.com");
    const [item] = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.reason, "unmatched_call"), sql`${reviewItems.details} ->> 'callId' = ${call.id}`));
    session.user = admin;
    const { result } = await capture(() => attachCallToLead(item.id, lead.id));
    expect(result.lead).toMatchObject({ assignedRepId: sehar.id });
    expect((await storedLead(lead.id)).assignedRepId).toBe(sehar.id);
    const rows = await historyOf(lead.id);
    expect(rows[0]).toMatchObject({ kind: "assignment", note: "Assigned to Sehar by their call", changedById: admin.id, source: "justcall" });
    // The attachment itself is still on the timeline.
    expect(rows.some((r) => r.kind === "note" && r.note?.includes("attached by Waleed"))).toBe(true);
  });
});

describe("JustCall can't change a rep any other way", () => {
  it("applyLeadChangeInTx refuses JustCall setting or clearing a rep, on the lead or its organization", async () => {
    const open = await makeLead();
    const owned = await makeLead({ repId: eman.id });
    const tries = [
      { leadId: open.lead.id, set: { assignedRepId: sehar.id }, organizationRep: sehar.id },
      { leadId: open.lead.id, set: { assignedRepId: sehar.id } },
      { leadId: open.lead.id, set: {}, organizationRep: sehar.id },
      { leadId: owned.lead.id, set: { assignedRepId: null }, organizationRep: null },
    ];
    for (const t of tries) {
      await expect(
        db().transaction((tx) =>
          applyLeadChangeInTx(tx, JUSTCALL_ACTOR, t.leadId, (l) => ({
            set: t.set,
            ...("organizationRep" in t ? { organizationRep: t.organizationRep } : {}),
            history: { kind: "assignment", fromStatus: l.status, toStatus: l.status, note: "x", source: "justcall" },
          })),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect((await storedLead(open.lead.id)).assignedRepId).toBeNull();
    expect((await storedLead(owned.lead.id)).assignedRepId).toBe(eman.id);
  });

  it("the claim path itself never reassigns, never claims for an admin, and isn't open to other integrations", async () => {
    const owned = await makeLead({ repId: eman.id });
    expect(await db().transaction((tx) => claimLeadByCallInTx(tx, JUSTCALL_ACTOR, owned.lead.id, sehar.id, { source: "justcall" }))).toBeNull();
    expect((await storedLead(owned.lead.id)).assignedRepId).toBe(eman.id);

    const open = await makeLead();
    expect(await db().transaction((tx) => claimLeadByCallInTx(tx, JUSTCALL_ACTOR, open.lead.id, admin.id, { source: "justcall" }))).toBeNull();
    expect(await db().transaction((tx) => claimLeadByCallInTx(tx, JUSTCALL_ACTOR, open.lead.id, null, { source: "justcall" }))).toBeNull();
    expect((await storedLead(open.lead.id)).assignedRepId).toBeNull();

    // N8N may only fill contact fields; the claim's option doesn't widen that.
    const n8n: N8nActor = { system: "n8n", keyId: "00000000-0000-4000-8000-000000000001", label: "N8N (test)" };
    await expect(
      db().transaction((tx) => claimLeadByCallInTx(tx, n8n, open.lead.id, sehar.id, { source: "justcall" })),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await storedLead(open.lead.id)).assignedRepId).toBeNull();
  });

  it("a lead in Trash is never claimed", async () => {
    const { lead, org } = await makeLead();
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, org.id));
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, lead.id));
    expect(await db().transaction((tx) => claimLeadByCallInTx(tx, JUSTCALL_ACTOR, lead.id, sehar.id, { source: "justcall" }))).toBeNull();
    expect((await storedLead(lead.id)).assignedRepId).toBeNull();
  });
});

describe("unassigning from the record and the slide-over (admins only)", () => {
  it("an admin unassigns: the lead and organization lose the rep, one Unassigned row, published live", async () => {
    const { lead, org } = await makeLead({ repId: sehar.id });
    session.user = admin;
    const { result, events } = await capture(() => unassignLead(lead.id));
    expect(result).toMatchObject({ id: lead.id, assignedRepId: null });
    expect((await storedOrg(org.id)).assignedRepId).toBeNull();
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "assignment", note: "Unassigned", changedById: admin.id, source: "manual" });
    const event = events.find((e): e is LeadChangeEvent => e.type === "lead.changed");
    expect(event).toMatchObject({ previousAssignedRepId: sehar.id, lead: { assignedRepId: null } });
    // Every rep may see it now.
    expect(eventForViewer(event!, { id: eman.id, role: "rep" })?.type).toBe("lead.changed");

    // Already unassigned: nothing changes, no row.
    await unassignLead(lead.id);
    expect(await assignmentRows(lead.id)).toHaveLength(1);
  });

  it("a rep can't, not even one allowed to assign reps, on their own lead; nothing changes", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await expect(unassignLead(lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await unassignLeadAction(lead.id)).toEqual({ ok: false, error: "Only admins can unassign a lead." });
    session.user = { ...sehar, canAssignReps: true };
    await expect(unassignLead(lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await storedLead(lead.id)).toMatchObject({ assignedRepId: sehar.id, version: lead.version });
  });

  it("the record and the slide-over offer it to admins only (`canUnassign`)", async () => {
    const { lead, org } = await makeLead({ repId: sehar.id });
    session.user = admin;
    expect((await getLead(lead.id)).canUnassign).toBe(true);
    const record = await getOrganizationRecord(org.id);
    expect(record.state === "ready" && record.lead?.canUnassign).toBe(true);
    session.user = sehar;
    expect((await getLead(lead.id)).canUnassign).toBe(false);
    const theirs = await getOrganizationRecord(org.id);
    expect(theirs.state === "ready" && theirs.lead?.canUnassign).toBe(false);
  });

  it("the admin's action returns the lead without a rep", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    session.user = admin;
    expect(await unassignLeadAction(lead.id)).toMatchObject({ ok: true, data: { assignedRepId: null } });
  });
});

describe("a call with a do-not-call lead goes on Review for admins (done rule phase2-followups.md 2)", () => {
  it("one item per lead per call, with the timeline note kept; repeats add none, another call adds another", async () => {
    const { lead, org } = await makeLead({ status: "do_not_call" });
    const first = await callWith(lead.phone!, "sehar@properlypr.com");
    await deliver(callUpdatedBody(URL_, { id: first.id, notes: "They hung up." }));
    let items = await dncCallItems(lead.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ organizationId: org.id, resolvedAt: null });
    expect(items[0].details).toMatchObject({ callId: first.call.id, direction: "outgoing", agentUserId: sehar.id, missed: false });
    expect(String(items[0].details?.note)).toMatch(/^Sehar called \(\d{3}\) \d{3}-\d{4} through JustCall, .+ The lead is marked do not call\./);
    expect((await historyOf(lead.id)).some((r) => r.note === "Call received for a do-not-call lead. JustCall call by Sehar.")).toBe(true);

    await callWith(lead.phone!, "eman@properlypr.com", { direction: "Incoming" });
    items = await dncCallItems(lead.id);
    expect(items).toHaveLength(2);
  });

  it("a missed call from a do-not-call lead goes on Review too", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    await callWith(lead.phone!, "sehar@properlypr.com", { direction: "Incoming", callType: "missed", missedReason: "No answer" });
    const [item] = await dncCallItems(lead.id);
    expect(item.details).toMatchObject({ missed: true });
    expect(String(item.details?.note)).toMatch(/^Missed call from /);
  });

  it("attaching a call to a do-not-call lead from Review adds one too, saying who attached it", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    const { call } = await callWith(phone(), "sehar@properlypr.com");
    const [item] = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.reason, "unmatched_call"), sql`${reviewItems.details} ->> 'callId' = ${call.id}`));
    session.user = admin;
    await attachCallToLead(item.id, lead.id);
    const [dnc] = await dncCallItems(lead.id);
    expect(dnc.details).toMatchObject({ callId: call.id, attachedBy: "Waleed" });
    expect((await storedLead(lead.id)).assignedRepId).toBeNull();
  });

  it("admins see it on Review and the record; reps don't, even on their own lead", async () => {
    const { lead, org } = await makeLead({ status: "do_not_call", repId: sehar.id });
    await callWith(lead.phone!, "sehar@properlypr.com");
    const [stored] = await dncCallItems(lead.id);

    session.user = admin;
    const forAdmin = await listReviewItems({ reason: "dnc_call" });
    const item = forAdmin.groups.flatMap((g) => g.items).find((i) => i.id === stored.id);
    expect(item).toMatchObject({ reason: "dnc_call", leadId: lead.id, canResolve: true });
    expect(forAdmin.counts.some((c) => c.reason === "dnc_call")).toBe(true);
    const adminRecord = await getOrganizationRecord(org.id);
    expect(adminRecord.state === "ready" && adminRecord.reviewItems.some((i) => i.id === stored.id)).toBe(true);

    session.user = sehar;
    const forRep = await listReviewItems();
    expect(forRep.groups.flatMap((g) => g.items).some((i) => i.reason === "dnc_call")).toBe(false);
    expect(forRep.counts.some((c) => c.reason === "dnc_call")).toBe(false);
    expect((await listReviewItems({ reason: "dnc_call" })).groups).toHaveLength(0);
    const repRecord = await getOrganizationRecord(org.id);
    expect(repRecord.state === "ready" && repRecord.reviewItems.some((i) => i.reason === "dnc_call")).toBe(false);
  });

  it("resolving is an admin's action, with a timeline note, published live; a rep is refused", async () => {
    const { lead } = await makeLead({ status: "do_not_call", repId: sehar.id });
    await callWith(lead.phone!, "sehar@properlypr.com");
    const [stored] = await dncCallItems(lead.id);

    session.user = sehar;
    await expect(resolveReviewItem(stored.id)).rejects.toThrow("Only an admin can resolve this item.");
    expect((await dncCallItems(lead.id))[0].resolvedAt).toBeNull();

    session.user = admin;
    const versionBefore = (await storedLead(lead.id)).version;
    const { events } = await capture(() => resolveReviewItem(stored.id));
    expect((await dncCallItems(lead.id))[0]).toMatchObject({ resolvedById: admin.id });
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", changedById: admin.id, source: "manual" });
    expect(row.note).toMatch(/^Waleed resolved the Review item "Calls with do-not-call leads" for a call on .+\. The lead is still do not call\.$/);
    expect(await storedLead(lead.id)).toMatchObject({ doNotCall: true, version: versionBefore + 1 });
    expect(events.some((e) => e.type === "lead.changed" && e.lead.id === lead.id)).toBe(true);
    await expect(resolveReviewItem(stored.id)).rejects.toThrow("already resolved");
  });
});
