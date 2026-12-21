import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, justcallWebhookEvents, leads, organizations, reviewItems, users, type User } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import {
  EMPTY_CALL_QUERY,
  NO_DISPOSITION,
  UNKNOWN_AGENT,
  callQueryToParams,
  formatCallOffset,
  parseCallQuery,
  speakerLabel,
  type CallQuery,
} from "@/lib/calls";
import { parseCsv } from "@/lib/csv";
import { CALL_CSV_COLUMNS, LEAD_CALLS_LIMIT, exportCallsCsv, listCallDispositions, listCalls, listLeadCalls } from "@/server/calls";
import { NotFoundError } from "@/server/errors";
import { decodeEnvelope, encodeEnvelope, toEnvelope } from "@/server/events-postgres";
import { eventForViewer, subscribeToEvents, type CallChangedEvent, type WorkspaceEvent } from "@/server/events";
import { handleJustCallWebhook, readAiReport } from "@/server/justcall";
import { rehydrateEvent } from "@/server/live-transport";
import { setupTestDb } from "../helpers/db";
import { callAiReportBody, callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail } from "../helpers/session";

/**
 * Unit 2.3: JustCall's AI reports, the Calls section and a lead's Calls panel.
 *
 * Calls arrive through the real webhook function (signed like JustCall's)
 * against a seeded in-memory database, and every server function runs through
 * the REAL requireUser() in src/server/auth.ts: only Auth.js's cookie
 * decryption is replaced (the session names a user id), so the admin, two reps
 * and a pending user are each decided by their row in `users`.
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
const SECRET = "calls-test-secret";
const URL_ = "https://crm.example.test/api/justcall/webhook";
const ENV = { JUSTCALL_WEBHOOK_SECRET: SECRET, JUSTCALL_WEBHOOK_URL: URL_ };
const RECORDING = "https://callingservice.justcall.io/api/create_s3presigned_url.php?recsid=RE0001";

type Person = Awaited<ReturnType<typeof userByEmail>>;
let admin: Person;
let sehar: Person;
let eman: Person;
let pending: User;
let n = 0;
let callIds = 800_000;

function as(user: { id: string } | null) {
  session.userId = user?.id ?? null;
}

/** A fresh ten-digit number nobody in the seed has. */
function phone(): string {
  n++;
  return `313777${String(n).padStart(4, "0")}`;
}

async function makeLead(values: { phone?: string; repId?: string | null; doNotCall?: boolean; name?: string; person?: string } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: values.name ?? `Calls org ${String.fromCharCode(97 + (n % 26))}${++n}`, assignedRepId: values.repId ?? null })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      phone: values.phone ?? phone(),
      personName: values.person ?? null,
      status: values.doNotCall ? "do_not_call" : "new",
      doNotCall: values.doNotCall ?? false,
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead };
}

async function deliver(body: { type: string } & Record<string, unknown>, at?: Date) {
  const response = await handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_, at })) },
    { env: ENV, db: async () => db(), log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  return response;
}

async function callRow(justcallId: number, source: "justcall" | "sales_dialer" = "justcall") {
  const [row] = await db()
    .select()
    .from(calls)
    .where(and(eq(calls.source, source), eq(calls.justcallCallId, String(justcallId))));
  return row;
}

/** A completed call (and a disposition, if given) by `agentEmail` to `number`. */
async function callIn(options: {
  number?: string;
  agentEmail?: string;
  disposition?: string;
  notes?: string;
  recording?: string;
  date?: string;
  time?: string;
}) {
  const id = ++callIds;
  const number = options.number ?? phone();
  const completed = await deliver(
    callCompletedBody(URL_, {
      id,
      contactNumber: `1${number}`,
      agentEmail: options.agentEmail ?? "sehar@properlypr.com",
      recording: options.recording,
      date: options.date,
      time: options.time,
    }),
  );
  expect(completed.status).toBe(200);
  if (options.disposition !== undefined || options.notes !== undefined) {
    expect((await deliver(callUpdatedBody(URL_, { id, disposition: options.disposition, notes: options.notes }))).status).toBe(200);
  }
  return { justcallId: id, number, call: await callRow(id) };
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

function query(values: Partial<CallQuery>): CallQuery {
  return { ...EMPTY_CALL_QUERY, ...values };
}

/** The call's row on Calls as `user` sees it when searching its number, or undefined. */
async function rowAs(user: { id: string }, callId: string, number: string) {
  as(user);
  const page = await listCalls(query({ q: number }));
  return page.rows.find((r) => r.id === callId);
}

async function idsAs(user: { id: string }, q: Partial<CallQuery>): Promise<string[]> {
  as(user);
  return (await listCalls(query(q))).rows.map((r) => r.id);
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  [pending] = await db()
    .insert(users)
    .values({ email: "waiting.calls@properlypr.com", name: "Waiting", role: "rep", status: "pending" })
    .returning();
});

beforeEach(() => {
  as(null);
});

// --- The AI-report event ----------------------------------------------------------

describe("JustCall's AI report (jc.call_ai_generated, sd.call_ai_generated)", () => {
  it("stores the AI notes, transcript, sentiment, score, moments and tags on the call, and logs the delivery", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { justcallId, call } = await callIn({ number: lead.phone!, disposition: "Interested" });
    expect(call.leadId).toBe(lead.id);
    const statusBefore = (await db().select().from(leads).where(eq(leads.id, lead.id)))[0].status;

    const body = callAiReportBody(URL_, {
      id: justcallId,
      summary: "Wants a quote.\nCall back Tuesday.",
      transcript: [
        [0, "Hello from ProperlyPR."],
        [1, "Hi, yes."],
        [0, "Shall I send a quote?"],
      ],
      sentiment: "Positive",
      score: 8,
      moments: ["Pricing", "Next steps"],
      tags: ["Hot lead"],
      // The report repeats the call object; its disposition must not count.
      disposition: "Not interested",
    });
    const response = await deliver(body);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, outcome: "processed", duplicate: false });
    expect(String(response.body.detail)).toContain("AI report stored (notes, transcript of 3 lines, sentiment)");

    const stored = await callRow(justcallId);
    expect(stored.aiSummary).toBe("Wants a quote.\nCall back Tuesday.");
    expect(stored.aiTranscript).toEqual([
      { speaker: 0, text: "Hello from ProperlyPR.", start: 0, end: 4 },
      { speaker: 1, text: "Hi, yes.", start: 5, end: 9 },
      { speaker: 0, text: "Shall I send a quote?", start: 10, end: 14 },
    ]);
    expect(stored.aiSentiment).toBe("Positive");
    expect(stored.aiScore).toBe(8);
    expect(stored.aiInsights).toEqual({ moments: ["Pricing", "Next steps"], tags: ["Hot lead"], actionItems: [] });
    expect(stored.aiReportAt).toBeInstanceOf(Date);
    // The disposition stays the one "call updated" set, and the lead is untouched.
    expect(stored.disposition).toBe("Interested");
    const [after] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(after.status).toBe(statusBefore);

    // The raw copy keeps the report without the transcript (stored once, above).
    const raw = (stored.rawPayload as Record<string, { justcall_ai: Record<string, unknown> }>)["jc.call_ai_generated"];
    expect(raw.justcall_ai.call_transcription).toBeUndefined();
    expect(raw.justcall_ai.call_transcription_lines).toBe(3);
    expect(raw.justcall_ai.call_summary).toBe("Wants a quote.\nCall back Tuesday.");

    const [logged] = await db()
      .select()
      .from(justcallWebhookEvents)
      .where(eq(justcallWebhookEvents.requestId, body.request_id));
    expect(logged).toMatchObject({ eventType: "jc.call_ai_generated", outcome: "processed", callId: stored.id });
  });

  it("is idempotent: the same delivery twice stores once", async () => {
    const { justcallId } = await callIn({});
    const body = callAiReportBody(URL_, { id: justcallId, summary: "First." });
    expect((await deliver(body)).body).toMatchObject({ outcome: "processed", duplicate: false });
    const first = await callRow(justcallId);

    const { result: again, events } = await capture(() => deliver(body));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ outcome: "duplicate", duplicate: true });
    expect(events).toHaveLength(0);
    const second = await callRow(justcallId);
    expect(second.aiReportAt).toEqual(first.aiReportAt);
    expect(second.updatedAt).toEqual(first.updatedAt);
    const logged = await db().select().from(justcallWebhookEvents).where(eq(justcallWebhookEvents.requestId, body.request_id));
    expect(logged).toHaveLength(1);
  });

  it("a report that arrives before the call-completed event is held on the call, then the call matches as usual", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const id = ++callIds;
    const early = await deliver(callAiReportBody(URL_, { id, summary: "Arrived first.", contactNumber: `1${lead.phone}` }));
    expect(early.body).toMatchObject({ outcome: "processed" });
    expect(String(early.body.detail)).toContain("waiting for the call-completed event");
    const held = await callRow(id);
    expect(held).toMatchObject({ matchStatus: "pending", leadId: null, aiSummary: "Arrived first." });
    // The report's own copy of the number is not used to match.
    expect(held.contactPhone).toBeNull();

    await deliver(callCompletedBody(URL_, { id, contactNumber: `1${lead.phone}`, agentEmail: "sehar@properlypr.com" }));
    const matched = await callRow(id);
    expect(matched).toMatchObject({ matchStatus: "matched", leadId: lead.id, aiSummary: "Arrived first." });
    as(sehar);
    const panel = await listLeadCalls(lead.id);
    expect(panel.calls.find((c) => c.id === matched.id)?.ai?.summary).toBe("Arrived first.");
  });

  it("a report for a call whose number matches no organization is kept, and the call is listed for Review, not dropped", async () => {
    const id = ++callIds;
    const number = phone();
    await deliver(callAiReportBody(URL_, { id, summary: "Unknown caller." }));
    await deliver(callCompletedBody(URL_, { id, contactNumber: `1${number}`, agentEmail: "sehar@properlypr.com" }));
    const call = await callRow(id);
    expect(call).toMatchObject({ matchStatus: "unmatched", aiSummary: "Unknown caller." });
    const items = await db().select().from(reviewItems).where(sql`${reviewItems.details} ->> 'callId' = ${call.id}`);
    expect(items).toHaveLength(1);

    for (const user of [admin, sehar]) {
      const row = await rowAs(user, call.id, number);
      expect(row).toMatchObject({ match: "unmatched", reviewReason: "unmatched_call", hasAiNotes: true, organization: { state: "none" } });
    }
    expect(await rowAs(eman, call.id, number)).toBeUndefined();
  });

  it("a report with no call id is logged and ignored", async () => {
    const body = callAiReportBody(URL_, { id: "" });
    const response = await deliver(body);
    expect(response.body).toMatchObject({ outcome: "ignored", detail: "The event has no call id." });
  });

  it("an unsigned or wrongly signed report is refused with nothing stored", async () => {
    const id = ++callIds;
    const body = callAiReportBody(URL_, { id });
    const response = await handleJustCallWebhook(
      { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_, signWith: "wrong" })) },
      { env: ENV, db: async () => db(), log: { info: () => {}, warn: () => {}, error: () => {} } },
    );
    expect(response.status).toBe(401);
    expect(await callRow(id)).toBeUndefined();
  });

  it("an older report than the one stored is ignored; a newer one replaces it", async () => {
    const { justcallId } = await callIn({});
    const now = Date.now();
    await deliver(callAiReportBody(URL_, { id: justcallId, summary: "Newer." }), new Date(now - 30_000));
    const older = await deliver(callAiReportBody(URL_, { id: justcallId, summary: "Older." }), new Date(now - 90_000));
    expect(String(older.body.detail)).toContain("an older AI report than the one stored; ignored");
    expect((await callRow(justcallId)).aiSummary).toBe("Newer.");
    await deliver(callAiReportBody(URL_, { id: justcallId, summary: "Newest." }), new Date(now));
    expect((await callRow(justcallId)).aiSummary).toBe("Newest.");
  });

  it("an empty report (as in JustCall's call-completed sample) stores nothing", async () => {
    const { justcallId } = await callIn({});
    const response = await deliver(
      callAiReportBody(URL_, {
        id: justcallId,
        rawAi: { call_moments: [], call_score: 0, tags: [], call_score_parameters: {}, customer_sentiment: "", call_transcription: [], call_summary: "" },
      }),
    );
    expect(String(response.body.detail)).toContain("the AI report was empty; nothing stored");
    const call = await callRow(justcallId);
    expect(call.aiReportAt).toBeNull();
    expect(call.aiSummary).toBeNull();
  });

  it("Sales Dialer's report (sd.call_ai_generated, call_id) is stored with its action items", async () => {
    const id = ++callIds;
    await deliver(callAiReportBody(URL_, { id, family: "sales_dialer", summary: "Dialer call.", actionItems: ["Send the quote", "Book a call"] }));
    const call = await callRow(id, "sales_dialer");
    expect(call.aiSummary).toBe("Dialer call.");
    expect(call.aiInsights).toEqual({ moments: ["Pricing"], tags: ["Follow-up"], actionItems: ["Send the quote", "Book a call"] });
  });

  it("readAiReport trims, caps and drops what isn't text", () => {
    expect(readAiReport(undefined)).toBeNull();
    expect(readAiReport({ call_score: 0 })).toBeNull();
    const report = readAiReport({
      call_summary: `  ${"x".repeat(30_000)}  `,
      call_transcription: [
        { speaker_id: "1", sentence: "ok", timestamp: { starttime: "2.5", endtime: 3 } },
        { speaker_id: 0, sentence: "" },
        "junk",
        { sentence: "no speaker", timestamp: null },
      ],
      customer_sentiment: "Neutral",
      call_score: 6.6,
      tags: ["a", 3, null, "b"],
    });
    expect(report?.summary?.length).toBe(20_000);
    expect(report?.transcript).toEqual([
      { speaker: 1, text: "ok", start: 2.5, end: 3 },
      { speaker: null, text: "no speaker", start: null, end: null },
    ]);
    expect(report?.score).toBe(7);
    expect(report?.insights.tags).toEqual(["a", "3", "b"]);
  });

  it("publishes one call.changed live event, which reaches the admin and the lead's rep but not another rep", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { justcallId, call } = await callIn({ number: lead.phone! });
    const { events } = await capture(() => deliver(callAiReportBody(URL_, { id: justcallId })));
    expect(events).toHaveLength(1);
    const event = events[0] as CallChangedEvent;
    expect(event).toMatchObject({ type: "call.changed", callId: call.id, leadId: lead.id, leadAssignedRepId: sehar.id, agentUserId: sehar.id });

    expect(eventForViewer(event, admin)).toEqual({ type: "call.changed", id: event.id, callId: call.id, leadId: lead.id });
    expect(eventForViewer(event, sehar)).toEqual({ type: "call.changed", id: event.id, callId: call.id, leadId: lead.id });
    expect(eventForViewer(event, eman)).toBeNull();
  });

  it("call.changed for a rep's own call on another rep's lead names no lead to that rep", () => {
    const event: CallChangedEvent = {
      type: "call.changed",
      id: "e1",
      callId: "c1",
      leadId: "l1",
      leadAssignedRepId: "eman-id",
      agentUserId: "sehar-id",
    };
    expect(eventForViewer(event, { id: "sehar-id", role: "rep" })).toEqual({ type: "call.changed", id: "e1", callId: "c1", leadId: null });
    expect(eventForViewer(event, { id: "eman-id", role: "rep" })).toMatchObject({ leadId: "l1" });
    expect(eventForViewer(event, { id: "other", role: "rep" })).toBeNull();
    expect(eventForViewer({ ...event, leadId: null, leadAssignedRepId: null }, { id: "other", role: "rep" })).toBeNull();
    expect(eventForViewer({ ...event, leadAssignedRepId: null }, { id: "other", role: "rep" })).toMatchObject({ leadId: "l1" });
  });

  it("call.changed crosses server instances as an id only, and is rebuilt from the database", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    const { call } = await callIn({ number: lead.phone!, agentEmail: "sehar@properlypr.com" });
    const event: CallChangedEvent = {
      type: "call.changed",
      id: crypto.randomUUID(),
      callId: call.id,
      leadId: lead.id,
      leadAssignedRepId: eman.id,
      agentUserId: sehar.id,
    };
    const wire = encodeEnvelope(toEnvelope(event, "instance-a"));
    expect(wire).not.toContain(lead.id);
    const envelope = decodeEnvelope(wire);
    expect(envelope).toMatchObject({ type: "call.changed", callId: call.id });
    expect(await rehydrateEvent(db(), envelope!)).toEqual(event);
    expect(decodeEnvelope(JSON.stringify({ v: 1, type: "call.changed", id: "x", origin: "a", callId: "not-a-uuid" }))).toBeNull();
    // A call that's gone rebuilds to nothing.
    expect(await rehydrateEvent(db(), { ...envelope!, callId: crypto.randomUUID() } as typeof envelope & object)).toBeNull();
  });
});

// --- Who sees which call ------------------------------------------------------------

describe("the Calls list: who sees which call", () => {
  it("an admin sees every call, with its organization", async () => {
    const { lead, org } = await makeLead({ repId: eman.id });
    const { call, number } = await callIn({ number: lead.phone!, agentEmail: "eman@properlypr.com" });
    const row = await rowAs(admin, call.id, number);
    expect(row?.organization).toMatchObject({ state: "visible", organizationId: org.id, organizationName: org.name, leadId: lead.id });
    expect(row?.agent).toBe("Eman");
  });

  it("a rep sees their own calls, even ones that matched nothing", async () => {
    const { call, number } = await callIn({ agentEmail: "sehar@properlypr.com" });
    expect(await rowAs(sehar, call.id, number)).toMatchObject({ match: "unmatched", agentIsUser: true });
    expect(await rowAs(eman, call.id, number)).toBeUndefined();
  });

  it("a rep sees calls on their own leads, whoever made them", async () => {
    const { lead, org } = await makeLead({ repId: sehar.id });
    const { call, number } = await callIn({ number: lead.phone!, agentEmail: "eman@properlypr.com" });
    expect((await rowAs(sehar, call.id, number))?.organization).toMatchObject({ state: "visible", organizationName: org.name });
  });

  it("a rep sees calls on unassigned leads", async () => {
    const { lead, org } = await makeLead({ repId: null });
    // An admin's call: a rep's call would claim the lead for that rep (unit 2.11).
    const { call, number } = await callIn({ number: lead.phone!, agentEmail: "waleed@properlypr.com" });
    expect((await rowAs(sehar, call.id, number))?.organization).toMatchObject({ state: "visible", organizationName: org.name });
  });

  it("a rep doesn't see another rep's call on another rep's lead, by number or by name", async () => {
    const { lead, org } = await makeLead({ repId: eman.id, name: "Zebra Hidden Foundation" });
    const { call, number } = await callIn({ number: lead.phone!, agentEmail: "eman@properlypr.com" });
    expect(await rowAs(sehar, call.id, number)).toBeUndefined();
    expect(await idsAs(sehar, { q: org.name })).not.toContain(call.id);
    expect(await idsAs(sehar, {})).not.toContain(call.id);
    expect(await idsAs(eman, { q: org.name })).toContain(call.id);
  });

  it("a rep's own call to another rep's lead is listed without that organization's name, and name search doesn't find it", async () => {
    const { lead, org } = await makeLead({ repId: eman.id, name: "Quokka Private Trust", person: "Jo Private" });
    const { call, number } = await callIn({ number: lead.phone!, agentEmail: "sehar@properlypr.com" });
    const row = await rowAs(sehar, call.id, number);
    expect(row?.organization).toEqual({ state: "other_rep" });
    expect(JSON.stringify(row)).not.toContain("Quokka");
    expect(JSON.stringify(row)).not.toContain(lead.id);
    expect(await idsAs(sehar, { q: "Quokka" })).toEqual([]);
    expect(await idsAs(sehar, { q: "Jo Private" })).toEqual([]);

    as(sehar);
    const { csv } = await exportCallsCsv(query({ q: number }));
    expect(csv).not.toContain("Quokka");
    expect(csv).not.toContain("Jo Private");
    expect(parseCsv(csv)[1][3]).toBe("Another rep's organization");

    as(sehar);
    await expect(listLeadCalls(lead.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(org.name).toBe("Quokka Private Trust");
  });

  it("calls on a lead in Trash: a rep sees only their own, an admin sees them marked In Trash", async () => {
    const { lead, org } = await makeLead({ repId: sehar.id });
    const mine = await callIn({ number: lead.phone!, agentEmail: "sehar@properlypr.com" });
    const theirs = await callIn({ number: lead.phone!, agentEmail: "eman@properlypr.com" });
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, org.id));
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, lead.id));

    expect(await rowAs(sehar, mine.call.id, lead.phone!)).toBeDefined();
    expect(await rowAs(sehar, theirs.call.id, lead.phone!)).toBeUndefined();
    expect((await rowAs(admin, theirs.call.id, lead.phone!))?.organization).toMatchObject({ state: "visible", inTrash: true });
    as(admin);
    await expect(listLeadCalls(lead.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a pending or signed-out person is sent away from every calls function", async () => {
    for (const [user, to] of [
      [pending, "/pending"],
      [null, "/sign-in"],
    ] as const) {
      as(user);
      await expect(listCalls(EMPTY_CALL_QUERY)).rejects.toThrow(`NEXT_REDIRECT ${to}`);
      await expect(listCallDispositions()).rejects.toThrow(`NEXT_REDIRECT ${to}`);
      await expect(exportCallsCsv(EMPTY_CALL_QUERY)).rejects.toThrow(`NEXT_REDIRECT ${to}`);
      await expect(listLeadCalls(crypto.randomUUID())).rejects.toThrow(`NEXT_REDIRECT ${to}`);
    }
  });

  it("the Review chip shows only to those who may sort the call out, for unmatched and multi-match calls", async () => {
    const shared = phone();
    await makeLead({ phone: shared, repId: null });
    await makeLead({ phone: shared, repId: null });
    const { call } = await callIn({ number: shared, agentEmail: "sehar@properlypr.com" });
    expect(call.matchStatus).toBe("multiple");
    expect((await rowAs(admin, call.id, shared))?.reviewReason).toBe("multi_match_call");
    expect((await rowAs(sehar, call.id, shared))?.reviewReason).toBe("multi_match_call");

    const { lead } = await makeLead({ repId: sehar.id });
    const matched = await callIn({ number: lead.phone! });
    expect((await rowAs(sehar, matched.call.id, lead.phone!))?.reviewReason).toBeNull();
  });
});

// --- Search, filters, paging -----------------------------------------------------------

describe("the Calls list: search, filters and paging", () => {
  it("search finds a call by organization, contact or phone (any format), newest first", async () => {
    const { lead } = await makeLead({ repId: null, name: "Pelican Search Society", person: "Rory Searchable" });
    const older = await callIn({ number: lead.phone!, date: "2026-01-05" });
    const newer = await callIn({ number: lead.phone!, date: "2026-02-05" });
    const formatted = `(${lead.phone!.slice(0, 3)}) ${lead.phone!.slice(3, 6)}-${lead.phone!.slice(6)}`;
    for (const q of ["pelican search", "Rory Searchable", formatted, `+1 ${lead.phone}`, lead.phone!.slice(4)]) {
      expect(await idsAs(sehar, { q })).toEqual([newer.call.id, older.call.id]);
    }
  });

  it("filters by rep, including JustCall agents who aren't CRM users", async () => {
    const { lead } = await makeLead({ repId: null });
    const bySehar = await callIn({ number: lead.phone!, agentEmail: "sehar@properlypr.com" });
    const byEman = await callIn({ number: lead.phone!, agentEmail: "eman@properlypr.com" });
    const byStranger = await callIn({ number: lead.phone!, agentEmail: "temp@agency.example" });
    const q = lead.phone!;
    expect(await idsAs(admin, { q, reps: [eman.id] })).toEqual([byEman.call.id]);
    expect(await idsAs(admin, { q, reps: [UNKNOWN_AGENT] })).toEqual([byStranger.call.id]);
    expect((await idsAs(admin, { q, reps: [sehar.id, UNKNOWN_AGENT] })).sort()).toEqual([bySehar.call.id, byStranger.call.id].sort());
    expect((await rowAs(admin, byStranger.call.id, q))).toMatchObject({ agent: "temp@agency.example", agentIsUser: false });
  });

  it("filters by date in US Eastern time, both ends included", async () => {
    const { lead } = await makeLead({ repId: null });
    // 03:30 UTC on 11 March 2025 is 23:30 on 10 March in New York (EDT).
    const late = await callIn({ number: lead.phone!, date: "2025-03-11", time: "03:30:00" });
    const q = lead.phone!;
    expect(await idsAs(admin, { q, from: "2025-03-10", to: "2025-03-10" })).toEqual([late.call.id]);
    expect(await idsAs(admin, { q, from: "2025-03-11" })).toEqual([]);
    expect(await idsAs(admin, { q, to: "2025-03-09" })).toEqual([]);
    expect(await idsAs(admin, { q, from: "2025-03-01", to: "2025-03-31" })).toEqual([late.call.id]);
  });

  it("filters by disposition, ignoring case, or by no disposition; and by match", async () => {
    const { lead } = await makeLead({ repId: null });
    const interested = await callIn({ number: lead.phone!, disposition: "Interested" });
    const none = await callIn({ number: lead.phone! });
    const q = lead.phone!;
    expect(await idsAs(admin, { q, dispositions: ["interested"] })).toEqual([interested.call.id]);
    expect(await idsAs(admin, { q, dispositions: [NO_DISPOSITION] })).toEqual([none.call.id]);
    expect(await idsAs(admin, { q, matches: ["unmatched"] })).toEqual([]);
    expect((await idsAs(admin, { q, matches: ["matched"] })).length).toBe(2);
    as(admin);
    const dispositions = await listCallDispositions();
    expect(dispositions.filter((d) => d.toLowerCase() === "interested")).toHaveLength(1);
  });

  it("pages 50 at a time, and a page past the end shows the last page", async () => {
    const { lead } = await makeLead({ repId: null });
    await db()
      .insert(calls)
      .values(
        Array.from({ length: 55 }, (_, i) => ({
          source: "justcall" as const,
          justcallCallId: `paging-${i}`,
          contactPhone: lead.phone,
          leadId: lead.id,
          matchStatus: "matched" as const,
          startedAt: new Date(Date.UTC(2024, 0, 1, 0, i)),
        })),
      );
    as(admin);
    const first = await listCalls(query({ q: lead.phone! }));
    expect(first).toMatchObject({ total: 55, page: 1, pageSize: 50 });
    expect(first.rows).toHaveLength(50);
    const last = await listCalls(query({ q: lead.phone!, page: 9 }));
    expect(last.page).toBe(2);
    expect(last.rows).toHaveLength(5);
    expect(new Set([...first.rows, ...last.rows].map((r) => r.id)).size).toBe(55);
  });

  it("the URL form of the filters reads back the same, and junk is dropped", () => {
    const q: CallQuery = {
      q: "acme",
      reps: [sehar.id, UNKNOWN_AGENT],
      from: "2026-01-01",
      to: "2026-01-31",
      dispositions: ["Interested, maybe", NO_DISPOSITION],
      matches: ["unmatched", "multiple"],
      missed: true,
      page: 3,
    };
    expect(parseCallQuery(callQueryToParams(q))).toEqual(q);
    expect(parseCallQuery({ rep: "nope", from: "2026-02-30", to: "x", match: "bogus", page: "-4" })).toEqual(EMPTY_CALL_QUERY);
    expect(parseCallQuery({ from: "2026-03-10", to: "2026-03-01" })).toMatchObject({ from: "2026-03-01", to: "2026-03-10" });
  });
});

// --- Download CSV ---------------------------------------------------------------------

describe("Download CSV on Calls", () => {
  it("has the documented columns and one row per call, newest first", async () => {
    const { lead, org } = await makeLead({ repId: sehar.id, person: "Casey CSV" });
    await callIn({ number: lead.phone!, date: "2026-01-02" });
    const { justcallId } = await callIn({ number: lead.phone!, date: "2026-01-03", time: "15:00:00", disposition: "Interested", notes: "Good chat." });
    await deliver(callAiReportBody(URL_, { id: justcallId, summary: "Quote next week." }));
    as(sehar);
    const result = await exportCallsCsv(query({ q: lead.phone! }));
    expect(result).toMatchObject({ rowCount: 2, matchingRows: 2, truncated: false, doNotCallRows: 0 });
    const rows = parseCsv(result.csv);
    expect(rows[0]).toEqual([...CALL_CSV_COLUMNS]);
    const record = Object.fromEntries(CALL_CSV_COLUMNS.map((c, i) => [c, rows[1][i]]));
    expect(record).toMatchObject({
      "Date (ET)": "2026-01-03",
      "Time (ET)": "10:00",
      Direction: "Outgoing",
      Organization: org.name,
      Contact: "Casey CSV",
      Phone: lead.phone,
      Rep: "Sehar",
      "Duration (seconds)": "633",
      Disposition: "Interested",
      "Call notes": "Good chat.",
      Match: "Organization",
      "Do not call": "No",
      Recording: RECORDING,
      "AI notes": "Quote next week.",
      Transcript: "Yes",
    });
    expect(rows[2][0]).toBe("2026-01-02");
  });

  it("a do-not-call lead's calls keep their row but leave out the contact details", async () => {
    const { lead, org } = await makeLead({ repId: null, doNotCall: true, person: "Dana Nocall" });
    const { justcallId } = await callIn({ number: lead.phone!, notes: "Asked us to stop." });
    await deliver(callAiReportBody(URL_, { id: justcallId, summary: "Do not contact again." }));
    as(admin);
    const result = await exportCallsCsv(query({ q: lead.phone! }));
    expect(result.doNotCallRows).toBe(1);
    const row = Object.fromEntries(CALL_CSV_COLUMNS.map((c, i) => [c, parseCsv(result.csv)[1][i]]));
    expect(row).toMatchObject({
      Organization: org.name,
      Contact: "",
      Phone: "",
      "Call notes": "",
      Recording: "",
      "AI notes": "",
      "Do not call": "Yes",
    });
    expect(result.csv).not.toContain(lead.phone!);
    expect(result.csv).not.toContain("Dana Nocall");
    expect(result.csv).not.toContain("Asked us to stop.");
    expect(result.csv).not.toContain("Do not contact again.");
  });

  it("a call whose number belongs to a do-not-call lead counts as do-not-call even without a single match", async () => {
    const shared = phone();
    await makeLead({ phone: shared, repId: null, doNotCall: true });
    await makeLead({ phone: shared, repId: null });
    const { call } = await callIn({ number: shared, agentEmail: "sehar@properlypr.com" });
    expect(call.matchStatus).toBe("multiple");
    as(sehar);
    const result = await exportCallsCsv(query({ q: shared }));
    expect(result.doNotCallRows).toBe(1);
    expect(parseCsv(result.csv)[1][CALL_CSV_COLUMNS.indexOf("Phone")]).toBe("");
    expect(parseCsv(result.csv)[1][CALL_CSV_COLUMNS.indexOf("Do not call")]).toBe("Yes");
  });

  it("follows the same visibility as the list", async () => {
    const { lead } = await makeLead({ repId: eman.id, name: "Ibis Export Only" });
    await callIn({ number: lead.phone!, agentEmail: "eman@properlypr.com" });
    as(sehar);
    expect((await exportCallsCsv(query({ q: lead.phone! }))).rowCount).toBe(0);
    as(eman);
    expect((await exportCallsCsv(query({ q: lead.phone! }))).rowCount).toBe(1);
  });
});

// --- A lead's Calls panel -----------------------------------------------------------

describe("a lead's Calls panel", () => {
  it("lists date, rep, duration, disposition, notes, the recording link, AI notes and the transcript", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { justcallId, call } = await callIn({ number: lead.phone!, disposition: "Interested", notes: "Call back." });
    await deliver(callAiReportBody(URL_, { id: justcallId, summary: "Wants a quote.", sentiment: "Positive", score: 9 }));
    const plain = await callIn({ number: lead.phone!, recording: "" });

    as(sehar);
    const panel = await listLeadCalls(lead.id);
    expect(panel).toMatchObject({ leadId: lead.id, doNotCall: false, more: false });
    const entry = panel.calls.find((c) => c.id === call.id)!;
    expect(entry).toMatchObject({
      direction: "outgoing",
      agent: "Sehar",
      agentIsUser: true,
      durationSeconds: 633,
      disposition: "Interested",
      notes: "Call back.",
      recordingUrl: RECORDING,
      ai: { summary: "Wants a quote.", sentiment: "Positive", score: 9, moments: ["Pricing"], tags: ["Follow-up"], actionItems: [] },
    });
    expect(entry.startedAt).toBe("2026-12-19T14:34:13.000Z");
    expect(entry.transcript).toEqual([
      { speaker: 0, text: "Hi, this is Agent Smith from ProperlyPR.", start: 0 },
      { speaker: 1, text: "Hello, yes, I got your email.", start: 5 },
    ]);
    const bare = panel.calls.find((c) => c.id === plain.call.id)!;
    expect(bare).toMatchObject({ recordingUrl: null, ai: null, transcript: null });
  });

  it("never passes on a recording link that isn't http(s)", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    await callIn({ number: lead.phone!, recording: "javascript:alert(1)" });
    as(sehar);
    const panel = await listLeadCalls(lead.id);
    expect(panel.calls[0].recordingUrl).toBeNull();
  });

  it("a do-not-call lead still lists its past calls, marked do-not-call", async () => {
    const { lead } = await makeLead({ repId: null, doNotCall: true });
    const { call } = await callIn({ number: lead.phone! });
    as(eman);
    const panel = await listLeadCalls(lead.id);
    expect(panel.doNotCall).toBe(true);
    expect(panel.calls.map((c) => c.id)).toEqual([call.id]);
  });

  it("is only for those who may see the lead", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    as(eman);
    await expect(listLeadCalls(lead.id)).rejects.toBeInstanceOf(NotFoundError);
    as(admin);
    await expect(listLeadCalls(lead.id)).resolves.toMatchObject({ leadId: lead.id });
    await expect(listLeadCalls("not-a-uuid")).rejects.toBeInstanceOf(NotFoundError);
    await expect(listLeadCalls(crypto.randomUUID())).rejects.toBeInstanceOf(NotFoundError);
  });

  it(`lists the newest ${LEAD_CALLS_LIMIT} and says there are more`, async () => {
    const { lead } = await makeLead({ repId: null });
    await db()
      .insert(calls)
      .values(
        Array.from({ length: LEAD_CALLS_LIMIT + 2 }, (_, i) => ({
          source: "justcall" as const,
          justcallCallId: `panel-${i}`,
          leadId: lead.id,
          matchStatus: "matched" as const,
          startedAt: new Date(Date.UTC(2024, 5, 1, 0, i)),
        })),
      );
    as(admin);
    const panel = await listLeadCalls(lead.id);
    expect(panel.calls).toHaveLength(LEAD_CALLS_LIMIT);
    expect(panel.more).toBe(true);
    expect(panel.calls[0].startedAt).toBe(new Date(Date.UTC(2024, 5, 1, 0, LEAD_CALLS_LIMIT + 1)).toISOString());
  });

  it("labels speakers and moments in the call", () => {
    expect(speakerLabel(0)).toBe("Speaker 1");
    expect(speakerLabel(null)).toBe("Speaker");
    expect(formatCallOffset(7)).toBe("0:07");
    expect(formatCallOffset(765)).toBe("12:45");
    expect(formatCallOffset(3723)).toBe("1:02:03");
    expect(formatCallOffset(null)).toBe("");
  });
});

// --- Do-not-call: nothing in this unit contacts anyone ------------------------------

describe("do-not-call: this unit has no way to call, text or email", () => {
  const NEW_FILES = [
    "src/server/calls.ts",
    "src/server/call-audience.ts",
    "src/lib/calls.ts",
    "src/components/calls/calls-list.tsx",
    "src/components/calls/lead-calls-panel.tsx",
    "src/app/(app)/calls/page.tsx",
    "src/app/api/calls/export/route.ts",
    "src/app/api/leads/[id]/calls/route.ts",
  ];

  it.each(NEW_FILES)("%s has no tel:, sms: or mailto: link and no dial or send code", (file) => {
    const source = readFileSync(file, "utf8");
    expect(source).not.toMatch(/\b(tel|sms|mailto|callto|facetime):/i);
    expect(source).not.toMatch(/\b(dial|placeCall|startCall|sendEmail|sendSms|sendText|exportToJustCall)\w*\s*\(/i);
    expect(source).not.toMatch(/from "node:https?"|axios|nodemailer|twilio|justcall\.io\/v/i);
    // The only request is the panel reading this app's own calls endpoint.
    for (const [call] of source.matchAll(/fetch\([^\n]*/g)) {
      expect(call).toMatch(/^fetch\(`\/api\/leads\/\$\{encodeURIComponent\(leadId\)\}\/calls`/);
    }
  });

  it("the webhook still sends nothing out", () => {
    const source = readFileSync("src/server/justcall.ts", "utf8");
    expect(source).not.toMatch(/\bfetch\(|from "node:https?"|axios|nodemailer|twilio|messaging/i);
  });
});
