import { readFileSync } from "node:fs";
import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, leadStatusHistory, leads, organizations, reviewItems, users, type User } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { callReviewTitle, formatCallDuration, safeRecordingUrl } from "@/lib/call-review";
import type { ReviewItemView } from "@/lib/import-types";
import type { LeadStatus } from "@/lib/status-values";
import {
  applyAttachedCall,
  attachCallToLead,
  getCallForNewOrganization,
  markCallWrongNumber,
} from "@/server/call-review";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import { handleJustCallWebhook } from "@/server/justcall";
import { createOrganization } from "@/server/organizations";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { trashOrganization } from "@/server/trash";
import { setupTestDb } from "../helpers/db";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail } from "../helpers/session";

/**
 * Unit 2.2: sorting out calls that matched no lead or several, on Review.
 *
 * Calls arrive through the real webhook function (signed like JustCall's),
 * against a seeded in-memory database, and every server function runs through
 * the REAL requireUser() in src/server/auth.ts: only Auth.js's cookie
 * decryption is replaced (the session names a user id), so an approved admin,
 * the agent rep, another rep and a pending user are each decided by their row
 * in `users`, exactly as in the app (as in user-admin.test.ts).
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
const SECRET = "call-review-test-secret";
const URL_ = "https://crm.example.test/api/justcall/webhook";
const ENV = { JUSTCALL_WEBHOOK_SECRET: SECRET, JUSTCALL_WEBHOOK_URL: URL_ };
const RECORDING = "https://callingservice.justcall.io/api/create_s3presigned_url.php?recsid=RE0001";

type Person = Awaited<ReturnType<typeof userByEmail>>;
let admin: Person;
let sehar: Person;
let eman: Person;
let pending: User;
let n = 0;
let callIds = 700_000;

function as(user: { id: string } | null) {
  session.userId = user?.id ?? null;
}

/** A fresh ten-digit number nobody in the seed has. */
function phone(): string {
  n++;
  return `313888${String(n).padStart(4, "0")}`;
}

async function makeLead(values: { phone?: string | null; repId?: string | null; status?: LeadStatus; doNotCall?: boolean } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Callreview org ${String.fromCharCode(97 + (n % 26))}${++n}`, assignedRepId: values.repId ?? null })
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
  const response = await handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_ })) },
    {
      env: ENV,
      db: async () => db(),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
  );
  expect(response.status).toBe(200);
  return response;
}

/**
 * A call JustCall reports (completed, then updated with a disposition) whose
 * number is `number`, by `agentEmail`. Returns its Review item (if any) and
 * its call row.
 */
async function callIn(options: {
  number?: string;
  agentEmail?: string;
  agentName?: string;
  direction?: "Incoming" | "Outgoing";
  disposition?: string;
  notes?: string;
  recording?: string;
}) {
  const id = ++callIds;
  const number = options.number ?? phone();
  await deliver(
    callCompletedBody(URL_, {
      id,
      contactNumber: `1${number}`,
      agentEmail: options.agentEmail ?? "sehar@properlypr.com",
      agentName: options.agentName,
      direction: options.direction,
      recording: options.recording,
    }),
  );
  if (options.disposition !== undefined || options.notes !== undefined) {
    await deliver(callUpdatedBody(URL_, { id, disposition: options.disposition, notes: options.notes }));
  }
  const [call] = await db()
    .select()
    .from(calls)
    .where(and(eq(calls.source, "justcall"), eq(calls.justcallCallId, String(id))));
  const [item] = await db()
    .select()
    .from(reviewItems)
    .where(sql`${reviewItems.details} ->> 'callId' = ${call.id}`);
  return { justcallId: id, number, call, item };
}

async function storedCall(id: string) {
  const [row] = await db().select().from(calls).where(eq(calls.id, id));
  return row;
}

async function storedItem(id: string) {
  const [row] = await db().select().from(reviewItems).where(eq(reviewItems.id, id));
  return row;
}

async function storedLead(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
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

/** The item as `user` sees it on Review (filtered to its reason), or undefined. */
async function reviewItemAs(user: { id: string }, itemId: string): Promise<ReviewItemView | undefined> {
  as(user);
  const [item] = await db().select({ reason: reviewItems.reason }).from(reviewItems).where(eq(reviewItems.id, itemId));
  const { groups } = await listReviewItems({ reason: item.reason });
  return groups.flatMap((g) => g.items).find((i) => i.id === itemId);
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  [pending] = await db()
    .insert(users)
    .values({ email: "waiting.callreview@properlypr.com", name: "Waiting", role: "rep", status: "pending" })
    .returning();
});

beforeEach(() => {
  as(null);
});

// --- What Review shows -----------------------------------------------------------

describe("calls on Review: what they show and to whom", () => {
  it("an unmatched call shows the call itself to an admin and the agent's rep, not to another rep or a pending user", async () => {
    const { item, call, number } = await callIn({
      direction: "Incoming",
      disposition: "Interested",
      notes: "Asked about pricing.",
    });
    expect(item.reason).toBe("unmatched_call");

    for (const user of [admin, sehar]) {
      const seen = await reviewItemAs(user, item.id);
      expect(seen?.canResolve).toBe(true);
      expect(seen?.call).toEqual({
        callId: call.id,
        phone: number,
        // Unit 2.17: JustCall's name for the other party (`contact_name`).
        contactName: "Pat Doe",
        direction: "incoming",
        agent: "Sehar",
        agentIsUser: true,
        startedAt: "2026-12-19T14:34:13.000Z",
        durationSeconds: 633,
        disposition: "Interested",
        notes: "Asked about pricing.",
        recordingUrl: RECORDING,
        candidateCount: 0,
        candidates: [],
      });
      expect(callReviewTitle("unmatched_call", seen!.call!)).toBe(
        `Call from (${number.slice(0, 3)}) ${number.slice(3, 6)}-${number.slice(6)} matched no organization`,
      );
    }
    expect(await reviewItemAs(eman, item.id)).toBeUndefined();
    as(pending);
    await expect(listReviewItems({})).rejects.toThrow("NEXT_REDIRECT /pending");
    as(null);
    await expect(listReviewItems({})).rejects.toThrow("NEXT_REDIRECT /sign-in");
  });

  it("an unknown agent's call shows the raw agent email, to admins only; a call without a recording has no link", async () => {
    const { item } = await callIn({ agentEmail: "Temp.Caller@Gmail.com", agentName: "Temp Caller", recording: "" });
    const seen = await reviewItemAs(admin, item.id);
    expect(seen?.call).toMatchObject({ agent: "temp.caller@gmail.com", agentIsUser: false, recordingUrl: null, disposition: null });
    expect(await reviewItemAs(sehar, item.id)).toBeUndefined();
    expect(await reviewItemAs(eman, item.id)).toBeUndefined();
  });

  it("a recording URL that isn't http or https is never offered as a link", async () => {
    const { item } = await callIn({ recording: "javascript:alert(1)" });
    expect((await reviewItemAs(admin, item.id))?.call?.recordingUrl).toBeNull();
  });

  it("several matches list the candidates: every name for an admin; for the rep, their own and unassigned ones, others without a name", async () => {
    const shared = phone();
    const mine = await makeLead({ phone: shared, repId: sehar.id });
    const theirs = await makeLead({ phone: shared, repId: eman.id });
    const open = await makeLead({ phone: shared, repId: null, doNotCall: true });
    const gone = await makeLead({ phone: shared, repId: sehar.id });
    const { item } = await callIn({ number: shared, direction: "Outgoing", disposition: "Voicemail" });
    expect(item.reason).toBe("multi_match_call");
    as(admin);
    await trashOrganization(gone.org.id);

    const forAdmin = await reviewItemAs(admin, item.id);
    expect(forAdmin?.call?.candidateCount).toBe(4);
    expect(forAdmin?.call?.candidates.map((c) => c.organizationName)).toEqual([mine.org.name, theirs.org.name, open.org.name]);
    expect(forAdmin?.call?.candidates[2]).toMatchObject({ visible: true, doNotCall: true, assignedRepName: null, status: "new" });
    expect(callReviewTitle("multi_match_call", forAdmin!.call!)).toBe(
      `Call to (${shared.slice(0, 3)}) ${shared.slice(3, 6)}-${shared.slice(6)} matches 4 organizations`,
    );

    const forRep = await reviewItemAs(sehar, item.id);
    expect(forRep?.call?.candidates).toEqual([
      expect.objectContaining({ visible: true, leadId: mine.lead.id, organizationName: mine.org.name, assignedRepName: "Sehar" }),
      { visible: false, leadId: null, organizationId: null, organizationName: null, status: null, assignedRepName: null, doNotCall: null },
      expect.objectContaining({ visible: true, leadId: open.lead.id, organizationName: open.org.name }),
    ]);
    // Never another rep's organization name or id, anywhere in what the rep gets.
    const sent = JSON.stringify(forRep);
    expect(sent).not.toContain(theirs.org.name);
    expect(sent).not.toContain(theirs.lead.id);
    expect(await reviewItemAs(eman, item.id)).toBeUndefined();
  });
});

// --- Attach to lead --------------------------------------------------------------

describe("Attach to lead", () => {
  it("an admin attaches an unmatched call: the disposition applies as a live match would, the item is resolved and the change is published", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { item, call } = await callIn({ disposition: "Interested", notes: "Wants the case studies." });
    as(admin);
    const { result, events } = await capture(() => attachCallToLead(item.id, lead.id));
    expect(result).toMatchObject({ itemId: item.id, leadId: lead.id, lead: { id: lead.id, status: "interested" } });

    const after = await storedLead(lead.id);
    expect(after).toMatchObject({ status: "interested", assignedRepId: sehar.id, doNotCall: false, version: lead.version + 1 });
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({
      kind: "status_change",
      fromStatus: "new",
      toStatus: "interested",
      source: "justcall",
      changedById: admin.id,
    });
    expect(row.note).toBe("JustCall disposition 'Interested' set by Sehar, attached by Waleed.\nCall notes: Wants the case studies.");

    expect(await storedCall(call.id)).toMatchObject({
      leadId: lead.id,
      matchStatus: "matched",
      resolution: "attached",
      handledDisposition: "Interested",
      timelineNotes: "Wants the case studies.",
    });
    expect(await storedItem(item.id)).toMatchObject({ resolvedById: admin.id, resolvedAt: expect.any(Date) });
    expect(await reviewItemAs(admin, item.id)).toBeUndefined();

    expect(events).toHaveLength(1);
    const event = events[0] as LeadChangeEvent;
    expect(event.change).toMatchObject({ id: row.id, toStatus: "interested", source: "justcall", actorName: "Waleed" });
    expect(eventForViewer(event, sehar)?.type).toBe("lead.changed");
    expect(eventForViewer(event, eman)).toBeNull();
  });

  it("goes through the webhook's own code (applyCallToLead), not a copy of it", () => {
    const source = readFileSync("src/server/call-review.ts", "utf8");
    expect(source).toMatch(/applyCallToLead\(tx, person, call, \{ newlyMatched: true, attachedBy: name \}\)/);
    expect(source).not.toMatch(/statusForDisposition|normalizeDisposition/);
    const webhook = readFileSync("src/server/justcall.ts", "utf8");
    expect(webhook).toMatch(/applyCallToLead\(tx, JUSTCALL_ACTOR, call, \{ newlyMatched \}\)/);
  });

  it("the agent's rep attaches to their own or an unassigned lead, never to another rep's (not found, nothing changes)", async () => {
    const own = await makeLead({ repId: sehar.id });
    const open = await makeLead({ repId: null });
    const theirs = await makeLead({ repId: eman.id });
    const first = await callIn({ disposition: "No answer" });
    const second = await callIn({ disposition: "Voicemail" });

    as(sehar);
    await expect(attachCallToLead(first.item.id, theirs.lead.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await storedLead(theirs.lead.id)).toMatchObject({ status: "new", version: theirs.lead.version });
    expect(await storedItem(first.item.id)).toMatchObject({ resolvedAt: null });
    expect(await storedCall(first.call.id)).toMatchObject({ matchStatus: "unmatched", leadId: null, resolution: null });

    await attachCallToLead(first.item.id, own.lead.id);
    await attachCallToLead(second.item.id, open.lead.id);
    expect((await storedLead(own.lead.id)).status).toBe("no_answer");
    // Unit 2.11: the agent's call claims the unassigned lead for the agent (Sehar).
    expect(await storedLead(open.lead.id)).toMatchObject({ status: "voicemail", assignedRepId: sehar.id });
    // The follow-up track rows (unit 3.7a) come after the call's own rows.
    const [claim, disposition] = (await historyOf(open.lead.id)).filter((r) => !r.kind.startsWith("track_"));
    expect(claim).toMatchObject({ kind: "assignment", note: "Assigned to Sehar by their call", changedById: sehar.id, source: "justcall" });
    expect(disposition).toMatchObject({ kind: "status_change", changedById: sehar.id, source: "justcall" });
    // The lead she already had keeps her, with no assignment row.
    expect((await historyOf(own.lead.id)).some((r) => r.kind === "assignment")).toBe(false);
  });

  it("another rep gets ForbiddenError even for a lead they could see; a pending or signed-out person is sent away", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    const { item, call } = await callIn({ disposition: "Interested" });
    as(eman);
    await expect(attachCallToLead(item.id, lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(markCallWrongNumber(item.id)).rejects.toBeInstanceOf(ForbiddenError);
    as(pending);
    await expect(attachCallToLead(item.id, lead.id)).rejects.toThrow("NEXT_REDIRECT /pending");
    await expect(markCallWrongNumber(item.id)).rejects.toThrow("NEXT_REDIRECT /pending");
    as(null);
    await expect(attachCallToLead(item.id, lead.id)).rejects.toThrow("NEXT_REDIRECT /sign-in");
    expect(await storedLead(lead.id)).toMatchObject({ status: "new" });
    expect(await storedCall(call.id)).toMatchObject({ matchStatus: "unmatched", resolution: null });
    expect(await storedItem(item.id)).toMatchObject({ resolvedAt: null });
  });

  it("an unknown agent's call is for admins only", async () => {
    const { lead } = await makeLead({ repId: null });
    const { item } = await callIn({ agentEmail: "someone@elsewhere.com" });
    as(sehar);
    await expect(attachCallToLead(item.id, lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    as(admin);
    await expect(attachCallToLead(item.id, lead.id)).resolves.toMatchObject({ leadId: lead.id });
  });

  it("picks one of several matches and leaves the others alone", async () => {
    const shared = phone();
    const a = await makeLead({ phone: shared, repId: sehar.id });
    const b = await makeLead({ phone: shared, repId: null });
    const { item, call } = await callIn({ number: shared, disposition: "Meeting booked" });
    as(sehar);
    await attachCallToLead(item.id, b.lead.id);
    expect((await storedLead(b.lead.id)).status).toBe("meeting_booked");
    expect(await storedLead(a.lead.id)).toMatchObject({ status: "new", version: a.lead.version });
    expect(await storedCall(call.id)).toMatchObject({ matchStatus: "matched", leadId: b.lead.id, resolution: "attached" });
  });

  it("keeps do-not-call: attaching to a flagged lead notes the call and keeps the flag; a do-not-call disposition sets it", async () => {
    const flagged = await makeLead({ status: "do_not_call", repId: sehar.id });
    const first = await callIn({ disposition: "Interested" });
    as(sehar);
    await attachCallToLead(first.item.id, flagged.lead.id);
    const after = await storedLead(flagged.lead.id);
    expect(after).toMatchObject({ doNotCall: true, status: "interested" });
    const notes = (await historyOf(flagged.lead.id)).map((r) => r.note);
    expect(notes).toContain("Call received for a do-not-call lead. JustCall call by Sehar, attached by Sehar.");
    expect(notes).toContain("JustCall disposition 'Interested' set by Sehar, attached by Sehar.");

    const plain = await makeLead({ repId: sehar.id });
    const second = await callIn({ disposition: "Do not call" });
    await attachCallToLead(second.item.id, plain.lead.id);
    expect(await storedLead(plain.lead.id)).toMatchObject({ status: "do_not_call", doNotCall: true });
    expect((await historyOf(plain.lead.id))[0]).toMatchObject({ marksDoNotCall: true, source: "justcall", changedById: sehar.id });
  });

  it("a call with nothing to apply yet still shows on the timeline, and a later disposition from JustCall applies to the attached lead", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { item, call, justcallId, number } = await callIn({ direction: "Outgoing" });
    as(admin);
    const { events } = await capture(() => attachCallToLead(item.id, lead.id));
    expect(events).toHaveLength(1);
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", source: "justcall", changedById: admin.id });
    expect(row.note).toBe(
      `JustCall call to (${number.slice(0, 3)}) ${number.slice(3, 6)}-${number.slice(6)} by Sehar, Dec 19, 2026, 9:34 AM ET, attached by Waleed.`,
    );
    expect((await storedLead(lead.id)).status).toBe("new");

    await deliver(callUpdatedBody(URL_, { id: justcallId, disposition: "Interested" }));
    expect((await storedLead(lead.id)).status).toBe("interested");
    expect((await historyOf(lead.id))[0]).toMatchObject({ changedById: null, note: "JustCall disposition 'Interested' set by Sehar." });
    expect(await storedCall(call.id)).toMatchObject({ handledDisposition: "Interested" });
  });

  it("an unmapped disposition or notes alone are noted with who attached the call", async () => {
    const one = await makeLead({ repId: sehar.id });
    const two = await makeLead({ repId: sehar.id });
    const unmapped = await callIn({ disposition: "Sales: Lead" });
    const notesOnly = await callIn({ notes: "Call back after 3." });
    as(admin);
    await attachCallToLead(unmapped.item.id, one.lead.id);
    await attachCallToLead(notesOnly.item.id, two.lead.id);
    expect((await historyOf(one.lead.id))[0].note).toBe(
      "JustCall disposition 'Sales: Lead' is not mapped to a status. Call by Sehar, attached by Waleed.",
    );
    expect((await historyOf(two.lead.id))[0].note).toBe("JustCall call notes (Sehar, attached by Waleed): Call back after 3.");
  });
});

// --- Once only -------------------------------------------------------------------

describe("each call is sorted out once", () => {
  it("the second person to act is told it was already sorted out, and nothing is applied twice", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const other = await makeLead({ repId: sehar.id });
    const { item, call } = await callIn({ disposition: "Interested" });
    // Both have Review open with the item on it.
    expect(await reviewItemAs(admin, item.id)).toBeDefined();
    expect(await reviewItemAs(sehar, item.id)).toBeDefined();

    as(admin);
    await attachCallToLead(item.id, lead.id);
    const rows = (await historyOf(lead.id)).length;

    as(sehar);
    const late = attachCallToLead(item.id, other.lead.id);
    await expect(late).rejects.toBeInstanceOf(ConflictError);
    await expect(attachCallToLead(item.id, other.lead.id)).rejects.toThrow(/^Already sorted out by Waleed \(.+ ET\)\. Nothing was changed\.$/);
    await expect(markCallWrongNumber(item.id)).rejects.toBeInstanceOf(ConflictError);
    await expect(resolveReviewItem(item.id)).rejects.toBeInstanceOf(NotFoundError);
    as(admin);
    await expect(attachCallToLead(item.id, lead.id)).rejects.toThrow(/^You already sorted this call out/);

    expect(await historyOf(lead.id)).toHaveLength(rows);
    expect(await storedLead(other.lead.id)).toMatchObject({ status: "new", version: other.lead.version });
    expect(await storedCall(call.id)).toMatchObject({ leadId: lead.id, resolution: "attached" });
  });

  it("two attaches at the same moment: one wins, the other is refused, the disposition applies once", async () => {
    const a = await makeLead({ repId: null });
    const b = await makeLead({ repId: null });
    const { item, call } = await callIn({ disposition: "Meeting booked" });
    as(admin);
    const results = await Promise.allSettled([attachCallToLead(item.id, a.lead.id), attachCallToLead(item.id, b.lead.id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ConflictError);
    const winner = (await storedCall(call.id)).leadId;
    const loser = winner === a.lead.id ? b : a;
    expect((await storedLead(winner!)).status).toBe("meeting_booked");
    expect(await storedLead(loser.lead.id)).toMatchObject({ status: "new", version: loser.lead.version });
    expect((await historyOf(winner!)).filter((r) => r.toStatus === "meeting_booked" && r.kind === "status_change")).toHaveLength(1);
  });

  it("Mark resolved, then attach or wrong number: refused, the call untouched", async () => {
    const { lead } = await makeLead({ repId: null });
    const { item, call } = await callIn({ disposition: "Interested" });
    as(sehar);
    await resolveReviewItem(item.id);
    await expect(attachCallToLead(item.id, lead.id)).rejects.toBeInstanceOf(ConflictError);
    await expect(markCallWrongNumber(item.id)).rejects.toBeInstanceOf(ConflictError);
    expect(await storedCall(call.id)).toMatchObject({ matchStatus: "unmatched", leadId: null, resolution: null });
    expect((await storedLead(lead.id)).status).toBe("new");
  });

  it("refuses ids that aren't a call item or a lead", async () => {
    const { item } = await callIn({});
    const [csvItem] = await db().insert(reviewItems).values({ reason: "csv_row_invalid", details: { errors: ["x"] } }).returning();
    as(admin);
    await expect(attachCallToLead("not-an-id", item.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(attachCallToLead(item.id, "not-an-id")).rejects.toBeInstanceOf(NotFoundError);
    await expect(attachCallToLead(item.id, "00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
    await expect(attachCallToLead(csvItem.id, (await makeLead()).lead.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(markCallWrongNumber(csvItem.id)).rejects.toBeInstanceOf(NotFoundError);
    // A lead in Trash can't be attached.
    const trashed = await makeLead();
    await trashOrganization(trashed.org.id);
    await expect(attachCallToLead(item.id, trashed.lead.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await storedItem(item.id)).toMatchObject({ resolvedAt: null });
  });
});

// --- Wrong number ----------------------------------------------------------------

describe("Wrong number", () => {
  it("resolves the item and records it on the call; no lead is touched, even among several matches", async () => {
    const shared = phone();
    const a = await makeLead({ phone: shared, repId: sehar.id });
    const b = await makeLead({ phone: shared, repId: eman.id });
    const { item, call } = await callIn({ number: shared, disposition: "Interested" });
    as(sehar);
    const { events } = await capture(() => markCallWrongNumber(item.id));
    expect(events).toHaveLength(0);
    expect(await storedCall(call.id)).toMatchObject({ resolution: "wrong_number", matchStatus: "multiple", leadId: null, handledDisposition: null });
    expect(await storedItem(item.id)).toMatchObject({ resolvedById: sehar.id });
    for (const { lead } of [a, b]) {
      expect(await storedLead(lead.id)).toMatchObject({ status: "new", version: lead.version });
      expect(await historyOf(lead.id)).toHaveLength(0);
    }
    expect(await reviewItemAs(sehar, item.id)).toBeUndefined();
    // Done once: a second time is refused.
    await expect(markCallWrongNumber(item.id)).rejects.toThrow(/^You already sorted this call out/);
  });
});

// --- Add organization from this call -----------------------------------------------

describe("Add organization from this call", () => {
  it("prefills from the call for the agent's rep and an admin, and is unavailable to anyone else", async () => {
    const { call, number } = await callIn({ disposition: "Interested" });
    as(sehar);
    expect(await getCallForNewOrganization(call.id)).toMatchObject({ state: "ready", reason: "unmatched_call", call: { phone: number } });
    as(admin);
    expect((await getCallForNewOrganization(call.id)).state).toBe("ready");
    as(eman);
    expect(await getCallForNewOrganization(call.id)).toMatchObject({ state: "unavailable" });
    expect((await getCallForNewOrganization("nonsense")).state).toBe("unavailable");
    as(pending);
    await expect(getCallForNewOrganization(call.id)).rejects.toThrow("NEXT_REDIRECT /pending");
  });

  it("creates the organization, attaches the call to its new lead (the disposition applies) and resolves the item", async () => {
    const { item, call, number } = await callIn({ disposition: "Meeting booked", notes: "Thursday 2pm." });
    as(sehar);
    const { result, events } = await capture(() =>
      createOrganization({ values: { name: "Callreview Added From Call", phone: number }, fromCallId: call.id }),
    );
    // Unassigned by default since unit 2.3c (1.7 gave it to the person adding it); unit 2.11:
    // the call is Sehar's (a rep), so attaching it to the new unassigned lead claims it for her.
    expect(result).toMatchObject({ state: "created", attachedCall: true, lead: { status: "meeting_booked", assignedRepId: sehar.id } });
    if (result.state !== "created") throw new Error("not created");
    const leadId = result.lead.id;
    expect(await storedLead(leadId)).toMatchObject({ phone: number, status: "meeting_booked", assignedRepId: sehar.id });
    const history = await historyOf(leadId);
    // Unit 3.7c: the disposition is the call's outcome, so the Meeting booked follow-up starts (no meeting time given).
    expect(history.map((r) => r.note)).toEqual([
      expect.stringMatching(/^Meeting booked follow-up started\. No meeting time is saved yet\. First step: Meeting booked: Invite and email within 15 min/),
      "Assigned to Sehar by their call",
      "JustCall disposition 'Meeting booked' set by Sehar, attached by Sehar.\nCall notes: Thursday 2pm.",
      "Added by Sehar.",
    ]);
    expect(await storedCall(call.id)).toMatchObject({ leadId, matchStatus: "matched", resolution: "new_organization" });
    expect(await storedItem(item.id)).toMatchObject({ resolvedById: sehar.id });
    // Unit 3.7c: plus the follow-up step's owner being told (a task event).
    expect(events.filter((e) => e.type === "lead.changed").map((e) => (e as LeadChangeEvent).change.kind)).toEqual([
      "status_change",
      "status_change",
      "assignment",
    ]);
    expect(events.some((e) => e.type === "task.changed")).toBe(true);
  });

  it("still warns about a possible duplicate first; adding anyway attaches", async () => {
    const number = phone();
    const { item, call } = await callIn({ number, disposition: "Interested" });
    // Someone added an organization with this number after the call came in.
    const existing = await makeLead({ phone: number, repId: eman.id });
    as(sehar);
    const first = await createOrganization({ values: { name: "Callreview Dup Check", phone: number }, fromCallId: call.id });
    expect(first).toMatchObject({ state: "duplicates", duplicates: [{ organizationId: null, name: null, reasons: ["phone"] }] });
    expect(await storedItem(item.id)).toMatchObject({ resolvedAt: null });
    const second = await createOrganization({
      values: { name: "Callreview Dup Check", phone: number },
      fromCallId: call.id,
      acknowledgeDuplicates: true,
    });
    expect(second).toMatchObject({ state: "created", attachedCall: true, lead: { status: "interested" } });
    expect(await storedLead(existing.lead.id)).toMatchObject({ status: "new" });
  });

  // Unit 2.3c: the same checks and Review items as any organization added by hand.
  it("puts the new organization on Review like any hand-added one: a do-not-call number pauses outreach", async () => {
    const number = phone();
    const { item, call } = await callIn({ number, disposition: "Interested" });
    // Someone marked do not call with this number after the call came in.
    await makeLead({ phone: number, repId: eman.id, status: "do_not_call" });
    as(sehar);
    const first = await createOrganization({ values: { name: "Callreview Dnc Number", phone: number }, fromCallId: call.id });
    expect(first).toMatchObject({ state: "duplicates", duplicates: [{ organizationId: null, reasons: ["phone"], doNotCall: true }] });
    const added = await createOrganization({
      values: { name: "Callreview Dnc Number", phone: number },
      fromCallId: call.id,
      acknowledgeDuplicates: true,
    });
    expect(added).toMatchObject({
      state: "created",
      attachedCall: true,
      reviewReasons: ["dnc_phone"],
      lead: { status: "interested", assignedRepId: null, outreachBlock: "dnc_phone_review" },
    });
    if (added.state !== "created") throw new Error("not created");
    const [dncItem] = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, added.lead.id), eq(reviewItems.reason, "dnc_phone")));
    expect(dncItem.details).toMatchObject({ phone: number, addedBy: "hand", addedById: sehar.id, fromCallId: call.id });
    expect(dncItem.resolvedAt).toBeNull();
    // The call's own item is sorted out as before.
    expect(await storedItem(item.id)).toMatchObject({ resolvedById: sehar.id });
  });

  it("creates nothing when the person may not sort the call out or it was already sorted out", async () => {
    const countNamed = async (name: string) =>
      (await db().select({ id: organizations.id }).from(organizations).where(eq(organizations.name, name))).length;
    const { call, item } = await callIn({ disposition: "Interested" });
    as(eman);
    await expect(createOrganization({ values: { name: "Callreview Not Theirs" }, fromCallId: call.id })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await countNamed("Callreview Not Theirs")).toBe(0);

    as(admin);
    await markCallWrongNumber(item.id);
    as(sehar);
    await expect(createOrganization({ values: { name: "Callreview Too Late" }, fromCallId: call.id })).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(await countNamed("Callreview Too Late")).toBe(0);
  });

  it("an admin may add it for nobody; giving it to another rep while attaching is refused for a rep", async () => {
    // An admin's own call (unit 2.11: an admin's call never claims), so the new lead stays unassigned.
    const one = await callIn({ disposition: "Interested", agentEmail: "waleed@properlypr.com" });
    as(admin);
    const created = await createOrganization({ values: { name: "Callreview For Nobody" }, assignedRepId: null, fromCallId: one.call.id });
    expect(created).toMatchObject({ state: "created", lead: { assignedRepId: null, status: "interested" } });

    await db().update(users).set({ canAssignReps: true }).where(eq(users.id, sehar.id));
    try {
      const two = await callIn({ disposition: "Interested" });
      as(sehar);
      await expect(
        createOrganization({ values: { name: "Callreview For Eman" }, assignedRepId: eman.id, fromCallId: two.call.id }),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(await storedItem(two.item.id)).toMatchObject({ resolvedAt: null });
    } finally {
      await db().update(users).set({ canAssignReps: false }).where(eq(users.id, sehar.id));
    }
  });
});

// --- The function the user may change --------------------------------------------

describe("applyAttachedCall", () => {
  it("is the one place that decides what attaching does to the lead", async () => {
    const { lead } = await makeLead({ repId: null });
    const { call } = await callIn({ disposition: "No answer" });
    const work = await db().transaction((tx) => applyAttachedCall(tx, admin, { ...call, leadId: lead.id, matchStatus: "matched" }));
    expect(work.set).toMatchObject({ handledDisposition: "No answer" });
    // The disposition, then (unit 2.11) the claim for Sehar, the call's agent, not the admin attaching.
    expect(work.applied).toHaveLength(2);
    expect(work.claimed).toBe(true);
    expect(await storedLead(lead.id)).toMatchObject({ status: "no_answer", assignedRepId: sehar.id });
  });
});

// --- Pure wording -------------------------------------------------------------------

describe("call wording", () => {
  it("titles say what the call is", () => {
    expect(callReviewTitle("unmatched_call", { phone: "6095200900", direction: "incoming", candidateCount: 0 })).toBe(
      "Call from (609) 520-0900 matched no organization",
    );
    expect(callReviewTitle("multi_match_call", { phone: "6095200900", direction: "outgoing", candidateCount: 3 })).toBe(
      "Call to (609) 520-0900 matches 3 organizations",
    );
    expect(callReviewTitle("unmatched_call", { phone: "+44 20 7946 0000", direction: null, candidateCount: 0 })).toBe(
      "Call with +44 20 7946 0000 matched no organization",
    );
    expect(callReviewTitle("unmatched_call", { phone: null, direction: "incoming", candidateCount: 0 })).toBe(
      "Call from an unknown number matched no organization",
    );
  });

  it("durations read as people say them", () => {
    expect(formatCallDuration(45)).toBe("45 s");
    expect(formatCallDuration(633)).toBe("10 min 33 s");
    expect(formatCallDuration(600)).toBe("10 min");
    expect(formatCallDuration(3720)).toBe("1 h 2 min");
    expect(formatCallDuration(null)).toBe("Not known");
  });

  it("only http and https recordings become links", () => {
    expect(safeRecordingUrl(RECORDING)).toBe(RECORDING);
    expect(safeRecordingUrl("javascript:alert(1)")).toBeNull();
    expect(safeRecordingUrl("data:text/html,hi")).toBeNull();
    expect(safeRecordingUrl("not a url")).toBeNull();
    expect(safeRecordingUrl("")).toBeNull();
  });
});

describe("unit 2.2 sends, dials and exports nothing", () => {
  it("the call Review code has no outbound calls (no fetch, no HTTP client, no messaging, no JustCall API)", () => {
    for (const file of [
      "src/server/call-review.ts",
      "src/app/actions/review.ts",
      "src/components/review/call-details.tsx",
      "src/lib/call-review.ts",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/\bfetch\(|from "node:https?"|axios|nodemailer|twilio|messaging|api\.justcall|tel:|sms:|mailto:/i);
    }
    // The Review row's only request is the palette's own search (organizations the person may see).
    const row = readFileSync("src/components/review/call-review-item.tsx", "utf8");
    expect(row.match(/fetch\(`[^`]*`/g)).toEqual(["fetch(`/api/search?q=${encodeURIComponent(term)}`"]);
    expect(row).not.toMatch(/tel:|sms:|mailto:|api\.justcall/i);
  });
});
