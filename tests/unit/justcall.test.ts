import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, justcallWebhookEvents, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import {
  DEFAULT_DISPOSITION_MAP,
  listedDispositions,
  normalizeDisposition,
  statusForDisposition,
} from "@/lib/justcall-dispositions";
import type { LeadStatus } from "@/lib/status-values";
import { ForbiddenError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import {
  handleJustCallWebhook,
  justCallSignature,
  parseJustCallTimestamp,
  readCallFacts,
  resetJustCallWarnings,
  verifyJustCallSignature,
  type WebhookLog,
} from "@/server/justcall";
import { applyLeadChangeInTx, JUSTCALL_ACTOR } from "@/server/leads";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { trashOrganization } from "@/server/trash";
import { toEnvelope } from "@/server/events-postgres";
import { rehydrateEvent } from "@/server/live-transport";
import { setupTestDb } from "../helpers/db";
import { callCompletedBody, callUpdatedBody, justCallHeaders, justCallTimestamp, signJustCall } from "../helpers/justcall";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.1: the JustCall webhook. Signature checks, then both events end to
 * end against a seeded in-memory database: the call is stored, matched to a
 * lead by phone, the disposition changes the status with a timeline row and a
 * live event (source "justcall"); calls with no lead or several become Review
 * items for admins and the agent's rep; do-not-call stays sticky; replays do
 * nothing twice.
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
const SECRET = "test-justcall-api-secret";
const URL_ = "https://crm.example.test/api/justcall/webhook";
const ENV = { JUSTCALL_WEBHOOK_SECRET: SECRET, JUSTCALL_WEBHOOK_URL: URL_ };

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;
let callIds = 900_000;

function quietLog(): WebhookLog & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}

/** A fresh ten-digit number nobody in the seed has. */
function phone(): string {
  n++;
  return `312777${String(n).padStart(4, "0")}`;
}

function nextCallId(): number {
  return ++callIds;
}

async function makeLead(values: { phone?: string | null; repId?: string | null; status?: LeadStatus; doNotCall?: boolean } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Justcallunit ${phone()}`, assignedRepId: values.repId ?? null })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      phone: values.phone === undefined ? phone() : values.phone,
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead };
}

function headersOf(record: Record<string, string>) {
  return new Headers(record);
}

/** Posts a body as JustCall would, signed, through the same function the route uses. */
async function deliver(
  body: { type: string } & Record<string, unknown>,
  options: { at?: Date; now?: Date; signWith?: string; headers?: Record<string, string>; env?: Record<string, string> } = {},
) {
  const log = quietLog();
  const headers = options.headers ?? justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_, at: options.at, signWith: options.signWith });
  const response = await handleJustCallWebhook(
    { body: JSON.stringify(body), headers: headersOf(headers) },
    { env: options.env ?? ENV, now: options.now ?? options.at ?? new Date(), db: async () => db(), log },
  );
  return { ...response, log };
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

async function storedCall(justcallCallId: number, source = "justcall") {
  const [row] = await db()
    .select()
    .from(calls)
    .where(and(eq(calls.source, source), eq(calls.justcallCallId, String(justcallCallId))));
  return row;
}

async function reviewFor(justcallCallId: number) {
  return db()
    .select()
    .from(reviewItems)
    .where(sql`${reviewItems.details} ->> 'justcallCallId' = ${String(justcallCallId)}`);
}

async function count(table: typeof calls | typeof justcallWebhookEvents | typeof reviewItems) {
  const [row] = await db().select({ n: sql<number>`count(*)::int` }).from(table);
  return row.n;
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = null;
  resetJustCallWarnings();
});

// --- Signature -----------------------------------------------------------------

describe("JustCall's signature scheme", () => {
  // The worked example on https://developer.justcall.io/docs/dynamic-webhook-signatures.
  const DOCS = {
    secret: "ea39089c40790e9dc7a080ec95e849b8fa0fa5fb",
    url: "https://webhook.site/3bcea770-370a-4b09-8b66-426f687e08a4",
    type: "call.completed",
    timestamp: "2024-03-21 17:08:22",
    signature: "56761bae5b27a784a3ddd2af828bc5def7176bc0a8650199b04c737bd39bbecf",
  };

  it("the test helper reproduces the docs' example signature", () => {
    expect(signJustCall(DOCS.secret, DOCS.url, DOCS.type, DOCS.timestamp)).toBe(DOCS.signature);
  });

  it("the server reproduces the docs' example signature and accepts it at that time", () => {
    expect(justCallSignature(DOCS.secret, DOCS.url, DOCS.type, DOCS.timestamp)).toBe(DOCS.signature);
    const check = verifyJustCallSignature({
      secret: DOCS.secret,
      webhookUrl: DOCS.url,
      type: DOCS.type,
      headers: headersOf({
        "x-justcall-signature": DOCS.signature,
        "x-justcall-signature-version": "v1",
        "x-justcall-request-timestamp": DOCS.timestamp,
      }),
      now: new Date("2024-03-21T17:09:00Z"),
    });
    expect(check).toEqual({ ok: true, eventAt: new Date("2024-03-21T17:08:22Z") });
  });

  it("refuses a missing, wrong, stale or future signature, and an unknown version", () => {
    const now = new Date("2026-12-19T15:00:00Z");
    const verify = (headers: Record<string, string>) =>
      verifyJustCallSignature({ secret: SECRET, webhookUrl: URL_, type: "call.updated", headers: headersOf(headers), now });
    const good = justCallHeaders("call.updated", { secret: SECRET, webhookUrl: URL_, at: now });
    expect(verify(good)).toEqual({ ok: true, eventAt: now });
    expect(verify({})).toEqual({ ok: false, reason: "missing" });
    expect(verify({ ...good, "x-justcall-signature": "" })).toEqual({ ok: false, reason: "missing" });
    expect(verify(justCallHeaders("call.updated", { secret: SECRET, webhookUrl: URL_, at: now, signWith: "wrong" }))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    // Signed for another event type or another URL.
    expect(verify(justCallHeaders("call.completed", { secret: SECRET, webhookUrl: URL_, at: now }))).toEqual({ ok: false, reason: "mismatch" });
    expect(verify(justCallHeaders("call.updated", { secret: SECRET, webhookUrl: `${URL_}x`, at: now }))).toEqual({ ok: false, reason: "mismatch" });
    expect(verify({ ...good, "x-justcall-signature": "zz" })).toEqual({ ok: false, reason: "mismatch" });
    const old = new Date(now.getTime() - 6 * 60_000);
    expect(verify(justCallHeaders("call.updated", { secret: SECRET, webhookUrl: URL_, at: old }))).toEqual({ ok: false, reason: "stale" });
    const ahead = new Date(now.getTime() + 6 * 60_000);
    expect(verify(justCallHeaders("call.updated", { secret: SECRET, webhookUrl: URL_, at: ahead }))).toEqual({ ok: false, reason: "stale" });
    const fourMinutes = new Date(now.getTime() - 4 * 60_000);
    expect(verify(justCallHeaders("call.updated", { secret: SECRET, webhookUrl: URL_, at: fourMinutes })).ok).toBe(true);
    expect(verify({ ...good, "x-justcall-signature-version": "v2" })).toEqual({ ok: false, reason: "version" });
    expect(verify({ ...good, "x-justcall-request-timestamp": "yesterday" })).toEqual({ ok: false, reason: "timestamp" });
  });

  it("reads the timestamp as JustCall's sample format (UTC) or Unix time", () => {
    expect(parseJustCallTimestamp("2024-03-21 17:08:22")?.toISOString()).toBe("2024-03-21T17:08:22.000Z");
    expect(parseJustCallTimestamp("2024-03-21T17:08:22Z")?.toISOString()).toBe("2024-03-21T17:08:22.000Z");
    expect(parseJustCallTimestamp("2024-03-21 22:38:22+0530")?.toISOString()).toBe("2024-03-21T17:08:22.000Z");
    expect(parseJustCallTimestamp("1711040902")?.toISOString()).toBe("2024-03-21T17:08:22.000Z");
    expect(parseJustCallTimestamp("1711040902000")?.toISOString()).toBe("2024-03-21T17:08:22.000Z");
    expect(parseJustCallTimestamp("")).toBeNull();
    expect(parseJustCallTimestamp("21/03/2024")).toBeNull();
  });
});

describe("the webhook request (no session: signed deliveries only)", () => {
  it("answers 503, and logs once, while JUSTCALL_WEBHOOK_SECRET isn't set", async () => {
    const body = callUpdatedBody(URL_, { id: nextCallId(), disposition: "Interested" });
    const log = quietLog();
    for (let i = 0; i < 2; i++) {
      const response = await handleJustCallWebhook(
        { body: JSON.stringify(body), headers: headersOf(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_ })) },
        { env: { JUSTCALL_WEBHOOK_SECRET: "  " }, db: async () => db(), log },
      );
      expect(response.status).toBe(503);
    }
    expect(log.lines.filter((l) => l.includes("JUSTCALL_WEBHOOK_SECRET"))).toHaveLength(1);
  });

  it("refuses unsigned, wrongly signed and stale events with 401 and writes nothing", async () => {
    const { lead } = await makeLead();
    const before = { calls: await count(calls), events: await count(justcallWebhookEvents), reviews: await count(reviewItems) };
    const body = callCompletedBody(URL_, { id: nextCallId(), contactNumber: `1${lead.phone}`, disposition: "Interested" });

    expect((await deliver(body, { headers: { "content-type": "application/json" } })).status).toBe(401);
    expect((await deliver(body, { signWith: "not-the-secret" })).status).toBe(401);
    const stale = await deliver(body, { at: new Date(Date.now() - 10 * 60_000), now: new Date() });
    expect(stale.status).toBe(401);
    expect(stale.log.lines.join("\n")).toMatch(/s from this server's clock/);

    expect({ calls: await count(calls), events: await count(justcallWebhookEvents), reviews: await count(reviewItems) }).toEqual(before);
    expect((await storedLead(lead.id)).status).toBe("new");
    expect(await historyOf(lead.id)).toHaveLength(0);
  });

  it("refuses a body that isn't a JustCall event with 400", async () => {
    const response = await handleJustCallWebhook(
      { body: "not json", headers: headersOf({}) },
      { env: ENV, db: async () => db(), log: quietLog() },
    );
    expect(response.status).toBe(400);
    const noType = await handleJustCallWebhook(
      { body: JSON.stringify({ data: {} }), headers: headersOf({}) },
      { env: ENV, db: async () => db(), log: quietLog() },
    );
    expect(noType.status).toBe(400);
  });

  it("answers JustCall's URL validation request with 200 and processes nothing", async () => {
    const before = { calls: await count(calls), events: await count(justcallWebhookEvents) };
    const validation = { webhook_url: URL_, type: "call.completed" };
    // As the docs describe it: with valid headers.
    expect((await deliver(validation)).status).toBe(200);
    // Without any signature (in case JustCall sends it unsigned): still nothing to do.
    const unsigned = await deliver(validation, { headers: {} });
    expect(unsigned.status).toBe(200);
    expect(unsigned.body).toEqual({ ok: true, validation: true });
    // A wrong signature is still refused.
    expect((await deliver(validation, { signWith: "nope" })).status).toBe(401);
    expect({ calls: await count(calls), events: await count(justcallWebhookEvents) }).toEqual(before);
  });

  it("records event types it doesn't act on as ignored and answers 200", async () => {
    const body = { request_id: `req-${nextCallId()}`, webhook_url: URL_, type: "call.ai_voice_agent", data: { id: 1 } };
    const response = await deliver(body);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, outcome: "ignored" });
    const [event] = await db().select().from(justcallWebhookEvents).where(eq(justcallWebhookEvents.requestId, body.request_id));
    expect(event.outcome).toBe("ignored");
    // Names of built-in object properties are just unknown types too.
    for (const type of ["constructor", "__proto__", "toString"]) {
      const odd = await deliver({ request_id: `req-${type}-${nextCallId()}`, webhook_url: URL_, type, data: { id: 2 } });
      expect(odd.status).toBe(200);
      expect(odd.body).toMatchObject({ outcome: "ignored" });
    }
  });
});

// --- Both events, end to end ------------------------------------------------------

describe("call completed, then call updated with a disposition", () => {
  it("stores the call, matches the lead by phone, changes its status, writes history and publishes it live as JustCall", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const id = nextCallId();
    const at = new Date();

    const completed = await deliver(
      callCompletedBody(URL_, { id, contactNumber: `+1 ${lead.phone}`, agentEmail: "Sehar@ProperlyPR.com", agentName: "Sehar K", duration: 95 }),
      { at },
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({ ok: true, duplicate: false, outcome: "processed" });

    const call = await storedCall(id);
    expect(call).toMatchObject({
      direction: "outgoing",
      contactPhone: lead.phone,
      justcallNumber: "12135660100",
      agentEmail: "sehar@properlypr.com",
      agentUserId: sehar.id,
      matchStatus: "matched",
      leadId: lead.id,
      durationSeconds: 95,
      disposition: null,
      recordingUrl: expect.stringContaining("recsid=RE0001"),
    });
    expect(call.startedAt?.toISOString()).toBe("2026-12-19T14:34:13.000Z");
    expect(call.endedAt?.toISOString()).toBe("2026-12-19T14:35:48.000Z");
    expect(call.rawPayload).toHaveProperty(["call.completed", "id"], id);
    // No disposition yet: the lead is as it was.
    expect((await storedLead(lead.id)).status).toBe("new");

    const { result: updated, events } = await capture(() =>
      deliver(callUpdatedBody(URL_, { id, disposition: "Interested", notes: "Wants the case studies." }), { at }),
    );
    expect(updated.status).toBe(200);

    const after = await storedLead(lead.id);
    expect(after.status).toBe("interested");
    expect(after.version).toBe(lead.version + 1);
    expect(after.assignedRepId).toBe(sehar.id);

    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({
      kind: "status_change",
      fromStatus: "new",
      toStatus: "interested",
      source: "justcall",
      changedById: null,
      marksDoNotCall: false,
    });
    expect(row.note).toBe("JustCall disposition 'Interested' set by Sehar.\nCall notes: Wants the case studies.");

    expect(events).toHaveLength(1);
    const event = events[0] as LeadChangeEvent;
    expect(event.type).toBe("lead.changed");
    expect(event.lead).toMatchObject({ id: lead.id, status: "interested", version: lead.version + 1 });
    expect(event.change).toMatchObject({ id: row.id, kind: "status_change", toStatus: "interested", source: "justcall", actorName: null });
    // Delivered to whoever may see the lead, as a manual change is.
    expect(eventForViewer(event, admin)?.type).toBe("lead.changed");
    expect(eventForViewer(event, sehar)?.type).toBe("lead.changed");
    expect(eventForViewer(event, eman)).toBeNull();
    // Another server instance rebuilds the same event from its envelope (unit 1.10 transport).
    const rebuilt = await rehydrateEvent(db(), toEnvelope(event, "another-instance"));
    expect(rebuilt).toEqual(event);

    const stored = await storedCall(id);
    expect(stored).toMatchObject({ disposition: "Interested", notes: "Wants the case studies.", handledDisposition: "Interested" });
    expect(stored.rawPayload).toHaveProperty(["call.updated", "id"], id);
  });

  it("applies a disposition that arrives before the call-completed event once the number is known", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    const at = new Date();
    await deliver(callUpdatedBody(URL_, { id, disposition: "Meeting booked" }), { at });
    expect(await storedCall(id)).toMatchObject({ matchStatus: "pending", disposition: "Meeting booked", leadId: null });
    expect((await storedLead(lead.id)).status).toBe("new");

    // The completed event carries no disposition; it must not wipe the one already stored.
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }), { at: new Date(at.getTime() + 1000) });
    expect((await storedLead(lead.id)).status).toBe("meeting_booked");
    expect(await storedCall(id)).toMatchObject({ matchStatus: "matched", leadId: lead.id, disposition: "Meeting booked" });
  });

  it("keeps the newest disposition when JustCall delivers an older update late", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    const t = Date.now();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }), { at: new Date(t - 3000) });
    await deliver(callUpdatedBody(URL_, { id, disposition: "Voicemail" }), { at: new Date(t) });
    await deliver(callUpdatedBody(URL_, { id, disposition: "No answer" }), { at: new Date(t - 1000), now: new Date(t) });
    expect((await storedLead(lead.id)).status).toBe("voicemail");
    expect((await storedCall(id)).disposition).toBe("Voicemail");
  });

  it("handles Sales Dialer events the same way", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    const completed = {
      request_id: `sd-${id}-c`,
      webhook_url: URL_,
      type: "sd.call_completed",
      data: {
        campaign: { id: 20243, name: "Campaign", type: "PowerDial" },
        call_id: id,
        call_sid: `CA${id}`,
        contact_number: `1${lead.phone}`,
        sales_dialer_number: "12135660199",
        agent_email: "eman@properlypr.com",
        agent_name: "Eman",
        call_date: "2026-12-19",
        call_time: "15:00:00",
        call_info: { direction: "Outgoing", type: "Outgoing human answered", duration: 40, disposition: "", notes: "", recording: "https://example.test/r.mp3" },
      },
    };
    const updated = {
      request_id: `sd-${id}-u`,
      webhook_url: URL_,
      type: "sd.call_updated",
      data: { campaign: { id: 20243 }, call_id: id, call_info: { disposition: "Not interested", notes: "Has a provider." } },
    };
    expect((await deliver(completed)).status).toBe(200);
    expect((await deliver(updated)).status).toBe(200);
    expect(await storedCall(id, "sales_dialer")).toMatchObject({
      justcallNumber: "12135660199",
      agentUserId: eman.id,
      durationSeconds: 40,
      leadId: lead.id,
      disposition: "Not interested",
    });
    // A JustCall call with the same number is a different call.
    expect(await storedCall(id, "justcall")).toBeUndefined();
    // Not interested goes on to Nurture (unit 3.7a, done rule follow-up 1).
    expect((await storedLead(lead.id)).status).toBe("nurture");
  });

  it("keeps an unmapped disposition on the call and only notes it on the timeline", async () => {
    const { lead } = await makeLead({ status: "voicemail" });
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    const { events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: "Sales: Lead" })));
    expect((await storedLead(lead.id)).status).toBe("voicemail");
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", source: "justcall", fromStatus: "voicemail", toStatus: "voicemail" });
    expect(row.note).toBe("JustCall disposition 'Sales: Lead' is not mapped to a status.");
    expect((await storedCall(id)).disposition).toBe("Sales: Lead");
    expect(events).toHaveLength(1);
  });

  it("adds later notes as a timeline note, once", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    await deliver(callUpdatedBody(URL_, { id, disposition: "Busy" }));
    await deliver(callUpdatedBody(URL_, { id, notes: "Call back after 3." }));
    await deliver(callUpdatedBody(URL_, { id, notes: "Call back after 3." }));
    const rows = await historyOf(lead.id);
    expect(rows.map((r) => r.kind)).toEqual(["note", "status_change"]);
    expect(rows[0].note).toBe("JustCall call notes (Agent Smith): Call back after 3.");
    expect((await storedLead(lead.id)).status).toBe("not_connected");
  });
});

// --- Idempotency -----------------------------------------------------------------

describe("replays", () => {
  it("answers a repeated delivery (same request id) with 200 and does nothing again", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    const body = callUpdatedBody(URL_, { id, disposition: "Interested", requestId: `replay-${id}` });
    const first = await deliver(body);
    const { result: second, events } = await capture(() => deliver(body));
    expect(first.body).toMatchObject({ duplicate: false });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, duplicate: true, outcome: "duplicate" });
    expect(events).toHaveLength(0);
    expect((await historyOf(lead.id)).filter((r) => r.kind === "status_change")).toHaveLength(1);
    expect((await storedLead(lead.id)).version).toBe(lead.version + 1);
  });

  it("never applies the same disposition twice, even under a new request id, so a rep's later change stands", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    await deliver(callUpdatedBody(URL_, { id, disposition: "Interested" }));
    // The rep changes the status by hand afterwards (decisions.md: "the rep can then confirm it or change it").
    await db().update(leads).set({ status: "requested_more_info" }).where(eq(leads.id, lead.id));
    await deliver(callUpdatedBody(URL_, { id, disposition: "interested", notes: "" }));
    expect((await storedLead(lead.id)).status).toBe("requested_more_info");
    expect((await historyOf(lead.id)).filter((r) => r.kind === "status_change")).toHaveLength(1);
  });

  it("doesn't add a second Review item when the call-completed event is delivered again under a new request id", async () => {
    const id = nextCallId();
    const number = phone();
    await deliver(callCompletedBody(URL_, { id, contactNumber: number }));
    await deliver(callCompletedBody(URL_, { id, contactNumber: number }));
    expect(await reviewFor(id)).toHaveLength(1);
    const events = await db().select().from(justcallWebhookEvents).where(eq(justcallWebhookEvents.justcallCallId, String(id)));
    expect(events).toHaveLength(2);
  });
});

// --- Do not call -----------------------------------------------------------------

describe("do not call", () => {
  it("a do-not-call disposition sets the status and the sticky flag, marked as JustCall's", async () => {
    const { lead } = await makeLead();
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    await deliver(callUpdatedBody(URL_, { id, disposition: "DNC" }));
    const after = await storedLead(lead.id);
    expect(after).toMatchObject({ status: "do_not_call", doNotCall: true });
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "status_change", toStatus: "do_not_call", marksDoNotCall: true, source: "justcall" });
  });

  it("a call to a do-not-call lead is recorded and noted, applies its disposition, and the flag stays", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    const id = nextCallId();
    const { events } = await capture(async () => {
      await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone!, agentEmail: "sehar@properlypr.com" }));
      await deliver(callUpdatedBody(URL_, { id, disposition: "Interested" }));
    });
    expect(await storedCall(id)).toMatchObject({ leadId: lead.id, matchStatus: "matched" });
    const after = await storedLead(lead.id);
    expect(after.status).toBe("interested");
    expect(after.doNotCall).toBe(true);
    const rows = await historyOf(lead.id);
    expect(rows.map((r) => [r.kind, r.marksDoNotCall])).toEqual([
      ["status_change", false],
      ["note", false],
    ]);
    expect(rows[1].note).toBe("Call received for a do-not-call lead. JustCall call by Sehar.");
    expect(events).toHaveLength(2);
    expect((events[1] as LeadChangeEvent).lead.doNotCall).toBe(true);
    // Unit 2.11 (done rule phase2-followups.md 2): it also goes on Review, once, for admins.
    const items = await reviewFor(id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: "dnc_call", leadId: lead.id, resolvedAt: null });
    // A do-not-call lead is never claimed, though Sehar is a rep and it has no rep.
    expect(after.assignedRepId).toBeNull();
  });

  it("nothing from JustCall can clear the flag: not a disposition, and not the clear option", async () => {
    const { lead } = await makeLead({ status: "not_interested", doNotCall: true });
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    for (const disposition of ["Interested", "No answer", "Meeting booked"]) {
      await deliver(callUpdatedBody(URL_, { id, disposition }));
      expect(await storedLead(lead.id)).toMatchObject({ doNotCall: true });
    }
    await expect(
      db().transaction((tx) =>
        applyLeadChangeInTx(tx, JUSTCALL_ACTOR, lead.id, (l) => ({
          set: { doNotCall: false, status: "new" },
          history: { kind: "dnc_cleared", fromStatus: l.status, toStatus: "new", note: "x", source: "justcall" },
        }), { clearDoNotCall: true }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // Even a change that tries to set the flag false without the option keeps it.
    await db().transaction((tx) =>
      applyLeadChangeInTx(tx, JUSTCALL_ACTOR, lead.id, (l) => ({
        set: { doNotCall: false },
        history: { kind: "note", fromStatus: l.status, toStatus: l.status, note: "x", source: "justcall" },
      })),
    );
    expect((await storedLead(lead.id)).doNotCall).toBe(true);
  });
});

// --- No lead, several leads ----------------------------------------------------

describe("calls that match no lead or several (listed, never dropped)", () => {
  it("a call whose number matches no lead is stored and listed for admins and the agent's rep, not other reps", async () => {
    const id = nextCallId();
    const number = phone();
    await deliver(callCompletedBody(URL_, { id, contactNumber: `1${number}`, agentEmail: "sehar@properlypr.com", direction: "Incoming" }));
    await deliver(callUpdatedBody(URL_, { id, disposition: "Interested" }));

    expect(await storedCall(id)).toMatchObject({ matchStatus: "unmatched", leadId: null, contactPhone: number, disposition: "Interested" });
    const [item] = await reviewFor(id);
    expect(item).toMatchObject({ reason: "unmatched_call", leadId: null, organizationId: null, resolvedAt: null });
    expect(item.details).toMatchObject({
      phone: number,
      agentEmail: "sehar@properlypr.com",
      agentUserId: sehar.id,
      direction: "incoming",
      at: "2026-12-19T14:34:13.000Z",
    });
    expect(String(item.details?.note)).toMatch(/^Call from \(312\) 777-\d{4} by Sehar, Dec 19, 2026, 9:34 AM ET\. No lead has this number\.$/);

    const visible = async (user: typeof admin) => {
      session.user = user;
      const { groups } = await listReviewItems({ reason: "unmatched_call" });
      return groups.flatMap((g) => g.items).find((i) => i.id === item.id);
    };
    expect(await visible(admin)).toMatchObject({ reason: "unmatched_call", canResolve: true });
    expect(await visible(sehar)).toMatchObject({ reason: "unmatched_call", canResolve: true });
    expect(await visible(eman)).toBeUndefined();

    session.user = eman;
    await expect(resolveReviewItem(item.id)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = sehar;
    await expect(resolveReviewItem(item.id)).resolves.toEqual({ id: item.id });
  });

  it("an unknown agent's call is still stored; its Review item is for admins only", async () => {
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: phone(), agentEmail: "freelancer@gmail.com", agentName: "Free Lancer" }));
    expect(await storedCall(id)).toMatchObject({ agentEmail: "freelancer@gmail.com", agentUserId: null, matchStatus: "unmatched" });
    const [item] = await reviewFor(id);
    expect(item.details).toMatchObject({ agentUserId: null, agentName: "Free Lancer" });
    for (const [user, sees] of [[admin, true], [sehar, false], [eman, false]] as const) {
      session.user = user;
      const { groups } = await listReviewItems({});
      expect(groups.flatMap((g) => g.items).some((i) => i.id === item.id)).toBe(sees);
    }
  });

  it("an unknown agent on a matched lead still changes its status", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone!, agentEmail: "someone@elsewhere.com" }));
    await deliver(callUpdatedBody(URL_, { id, disposition: "Left VM" }));
    expect(await storedLead(lead.id)).toMatchObject({ status: "voicemail", assignedRepId: eman.id });
    const own = (await historyOf(lead.id)).filter((r) => !r.kind.startsWith("track_"));
    expect(own[0].note).toBe("JustCall disposition 'Left VM' set by Agent Smith.");
  });

  it("a number on several leads is listed with the candidates (ids for admins, a count for the rep) and changes none", async () => {
    const shared = phone();
    const a = await makeLead({ phone: shared, repId: sehar.id });
    const b = await makeLead({ phone: shared, repId: eman.id });
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: shared, agentEmail: "sehar@properlypr.com" }));
    await deliver(callUpdatedBody(URL_, { id, disposition: "Interested" }));

    expect(await storedCall(id)).toMatchObject({ matchStatus: "multiple", leadId: null });
    expect((await storedLead(a.lead.id)).status).toBe("new");
    expect((await storedLead(b.lead.id)).status).toBe("new");
    const [item] = await reviewFor(id);
    expect(item.reason).toBe("multi_match_call");
    expect(item.details).toMatchObject({ candidateCount: 2, candidateLeadIds: [a.lead.id, b.lead.id] });
    expect(String(item.details?.note)).toMatch(/2 leads have this number\.$/);

    session.user = admin;
    const forAdmin = (await listReviewItems({ reason: "multi_match_call" })).groups[0].items.find((i) => i.id === item.id);
    expect(forAdmin?.details.candidateLeadIds).toEqual([a.lead.id, b.lead.id]);
    session.user = sehar;
    const forRep = (await listReviewItems({ reason: "multi_match_call" })).groups[0].items.find((i) => i.id === item.id);
    expect(forRep?.details).toMatchObject({ candidateLeadIds: [], candidateCount: 2 });
    session.user = eman;
    expect((await listReviewItems({ reason: "multi_match_call" })).groups.flatMap((g) => g.items).some((i) => i.id === item.id)).toBe(false);
  });

  it("leaves leads in Trash out of matching", async () => {
    const shared = phone();
    const kept = await makeLead({ phone: shared });
    const trashed = await makeLead({ phone: shared });
    session.user = admin;
    await trashOrganization(trashed.org.id);
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: shared }));
    expect(await storedCall(id)).toMatchObject({ matchStatus: "matched", leadId: kept.lead.id });

    const onlyTrashed = await makeLead();
    await trashOrganization(onlyTrashed.org.id);
    const other = nextCallId();
    await deliver(callCompletedBody(URL_, { id: other, contactNumber: onlyTrashed.lead.phone! }));
    expect(await storedCall(other)).toMatchObject({ matchStatus: "unmatched", leadId: null });
    expect(await reviewFor(other)).toHaveLength(1);
  });

  it("leaves a matched lead alone if it went to Trash before the disposition arrived", async () => {
    const { lead, org } = await makeLead();
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: lead.phone! }));
    session.user = admin;
    await trashOrganization(org.id);
    const response = await deliver(callUpdatedBody(URL_, { id, disposition: "Interested" }));
    expect(response.status).toBe(200);
    expect(response.body.detail).toMatch(/in Trash/);
    expect((await storedLead(lead.id)).status).toBe("new");
  });
});

// --- Pure parts -----------------------------------------------------------------

describe("reading JustCall's payloads", () => {
  it("takes disposition and notes from an update only when they are in it", () => {
    expect(readCallFacts("justcall", "updated", { id: 5, call_info: { rating: "5" } })).toEqual({ callId: "5", callSid: null });
    expect(readCallFacts("justcall", "updated", { id: 5, call_info: { disposition: "", notes: "x" } })).toMatchObject({
      disposition: null,
      notes: "x",
    });
    // A completed event's empty disposition says nothing.
    const completed = readCallFacts("justcall", "completed", callCompletedBody(URL_, { id: 6, contactNumber: "16095200900" }).data);
    expect(completed).not.toHaveProperty("disposition");
    expect(completed).toMatchObject({ callId: "6", contactNumber: "16095200900", direction: "outgoing", durationSeconds: 633 });
  });
});

describe("the disposition mapping", () => {
  it.each([
    ["interested", "interested"],
    ["Meeting booked", "meeting_booked"],
    ["meeting scheduled", "meeting_booked"],
    ["Appointment set", "meeting_booked"],
    ["demo booked", "meeting_booked"],
    ["Requested more info", "requested_more_info"],
    ["send info", "requested_more_info"],
    ["more info", "requested_more_info"],
    ["email requested", "email_requested"],
    ["send email", "email_requested"],
    ["Email", "email_requested"],
    ["Not interested", "not_interested"],
    ["no interest", "not_interested"],
    ["declined", "not_interested"],
    ["No answer", "no_answer"],
    ["no-answer", "no_answer"],
    ["Unanswered", "no_answer"],
    ["missed", "no_answer"],
    ["busy", "not_connected"],
    ["Wrong number", "not_connected"],
    ["not connected", "not_connected"],
    ["failed", "not_connected"],
    ["disconnected", "not_connected"],
    ["invalid number", "not_connected"],
    ["Voicemail", "voicemail"],
    ["left voicemail", "voicemail"],
    ["Left VM", "voicemail"],
    ["vm", "voicemail"],
    ["Do not call", "do_not_call"],
    ["DNC", "do_not_call"],
    ["Don't call", "do_not_call"],
    ["remove", "do_not_call"],
    ["do not contact", "do_not_call"],
  ])("%j sets %s", (text, status) => {
    expect(statusForDisposition(text)).toBe(status);
  });

  it("ignores case, spaces and punctuation, and leaves anything else unmapped", () => {
    expect(normalizeDisposition(" Don't-Call! ")).toBe("dontcall");
    expect(statusForDisposition("NO  ANSWER")).toBe("no_answer");
    expect(statusForDisposition("Sales: Lead")).toBeNull();
    expect(statusForDisposition("")).toBeNull();
    expect(statusForDisposition(null)).toBeNull();
    expect(statusForDisposition("constructor")).toBeNull();
  });

  it("lists no disposition twice (unit 2.3b: team codes and aliases together)", () => {
    const seen = new Set<string>();
    for (const { text } of listedDispositions()) {
      const key = normalizeDisposition(text);
      expect(seen.has(key), `${text} is listed twice`).toBe(false);
      seen.add(key);
    }
    // Every listed disposition that sets a status is in the status map; "Call" (note only) isn't.
    const withStatus = listedDispositions().filter((d) => d.status !== null);
    expect(Object.keys(DEFAULT_DISPOSITION_MAP).length).toBe(withStatus.length);
  });
});

describe("unit 2.1 sends, dials and exports nothing", () => {
  it("the webhook module has no outbound calls (no fetch, no HTTP client, no messaging)", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/server/justcall.ts", "utf8");
    expect(source).not.toMatch(/\bfetch\(|from "node:https?"|axios|nodemailer|twilio|messaging/i);
    expect(justCallTimestamp(new Date("2026-12-19T15:00:00.123Z"))).toBe("2026-12-19 15:00:00");
  });
});
