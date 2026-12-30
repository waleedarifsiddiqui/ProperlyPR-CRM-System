import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, leadStatusHistory, leadTracks, leads, organizations, reviewItems, tasks } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { parseCsv } from "@/lib/csv";
import { EMPTY_CALL_QUERY, isMissedIncomingCall, MISSED_CALL_TYPES, missedCallLabel, type CallQuery } from "@/lib/calls";
import {
  dispositionRule,
  listedDispositions,
  normalizeDisposition,
  statusForDisposition,
} from "@/lib/justcall-dispositions";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
import { CALL_CSV_COLUMNS, exportCallsCsv, listCalls, listLeadCalls } from "@/server/calls";
import { ForbiddenError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import { handleJustCallWebhook, type WebhookLog } from "@/server/justcall";
import { applyLeadChangeInTx, changeLeadStatus, JUSTCALL_ACTOR } from "@/server/leads";
import { assertOutreachAllowed } from "@/server/outreach";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { setupTestDb } from "../helpers/db";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.3b: the team's real JustCall dispositions ("ProperlyPR Sales: …",
 * list name stripped; decisions.md, JustCall), the wrong-number Review item,
 * and missed incoming calls (listed on Calls, no Review item; a timeline entry
 * on a matched lead). Deliveries go through the same function as the route,
 * signed, against a seeded in-memory database.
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
const AFTER_HOURS = "Call arrived after your working hours";

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;
let callIds = 950_000;

function quietLog(): WebhookLog {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function phone(): string {
  n++;
  return `312888${String(n).padStart(4, "0")}`;
}

function nextCallId(): number {
  return ++callIds;
}

async function makeLead(values: { phone?: string | null; repId?: string | null; status?: LeadStatus; doNotCall?: boolean } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Dispositionunit ${phone()}`, assignedRepId: values.repId ?? null })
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

async function deliver(body: { type: string } & Record<string, unknown>) {
  const at = new Date();
  return handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_, at })) },
    { env: ENV, now: at, db: async () => db(), log: quietLog() },
  );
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

// The call's own rows, without the follow-up track rows the CRM writes after it (unit 3.7a).
async function callRowsOf(leadId: string) {
  return (await historyOf(leadId)).filter((r) => !r.kind.startsWith("track_"));
}

async function storedLead(leadId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
  return row;
}

async function storedCall(justcallCallId: number) {
  const [row] = await db()
    .select()
    .from(calls)
    .where(and(eq(calls.source, "justcall"), eq(calls.justcallCallId, String(justcallCallId))));
  return row;
}

/** Every Review item (any reason, open or not) about this call. */
async function itemsFor(callId: string) {
  return db()
    .select()
    .from(reviewItems)
    .where(sql`${reviewItems.details} ->> 'callId' = ${callId}`);
}

/** A call-completed body shaped like the real staging deliveries of missed Main Line calls (unit 2.3b). */
function missedIncoming(id: number, contactNumber: string, agentEmail = "sehar@properlypr.com", extra: { callType?: string; missedReason?: string } = {}) {
  const body = callCompletedBody(URL_, {
    id,
    contactNumber,
    agentEmail,
    agentName: "Line Owner",
    direction: "Incoming",
    date: "2026-12-19",
    time: "19:58:07",
    duration: 0,
    recording: "",
    callType: extra.callType ?? "missed",
    missedReason: extra.missedReason ?? AFTER_HOURS,
  });
  // As in the real payload: no voicemail dropped, an empty disposition.
  Object.assign(body.data.call_info, { voicemail_dropped: "", voicemail_drop_url: "" });
  return body;
}

function q(patch: Partial<CallQuery> = {}): CallQuery {
  return { ...EMPTY_CALL_QUERY, ...patch };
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
});

// --- The mapping ------------------------------------------------------------------

describe("the team's disposition list (decisions.md, 2026-12-19)", () => {
  const TEAM: [string, LeadStatus | null, boolean][] = [
    ["ProperlyPR Sales: No Answer", "no_answer", false],
    ["ProperlyPR Sales: Voicemail Left", "voicemail", false],
    // Unit 3.7a (done rule follow-up 8): Callback Requested has its own status now.
    ["ProperlyPR Sales: Callback Requested", "callback_requested", false],
    ["ProperlyPR Sales: Connected - Follow-Up", "requested_more_info", false],
    ["ProperlyPR Sales: Interested / Qualified", "interested", false],
    ["ProperlyPR Sales: Appointment Booked", "meeting_booked", false],
    ["ProperlyPR Sales: Not Interested", "not_interested", false],
    ["ProperlyPR Sales: Wrong / Bad Number", "not_connected", true],
    ["ProperlyPR Sales: DNC Request", "do_not_call", false],
    ["ProperlyPR Sales: Disqualified", "not_interested", false],
    ["ProperlyPR Sales: Email Requested", "email_requested", false],
    ["Pipedrive: Call", null, false],
  ];

  it.each(TEAM)("%j → %s (wrong-number item: %s)", (code, status, wrongNumber) => {
    expect(dispositionRule(code)).toEqual({ status, wrongNumber });
    expect(statusForDisposition(code)).toBe(status);
    // Without the list name, too.
    expect(dispositionRule(code.slice(code.indexOf(":") + 1))).toEqual({ status, wrongNumber });
  });

  it("strips the list name and ignores case, spacing and punctuation", () => {
    expect(normalizeDisposition("ProperlyPR Sales: No Answer")).toBe("noanswer");
    expect(normalizeDisposition("  properlypr sales :   NO   ANSWER ")).toBe("noanswer");
    expect(normalizeDisposition("ProperlyPR Sales: Connected - Follow-Up")).toBe("connectedfollowup");
    expect(statusForDisposition("PROPERLYPR SALES:interested/qualified")).toBe("interested");
    // A colon with nothing after it isn't a list name.
    expect(normalizeDisposition("Interested:")).toBe("interested");
    expect(dispositionRule("ProperlyPR Sales: Something new")).toBeNull();
    expect(dispositionRule("ProperlyPR Sales:")).toBeNull();
    expect(dispositionRule("")).toBeNull();
    expect(dispositionRule(null)).toBeNull();
    expect(dispositionRule("Sales: constructor")).toBeNull();
  });

  it("keeps unit 2.1's plain wordings as aliases, so a renamed code still lands", () => {
    expect(statusForDisposition("Interested")).toBe("interested");
    expect(statusForDisposition("Meeting booked")).toBe("meeting_booked");
    expect(statusForDisposition("Do not call")).toBe("do_not_call");
    expect(statusForDisposition("ProperlyPR Sales: Voicemail")).toBe("voicemail");
    // Any wording for a wrong number adds the Review item too.
    expect(dispositionRule("Wrong number")).toEqual({ status: "not_connected", wrongNumber: true });
    expect(dispositionRule("Busy")).toEqual({ status: "not_connected", wrongNumber: false });
    const team = listedDispositions().filter((d) => d.kind === "team");
    expect(team.map((d) => d.text)).toEqual(TEAM.map(([code]) => code.slice(code.indexOf(":") + 2)));
  });
});

// --- Dispositions through the webhook -----------------------------------------------

async function matchedCall(repId: string | null = sehar.id, status: LeadStatus = "new", agentEmail = "sehar@properlypr.com") {
  const made = await makeLead({ repId, status });
  const id = nextCallId();
  await deliver(callCompletedBody(URL_, { id, contactNumber: `1${made.lead.phone}`, agentEmail }));
  return { ...made, id, call: await storedCall(id) };
}

describe("a team disposition changes the status at once (done rule justcall-sync 1)", () => {
  it.each([
    ["ProperlyPR Sales: No Answer", "no_answer", "no_answer"],
    ["ProperlyPR Sales: Voicemail Left", "voicemail", "voicemail"],
    ["ProperlyPR Sales: Callback Requested", "callback_requested", "callback_requested"],
    ["ProperlyPR Sales: Connected - Follow-Up", "requested_more_info", "requested_more_info"],
    ["ProperlyPR Sales: Interested / Qualified", "interested", "interested"],
    ["ProperlyPR Sales: Appointment Booked", "meeting_booked", "meeting_booked"],
    // Unit 3.7a (done rule follow-up 1): Not interested goes on to Nurture, written by the CRM.
    ["ProperlyPR Sales: Not Interested", "not_interested", "nurture"],
    ["ProperlyPR Sales: Disqualified", "not_interested", "nurture"],
    ["ProperlyPR Sales: Email Requested", "email_requested", "email_requested"],
  ] as const)("%j moves the lead to %s, publishes it live and writes JustCall's row", async (code, status, after) => {
    const { lead, id } = await matchedCall();
    const { result, events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: code })));
    expect(result.status).toBe(200);
    expect((await storedLead(lead.id)).status).toBe(after);
    const [row] = await callRowsOf(lead.id);
    expect(row).toMatchObject({ kind: "status_change", fromStatus: "new", toStatus: status, source: "justcall", changedById: null });
    expect(row.note).toBe(`JustCall disposition '${code}' set by Sehar.`);
    const event = events.filter((e): e is LeadChangeEvent => e.type === "lead.changed").at(-1);
    expect(event?.lead).toMatchObject({ id: lead.id, status: after });
    expect(eventForViewer(event!, sehar)?.type).toBe("lead.changed");
    // No wrong-number item for these.
    expect((await itemsFor((await storedCall(id)).id)).length).toBe(0);
  });

  it("\"Pipedrive: Call\" changes no status and is noted on the timeline", async () => {
    const { lead, id } = await matchedCall(sehar.id, "interested");
    const { events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: "Pipedrive: Call" })));
    expect((await storedLead(lead.id)).status).toBe("interested");
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", fromStatus: "interested", toStatus: "interested", source: "justcall" });
    expect(row.note).toBe("JustCall disposition 'Pipedrive: Call' set by Sehar; it doesn't change the status.");
    expect(events.some((e) => e.type === "lead.changed")).toBe(true);
  });

  it("an unknown team code changes no status and says it isn't mapped (as in 2.1)", async () => {
    const { lead, id } = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Gatekeeper" }));
    expect((await storedLead(lead.id)).status).toBe("new");
    const [row] = await historyOf(lead.id);
    expect(row.note).toBe("JustCall disposition 'ProperlyPR Sales: Gatekeeper' is not mapped to a status.");
  });
});

describe("\"Wrong / Bad Number\"", () => {
  const WRONG = "ProperlyPR Sales: Wrong / Bad Number";

  it("moves the lead to Not connected and adds one wrong-number Review item on the lead", async () => {
    const { lead, org, id } = await matchedCall();
    const { events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: WRONG })));
    expect((await storedLead(lead.id)).status).toBe("not_connected");
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "status_change", toStatus: "not_connected", source: "justcall", changedById: null });
    expect(row.note).toBe(`JustCall disposition '${WRONG}' set by Sehar. The number is on Review as a wrong number.`);
    expect(events.some((e) => e.type === "lead.changed")).toBe(true);

    const call = await storedCall(id);
    const items = await itemsFor(call.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: "wrong_number", leadId: lead.id, organizationId: org.id, resolvedAt: null });
    expect(items[0].details).toMatchObject({
      callId: call.id,
      justcallCallId: String(id),
      phone: lead.phone,
      leadPhone: lead.phone,
      disposition: WRONG,
      agentUserId: sehar.id,
      agentName: "Sehar",
    });
    expect(String(items[0].details?.note)).toMatch(/^Sehar set 'ProperlyPR Sales: Wrong \/ Bad Number' on a JustCall call to \(312\) 888-\d{4}, /);
  });

  it("is on Review for admins and the lead's rep (who may resolve it), not another rep", async () => {
    const { lead, id } = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id, disposition: WRONG }));
    const callId = (await storedCall(id)).id;
    const find = async (user: typeof admin) => {
      session.user = user;
      const { groups, counts } = await listReviewItems({ reason: "wrong_number" });
      expect(counts.some((c) => c.reason === "wrong_number")).toBe(groups.length > 0);
      return groups.flatMap((g) => g.items).find((i) => i.details.callId === callId);
    };
    expect(await find(admin)).toMatchObject({ reason: "wrong_number", leadId: lead.id, canResolve: true });
    const forRep = await find(sehar);
    expect(forRep).toMatchObject({ canResolve: true, organizationName: expect.stringMatching(/^Dispositionunit /) });
    expect(await find(eman)).toBeUndefined();

    session.user = eman;
    await expect(resolveReviewItem(forRep!.id)).rejects.toThrow();
    session.user = sehar;
    await resolveReviewItem(forRep!.id);
    expect((await itemsFor(callId))[0].resolvedAt).not.toBeNull();
  });

  it("never adds a second open item for the same call: not on a repeat, not when the disposition is set again", async () => {
    const { lead, id } = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id, disposition: WRONG }));
    // Same disposition again under a new request id (2.1's once-per-call guard).
    await deliver(callUpdatedBody(URL_, { id, disposition: WRONG }));
    // Changed, then set back: the open item already covers this call.
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Callback Requested" }));
    expect((await storedLead(lead.id)).status).toBe("callback_requested");
    await deliver(callUpdatedBody(URL_, { id, disposition: WRONG }));
    expect((await storedLead(lead.id)).status).toBe("not_connected");
    const items = await itemsFor((await storedCall(id)).id);
    expect(items.filter((i) => i.reason === "wrong_number")).toHaveLength(1);
  });

  it("adds the item (with a timeline note) when the lead is already Not connected", async () => {
    // An admin's call, so the lead stays unassigned (unit 2.11: only a rep's call claims a lead).
    const { lead, id } = await matchedCall(null, "not_connected", "waleed@properlypr.com");
    await deliver(callUpdatedBody(URL_, { id, disposition: WRONG }));
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", toStatus: "not_connected" });
    expect(row.note).toBe(
      `JustCall disposition '${WRONG}' set by Waleed; the status was already Not connected. The number is on Review as a wrong number.`,
    );
    expect(await itemsFor((await storedCall(id)).id)).toHaveLength(1);
    // An unassigned lead's item: any rep sees it; resolving is the admin's (the 1.4 rule: admin or assigned rep).
    session.user = eman;
    const { groups } = await listReviewItems({ reason: "wrong_number" });
    const item = groups.flatMap((g) => g.items).find((i) => i.leadId === lead.id);
    expect(item).toMatchObject({ canResolve: false });
  });

  it("a wrong number on an unmatched call adds no item (there is no lead); the call's own Review item stays", async () => {
    const id = nextCallId();
    await deliver(callCompletedBody(URL_, { id, contactNumber: `1${phone()}`, agentEmail: "sehar@properlypr.com" }));
    await deliver(callUpdatedBody(URL_, { id, disposition: WRONG }));
    const items = await itemsFor((await storedCall(id)).id);
    expect(items.map((i) => i.reason)).toEqual(["unmatched_call"]);
  });
});

describe("\"DNC Request\" (JustCall may set the flag, never clear it)", () => {
  it("sets Do not call and the flag, and settles the lead's own open dnc_phone item", async () => {
    const { lead, org, id } = await matchedCall();
    // The lead's outreach is paused by a dnc_phone item (unit 2.3c).
    const [item] = await db()
      .insert(reviewItems)
      .values({ organizationId: org.id, leadId: lead.id, reason: "dnc_phone", details: { phone: lead.phone } })
      .returning();
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toThrow();

    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: DNC Request" }));
    const after = await storedLead(lead.id);
    expect(after).toMatchObject({ status: "do_not_call", doNotCall: true });
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ toStatus: "do_not_call", marksDoNotCall: true, source: "justcall", changedById: null });
    const [settled] = await db().select().from(reviewItems).where(eq(reviewItems.id, item.id));
    expect(settled.resolvedAt).not.toBeNull();
    expect(settled.resolvedById).toBeNull();

    // A later disposition moves the status but the flag stays; JustCall can't clear it.
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Interested / Qualified" }));
    expect(await storedLead(lead.id)).toMatchObject({ status: "interested", doNotCall: true });
    await expect(
      db().transaction((tx) =>
        applyLeadChangeInTx(tx, JUSTCALL_ACTOR, lead.id, (l) => ({ set: {}, history: { kind: "note", fromStatus: l.status, toStatus: l.status } }), {
          clearDoNotCall: true,
        }),
      ),
    ).rejects.toThrow(ForbiddenError);
    expect((await storedLead(lead.id)).doNotCall).toBe(true);
  });

  it("unit 3.1a: cancels the lead's open Call back, Send info and Follow up tasks with one timeline row; Custom stays open", async () => {
    const { lead, org, id } = await matchedCall();
    const due = new Date(Date.now() + 86_400_000);
    const made = await db()
      .insert(tasks)
      .values(
        (["call_back", "follow_up", "custom"] as const).map((type) => ({
          leadId: lead.id,
          organizationId: org.id,
          ownerId: sehar.id,
          createdById: sehar.id,
          type,
          title: type === "custom" ? "Send the card" : type,
          dueAt: due,
        })),
      )
      .returning();

    const { events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: DNC Request" })));
    const after = await db().select().from(tasks).where(eq(tasks.leadId, lead.id));
    const byType = Object.fromEntries(after.map((t) => [t.type, t]));
    expect(byType.call_back).toMatchObject({ status: "cancelled", cancelReason: "do_not_call" });
    expect(byType.follow_up).toMatchObject({ status: "cancelled", cancelReason: "do_not_call" });
    expect(byType.custom).toMatchObject({ status: "open", cancelReason: null });
    expect(after).toHaveLength(made.length);
    const cancelledRows = (await historyOf(lead.id)).filter((h) => h.kind === "task_cancelled");
    expect(cancelledRows).toHaveLength(1);
    expect(cancelledRows[0]).toMatchObject({ source: "justcall", changedById: null });
    expect(cancelledRows[0].note?.split("\n")[0]).toBe("Cancelled 2 open tasks: the lead is do not call");
    expect(events.filter((e) => e.type === "task.changed")).toEqual([
      expect.objectContaining({ leadId: lead.id, ownerIds: [sehar.id] }),
    ]);
  });

  it("unit 2.4b: pauses the other leads with the lead's phone, with JustCall as the author, and tells their open screens", async () => {
    const { lead, id } = await matchedCall();
    // Added after the call was matched, so the call stays on the first lead.
    const sharer = await makeLead({ phone: lead.phone, repId: eman.id });
    const alreadyDnc = await makeLead({ phone: lead.phone, status: "do_not_call" });
    await expect(assertOutreachAllowed(db(), sharer.lead.id)).resolves.toBeUndefined();

    const { events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: DNC Request" })));
    expect(await storedLead(lead.id)).toMatchObject({ doNotCall: true });
    await expect(assertOutreachAllowed(db(), sharer.lead.id)).rejects.toThrow("paused");
    const [item] = await db().select().from(reviewItems).where(eq(reviewItems.leadId, sharer.lead.id));
    expect(item).toMatchObject({ reason: "dnc_phone", resolvedAt: null });
    expect(item.details).toMatchObject({
      phone: lead.phone,
      doNotCallCount: 1,
      source: "dnc_propagation",
      markedLeadId: lead.id,
      markedById: null,
      markedByName: "JustCall",
      markedVia: "justcall",
    });
    const [note] = await historyOf(sharer.lead.id);
    expect(note).toMatchObject({ kind: "note", source: "justcall", changedById: null });
    expect(note.note).toContain("Outreach paused");
    expect((await storedLead(sharer.lead.id)).version).toBe(sharer.lead.version + 1);
    // A do-not-call lead with the number gets nothing.
    expect(await db().select().from(reviewItems).where(eq(reviewItems.leadId, alreadyDnc.lead.id))).toHaveLength(0);
    const forEman = events.map((e) => eventForViewer(e, eman)).filter(Boolean) as LeadChangeEvent[];
    expect(forEman.find((e) => e.lead.id === sharer.lead.id)).toMatchObject({
      type: "lead.changed",
      lead: { outreachBlock: "dnc_phone_review" },
      change: { kind: "note", actorName: null, source: "justcall" },
    });

    session.user = eman;
    const view = (await listReviewItems({ reason: "dnc_phone" })).groups[0].items.find((i) => i.id === item.id)!;
    // The marked lead is Sehar's: Eman gets no name, no id and no one who marked it.
    expect(view.dncMark).toMatchObject({ visible: false, name: null, leadId: null, byName: null, via: "justcall", day: "today" });
    expect(JSON.stringify(view)).not.toContain(lead.id);
  });

  it("a call to a paused lead still records its disposition, and the pause stays", async () => {
    const { lead, org, id } = await matchedCall();
    await db().insert(reviewItems).values({ organizationId: org.id, leadId: lead.id, reason: "dnc_phone", details: { phone: lead.phone } });
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Not Interested" }));
    // Not interested goes on to Nurture (unit 3.7a); JustCall's own row still says Not interested.
    expect((await storedLead(lead.id)).status).toBe("nurture");
    expect((await callRowsOf(lead.id))[0]).toMatchObject({ kind: "status_change", toStatus: "not_interested", source: "justcall" });
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toThrow();
  });
});

// --- Missed incoming calls --------------------------------------------------------------

describe("which calls are missed", () => {
  it.each(MISSED_CALL_TYPES.map((t) => [t]))("incoming %j is missed", (type) => {
    expect(isMissedIncomingCall("incoming", type, null)).toBe(true);
    expect(isMissedIncomingCall("incoming", type.toUpperCase(), null)).toBe(true);
  });

  it("answered, in-progress and outgoing calls aren't; an unknown type is only with a missed-call reason", () => {
    expect(isMissedIncomingCall("incoming", "answered", null)).toBe(false);
    expect(isMissedIncomingCall("incoming", "In Progress", null)).toBe(false);
    expect(isMissedIncomingCall("outgoing", "unanswered", null)).toBe(false);
    expect(isMissedIncomingCall("outgoing", "missed", AFTER_HOURS)).toBe(false);
    expect(isMissedIncomingCall(null, "missed", null)).toBe(false);
    expect(isMissedIncomingCall("incoming", null, null)).toBe(false);
    expect(isMissedIncomingCall("incoming", "something new", AFTER_HOURS)).toBe(true);
  });

  it("labels the reason short", () => {
    expect(missedCallLabel("missed", AFTER_HOURS)).toBe("After hours");
    expect(missedCallLabel("missed", "Call was not picked by any agent")).toBe("Not picked up");
    expect(missedCallLabel("missed", "Call never rang any of the available agents")).toBe("No agent available");
    expect(missedCallLabel("voicemail", null)).toBe("Voicemail left");
    // JustCall's voicemail sample also says "not picked": the voicemail is what matters.
    expect(missedCallLabel("Voicemail", "Call was not picked by any agent")).toBe("Voicemail left");
    expect(missedCallLabel("Abandoned before ringing", "")).toBe("Hung up before it rang");
    expect(missedCallLabel("missed", null)).toBeNull();
    expect(missedCallLabel("missed", "A brand new reason")).toBe("A brand new reason");
  });
});

describe("a missed incoming call that matches no lead (listed on Calls, not on Review)", () => {
  it("is stored as missed with JustCall's reason, gets no Review item, and is under the Missed filter for admins and the agent", async () => {
    const id = nextCallId();
    const number = phone();
    const { result, events } = await capture(() => deliver(missedIncoming(id, `1${number}`)));
    expect(result.status).toBe(200);
    expect(result.body.detail).toMatch(/missed incoming call matched no lead; no review item/);
    const call = await storedCall(id);
    expect(call).toMatchObject({
      direction: "incoming",
      callType: "missed",
      missed: true,
      missedReason: AFTER_HOURS,
      matchStatus: "unmatched",
      leadId: null,
      durationSeconds: 0,
      agentUserId: sehar.id,
    });
    expect(await itemsFor(call.id)).toHaveLength(0);
    // Still published, so open Calls lists show it (unit 2.3's call.changed).
    expect(events.map((e) => e.type)).toContain("call.changed");

    session.user = admin;
    const missed = await listCalls(q({ missed: true, q: number }));
    expect(missed.rows).toHaveLength(1);
    expect(missed.rows[0]).toMatchObject({
      id: call.id,
      match: "unmatched",
      missed: { label: "After hours" },
      // No Review item, so no Review chip.
      reviewReason: null,
      organization: { state: "none" },
    });
    session.user = sehar;
    expect((await listCalls(q({ missed: true, q: number }))).rows.map((r) => r.id)).toEqual([call.id]);
    session.user = eman;
    expect((await listCalls(q({ q: number }))).rows).toHaveLength(0);
  });

  it("with no CRM agent it is admins' only", async () => {
    const id = nextCallId();
    const number = phone();
    await deliver(missedIncoming(id, `1${number}`, "nobody@properlypr.com"));
    session.user = admin;
    expect((await listCalls(q({ missed: true, q: number }))).rows).toHaveLength(1);
    session.user = sehar;
    expect((await listCalls(q({ missed: true, q: number }))).rows).toHaveLength(0);
  });

  it("a voicemail left by the caller counts as missed", async () => {
    const id = nextCallId();
    const number = phone();
    await deliver(missedIncoming(id, `1${number}`, undefined, { callType: "voicemail", missedReason: "" }));
    const call = await storedCall(id);
    expect(call).toMatchObject({ missed: true, callType: "voicemail", missedReason: null, matchStatus: "unmatched" });
    expect(await itemsFor(call.id)).toHaveLength(0);
    session.user = admin;
    expect((await listCalls(q({ missed: true, q: number }))).rows[0].missed).toEqual({ label: "Voicemail left" });
  });

  it("several matching leads: no Review item either", async () => {
    const shared = phone();
    await makeLead({ phone: shared });
    await makeLead({ phone: shared });
    const id = nextCallId();
    await deliver(missedIncoming(id, `1${shared}`));
    const call = await storedCall(id);
    expect(call).toMatchObject({ missed: true, matchStatus: "multiple", leadId: null });
    expect(await itemsFor(call.id)).toHaveLength(0);
  });

  it("is delivered again under a new request id: still no item", async () => {
    const id = nextCallId();
    const number = phone();
    await deliver(missedIncoming(id, `1${number}`));
    await deliver(missedIncoming(id, `1${number}`));
    expect(await itemsFor((await storedCall(id)).id)).toHaveLength(0);
  });

  it("answered incoming and missed outgoing calls that match no lead still get a Review item (2.1)", async () => {
    const answered = nextCallId();
    await deliver(callCompletedBody(URL_, { id: answered, contactNumber: `1${phone()}`, direction: "Incoming" }));
    const outgoing = nextCallId();
    await deliver(callCompletedBody(URL_, { id: outgoing, contactNumber: `1${phone()}`, direction: "Outgoing", callType: "unanswered", duration: 0 }));
    for (const id of [answered, outgoing]) {
      const call = await storedCall(id);
      expect(call.missed).toBe(false);
      expect((await itemsFor(call.id)).map((i) => i.reason)).toEqual(["unmatched_call"]);
    }
  });

  it("Download CSV says it was missed, and why", async () => {
    const id = nextCallId();
    const number = phone();
    await deliver(missedIncoming(id, `1${number}`));
    session.user = admin;
    const rows = parseCsv((await exportCallsCsv(q({ missed: true, q: number }))).csv);
    expect(rows).toHaveLength(2);
    expect(rows[1][CALL_CSV_COLUMNS.indexOf("Missed")]).toBe("Yes (After hours)");
    expect(rows[1][CALL_CSV_COLUMNS.indexOf("Match")]).toBe("No organization");
  });
});

describe("a missed incoming call that matches a lead", () => {
  it("gets a \"Missed call from …\" timeline entry by JustCall, published live, and changes no status", async () => {
    const { lead } = await makeLead({ repId: sehar.id, status: "interested" });
    const id = nextCallId();
    const { events } = await capture(() => deliver(missedIncoming(id, `1${lead.phone}`)));
    const after = await storedLead(lead.id);
    expect(after.status).toBe("interested");
    expect(after.version).toBe(lead.version + 1);
    const [row] = await historyOf(lead.id);
    const number = `(${lead.phone!.slice(0, 3)}) ${lead.phone!.slice(3, 6)}-${lead.phone!.slice(6)}`;
    expect(row).toMatchObject({ kind: "note", fromStatus: "interested", toStatus: "interested", source: "justcall", changedById: null });
    expect(row.note).toBe(`Missed call from ${number}, Dec 19, 2026, 2:58 PM ET (After hours: ${AFTER_HOURS}).`);
    const event = events.find((e): e is LeadChangeEvent => e.type === "lead.changed");
    expect(event?.change).toMatchObject({ kind: "note", source: "justcall", actorName: null });
    expect(eventForViewer(event!, sehar)?.type).toBe("lead.changed");

    const call = await storedCall(id);
    expect(call).toMatchObject({ missed: true, matchStatus: "matched", leadId: lead.id });
    expect(await itemsFor(call.id)).toHaveLength(0);
    session.user = sehar;
    const panel = await listLeadCalls(lead.id);
    expect(panel.calls[0]).toMatchObject({ id: call.id, missed: { label: "After hours" } });
    expect((await listCalls(q({ missed: true, q: lead.phone! }))).rows.map((r) => r.id)).toEqual([call.id]);

    // A repeat of the completed event adds no second entry.
    await deliver(missedIncoming(id, `1${lead.phone}`));
    expect((await historyOf(lead.id)).filter((h) => h.note?.startsWith("Missed call from"))).toHaveLength(1);
  });

  it("a disposition JustCall sends for a missed call applies as usual", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const id = nextCallId();
    await deliver(missedIncoming(id, `1${lead.phone}`));
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Callback Requested" }));
    expect((await storedLead(lead.id)).status).toBe("callback_requested");
  });

  it("on a do-not-call lead, the entry says so and the flag stays", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    const id = nextCallId();
    await deliver(missedIncoming(id, `1${lead.phone}`));
    const [row] = await historyOf(lead.id);
    expect(row.note).toMatch(/^Missed call from .*\. Call received for a do-not-call lead\. JustCall call by Sehar\. Don't call back\.$/);
    expect(await storedLead(lead.id)).toMatchObject({ status: "do_not_call", doNotCall: true });
  });
});

// --- Unit 3.7a-1: a disposition is the rep's log of the call (done rules follow-up.md 1, 3, 6) ---

describe("a disposition drives the follow-up track", () => {
  async function tracksOf(leadId: string) {
    return db().select().from(leadTracks).where(eq(leadTracks.leadId, leadId));
  }
  async function openStepsOf(leadId: string) {
    return (await db().select().from(tasks).where(eq(tasks.leadId, leadId))).filter((t) => t.status === "open" && t.trackId);
  }

  it("No Answer starts the No answer track on the call's day, with the step for the lead's rep", async () => {
    const { lead, id, call } = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: No Answer" }));
    const [track] = await tracksOf(lead.id);
    expect(track).toMatchObject({ kind: "no_answer", status: "active", dayOne: easternDate(call.startedAt!), startedById: sehar.id });
    const [step] = await openStepsOf(lead.id);
    expect(step).toMatchObject({ title: "No answer: Day 3 call, new time of day", ownerId: sehar.id, createdById: null });
    // JustCall's row is the rep's log; the CRM adds only its track row.
    const rows = await historyOf(lead.id);
    expect(rows.map((r) => [r.kind, r.source])).toEqual([
      ["track_started", "crm"],
      ["status_change", "justcall"],
    ]);
  });

  it("the same disposition on the next call still lands on the timeline, and is that step's outcome", async () => {
    const { lead, id } = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: No Answer" }));
    const [first] = await openStepsOf(lead.id);
    const second = nextCallId();
    await deliver(callCompletedBody(URL_, { id: second, contactNumber: `1${lead.phone}`, agentEmail: "sehar@properlypr.com", date: easternDate() }));
    await db().update(tasks).set({ dueAt: new Date(Date.now() - 3600_000) }).where(eq(tasks.id, first.id));
    await deliver(callUpdatedBody(URL_, { id: second, disposition: "ProperlyPR Sales: Voicemail Left" }));
    const rows = await callRowsOf(lead.id);
    expect(rows[0].note).toBe("JustCall disposition 'ProperlyPR Sales: Voicemail Left' set by Sehar.");
    const [step] = await openStepsOf(lead.id);
    expect(step.title).toBe("No answer: Day 6 call, new time of day");
    await deliver(
      callCompletedBody(URL_, { id: nextCallId(), contactNumber: `1${lead.phone}`, agentEmail: "sehar@properlypr.com", date: easternDate() }),
    );
    const third = callIds;
    await db().update(tasks).set({ dueAt: new Date(Date.now() - 3600_000) }).where(eq(tasks.id, step.id));
    await deliver(callUpdatedBody(URL_, { id: third, disposition: "ProperlyPR Sales: Voicemail Left" }));
    expect((await callRowsOf(lead.id))[0].note).toBe("JustCall disposition 'ProperlyPR Sales: Voicemail Left' set by Sehar; the status was already Voicemail.");
    expect((await storedLead(lead.id)).status).toBe("closed_for_now");
  });

  it("Email Requested set in JustCall after the rep logged it in the CRM keeps the step the CRM set", async () => {
    const { lead, id } = await matchedCall();
    session.user = sehar;
    await changeLeadStatus(lead.id, "email_requested", "Wants the pricing");
    const [step] = await openStepsOf(lead.id);
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Email Requested" }));
    expect((await openStepsOf(lead.id)).map((s) => s.id)).toEqual([step.id]);
    expect(await tracksOf(lead.id)).toHaveLength(1);
    // JustCall's row is still on the timeline.
    expect((await callRowsOf(lead.id))[0].note).toMatch(/^JustCall disposition 'ProperlyPR Sales: Email Requested' set by Sehar; the status was already Email requested\./);
  });

  it("No Answer set in JustCall for the final call the rep already logged leaves the lead in Closed for now", async () => {
    const { lead, id } = await matchedCall();
    session.user = sehar;
    const dayCame = async () => {
      const [step] = await openStepsOf(lead.id);
      await db().update(tasks).set({ dueAt: new Date(Date.now() - 86_400_000) }).where(eq(tasks.id, step.id));
    };
    await changeLeadStatus(lead.id, "no_answer", "Day 1");
    await dayCame();
    await changeLeadStatus(lead.id, "no_answer", "Day 3");
    await dayCame();
    await changeLeadStatus(lead.id, "no_answer", "Day 6, last try");
    expect((await storedLead(lead.id)).status).toBe("closed_for_now");

    const { events } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: No Answer" })));
    expect((await storedLead(lead.id)).status).toBe("closed_for_now");
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["finished"]);
    expect(await openStepsOf(lead.id)).toHaveLength(0);
    // JustCall's row, then the CRM's row moving it back; both published live, the last with Closed for now.
    const rows = await historyOf(lead.id);
    expect(rows.slice(0, 2).map((r) => [r.kind, r.source, r.toStatus])).toEqual([
      ["track_step", "crm", "closed_for_now"],
      ["status_change", "justcall", "no_answer"],
    ]);
    const last = events.filter((e): e is LeadChangeEvent => e.type === "lead.changed").at(-1);
    expect(last?.lead.status).toBe("closed_for_now");
  });

  it("Gatekeeper (not mapped) and Wrong number start no track", async () => {
    const a = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id: a.id, disposition: "ProperlyPR Sales: Gatekeeper" }));
    const b = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id: b.id, disposition: "ProperlyPR Sales: Wrong / Bad Number" }));
    expect(await tracksOf(a.lead.id)).toHaveLength(0);
    expect(await tracksOf(b.lead.id)).toHaveLength(0);
  });

  it("Interested / Qualified stops a running track and cancels its step", async () => {
    const { lead, id } = await matchedCall();
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Email Requested" }));
    const [step] = await openStepsOf(lead.id);
    expect(step.title).toBe("Email requested: Send the email within 15 min");
    await deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Interested / Qualified" }));
    expect((await tracksOf(lead.id))[0]).toMatchObject({ status: "stopped" });
    expect(await openStepsOf(lead.id)).toHaveLength(0);
    expect((await historyOf(lead.id))[0]).toMatchObject({ kind: "track_ended", source: "crm" });
  });
});
