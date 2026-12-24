import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadEmails, leadStatusHistory, leads, organizations, outreachLog, reviewItems, sharedMailbox } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { sendDockEmailAction, startDockCallAction } from "@/app/actions/dock";
import { DOCK_REFUSALS, dockPhoneDigits, parseAddressInput, parseDialInput } from "@/lib/dock";
import { dockNotReadyReason, dockReducer, initialDockState } from "@/lib/dialer";
import type { LeadStatus } from "@/lib/status-values";
import { listOutreachLog, searchDock, sendDockEmail, startDockCall } from "@/server/dock";
import {
  AddressUnsubscribedError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  OutreachPausedError,
} from "@/server/errors";
import { SHARED_SENDER_EMAIL, SHARED_SENDER_FROM } from "@/lib/shared-sender";
import { GmailNotConnectedError } from "@/server/gmail-connect";
import { setGoogleClientForTests } from "@/server/google-api";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Unit 2.14: the always-on dock for calling and email (docs/done/dock.md),
 * through the real server functions against a seeded in-memory database,
 * with the in-memory Google of unit 2.10 (tests/helpers/fake-google.ts).
 * JustCall is never contacted by the server (the browser hands the number to
 * the dialer), and Instantly must never be: `fetch` throws if anything tries.
 *
 * - Suggestions: only leads the person may see (rep: own and unassigned;
 *   admin: all), never Trash, never the published email candidate; blocked
 *   leads come back marked.
 * - Rule 3: every refusal (do not call, paused, Trash, do not email, Email
 *   allowed No, unsubscribed address, another rep's lead, published
 *   candidate only) records nothing and asks Google nothing.
 * - Rule 4: a value matching a lead takes that lead's own path (timeline
 *   row, the 2.11 claim, `lead_emails`); one matching nothing is saved to the
 *   person's own history, which a rep sees alone and an admin sees whole.
 * - Rule 5, as superseded by shared-sender.md (unit 2.15): email from the
 *   dock goes only from the shared mailbox, `ProperlyPR <hunza.k@properlypr.com>`,
 *   and the person's own history still names them.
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

const SECRET = "unit-test-auth-secret-0123456789abcdef";
const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let google: FakeGoogle;
let n = 0;
const noFetch = vi.fn(async () => {
  throw new Error("the dock's server side must not make any HTTP request");
});

function unique(label = "dock"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/** This run's block of numbers: each `phone()` is the next one, so no two leads share a number by chance. */
const PHONE_BASE = 4_000_000 + Math.floor(Math.random() * 1000) * 1000;

/** A number no seeded lead has, and no other lead in this file. */
function phone(): string {
  n++;
  return `551${String(PHONE_BASE + n).padStart(7, "0")}`;
}

async function makeLead(
  values: {
    name?: string;
    personName?: string | null;
    status?: LeadStatus;
    doNotCall?: boolean;
    phone?: string | null;
    email?: string | null;
    publishedEmail?: string | null;
    emailAllowed?: "yes" | "no" | "unknown";
    doNotEmail?: boolean;
    repId?: string | null;
    deleted?: boolean;
  } = {},
) {
  const name = values.name ?? `Dock Org ${unique()}`;
  const deletedAt = values.deleted ? new Date() : null;
  const [org] = await db().insert(organizations).values({ name, assignedRepId: values.repId ?? null, deletedAt }).returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Robin Hale" : values.personName,
      phone: values.phone === undefined ? phone() : values.phone,
      workingEmail: values.email === undefined ? `${unique("robin")}@example.org` : values.email,
      publishedEmailCandidate: values.publishedEmail ?? null,
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId ?? null,
      deletedAt,
    })
    .returning();
  return { org, lead, name };
}

async function pause(lead: { id: string; organizationId: string }) {
  await db().insert(reviewItems).values({ leadId: lead.id, organizationId: lead.organizationId, reason: "dnc_phone", details: {} });
}

async function history(leadId: string) {
  return db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(desc(leadStatusHistory.createdAt));
}

async function logRows() {
  return db().select().from(outreachLog);
}

/** Unit 2.15: the one shared mailbox, connected by hunza.k. */
async function connectShared() {
  const done = await connectSharedMailbox(db(), google, await sharedSenderUser(db()));
  expect(done.result).toBe("connected");
}

const draft = { subject: "Quick question", body: "Hi,\n\nDo you have a minute this week?\n\nSehar" };

/** Runs `work`, expects `type` with `message`, and checks nothing was recorded, sent or fetched. */
async function expectRefused(work: () => Promise<unknown>, type: new (...args: never[]) => Error, message?: string) {
  const logBefore = (await logRows()).length;
  const emailsBefore = (await db().select().from(leadEmails)).length;
  const historyBefore = (await db().select().from(leadStatusHistory)).length;
  const googleBefore = google.calls.length;
  const error = await work().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  if (message) expect((error as Error).message).toBe(message);
  expect((await logRows()).length).toBe(logBefore);
  expect((await db().select().from(leadEmails)).length).toBe(emailsBefore);
  expect((await db().select().from(leadStatusHistory)).length).toBe(historyBefore);
  // Google was asked nothing at all, not even for a token.
  expect(google.calls.length).toBe(googleBefore);
  expect(noFetch).not.toHaveBeenCalled();
  return error as Error;
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.stubGlobal("fetch", noFetch);
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  await connectShared();
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  session.user = sehar;
  noFetch.mockClear();
});

describe("typed values", () => {
  it("normalises numbers and addresses", () => {
    expect(parseDialInput("+1 (609) 520-0900")).toBe("6095200900");
    expect(parseDialInput("609 520 09")).toBeNull();
    expect(parseDialInput("+44 20 7946 0958")).toBeNull();
    expect(parseAddressInput("  Pat@Example.ORG ")).toBe("pat@example.org");
    expect(parseAddressInput("pat@example")).toBeNull();
    expect(parseAddressInput("pat smith@example.org")).toBeNull();
    expect(dockPhoneDigits("+1 609 52")).toBe("60952");
    expect(dockPhoneDigits("Hope")).toBeNull();
  });

  it("the dock's own field never dials until JustCall's dialer is ready, and never opens a window instead", () => {
    expect(dockNotReadyReason(initialDockState)).toMatch(/still connecting/);
    expect(dockNotReadyReason({ ...initialDockState, availability: "signed-out" })).toMatch(/Sign in to JustCall/);
    expect(dockNotReadyReason({ ...initialDockState, availability: "ready" })).toBeNull();
    // A number no lead has: the dock follows the call without tying it to any lead.
    const dialled = dockReducer(
      { ...initialDockState, availability: "ready" },
      { type: "dialed", dialed: { leadId: null, label: "(551) 400-0001", number: "+15514000001", at: 1000 } },
    );
    const ringing = dockReducer(dialled, {
      type: "ringing",
      data: { direction: "outbound", from: "+17325550100", to: "+15514000001", call_sid: "CA1" },
      at: 2000,
    });
    expect(ringing.call).toMatchObject({ leadId: null, label: "(551) 400-0001", phase: "ringing" });
  });
});

describe("suggestions (rule 2)", () => {
  it("a rep sees their own and unassigned leads, an admin all; never Trash", async () => {
    const tag = unique("Vis");
    const own = await makeLead({ name: `${tag} Own`, repId: sehar.id });
    const free = await makeLead({ name: `${tag} Free`, repId: null });
    const other = await makeLead({ name: `${tag} Other`, repId: eman.id });
    const trashed = await makeLead({ name: `${tag} Trash`, repId: sehar.id, deleted: true });

    const forRep = (await searchDock(tag, "call")).map((s) => s.leadId);
    expect(forRep.sort()).toEqual([own.lead.id, free.lead.id].sort());

    session.user = admin;
    const forAdmin = (await searchDock(tag, "call")).map((s) => s.leadId);
    expect(forAdmin.sort()).toEqual([own.lead.id, free.lead.id, other.lead.id].sort());
    expect(forAdmin).not.toContain(trashed.lead.id);
  });

  it("matches the organization, the contact, the working email and the phone's digits; at most eight; fills the number or address", async () => {
    const tag = unique("Match");
    const number = phone();
    const lead = await makeLead({ name: `${tag} Hope Center`, personName: `Avery ${tag}`, phone: number, email: `${tag}@hope.example.org`, repId: sehar.id });
    for (const q of [`${tag} Hope`, `Avery ${tag}`, `${tag}@hope`, number.slice(2, 9), `+1 ${number.slice(0, 3)} ${number.slice(3, 6)}`]) {
      const hits = await searchDock(q, "email");
      expect(hits.map((s) => s.leadId), q).toContain(lead.lead.id);
    }
    const [hit] = await searchDock(`${tag} Hope`, "call");
    expect(hit).toMatchObject({ phone: number, workingEmail: `${tag}@hope.example.org`, blocked: null, personName: `Avery ${tag}` });
    expect(hit.phoneDisplay).toBe(`(${number.slice(0, 3)}) ${number.slice(3, 6)}-${number.slice(6)}`);

    for (let i = 0; i < 10; i++) await makeLead({ name: `${tag} Many ${i}`, repId: null });
    expect(await searchDock(`${tag} Many`, "call")).toHaveLength(8);
    expect(await searchDock("a", "call")).toEqual([]);
  });

  it("never offers the published email candidate as an address", async () => {
    const tag = unique("cand");
    const lead = await makeLead({ name: `Cand Org ${tag}`, email: null, publishedEmail: `${tag}@published.example.org`, repId: sehar.id });
    expect(await searchDock(`${tag}@published`, "email")).toEqual([]);
    const [byName] = await searchDock(`Cand Org ${tag}`, "email");
    expect(byName).toMatchObject({ leadId: lead.lead.id, workingEmail: null, blocked: "No working email" });
    expect(JSON.stringify(byName)).not.toContain("published.example.org");
  });

  it("blocked leads come back marked (and the dock won't let them be picked)", async () => {
    const tag = unique("Blk");
    const dnc = await makeLead({ name: `${tag} Dnc`, status: "do_not_call", repId: sehar.id });
    const paused = await makeLead({ name: `${tag} Paused`, repId: sehar.id });
    await pause(paused.lead);
    const noPhone = await makeLead({ name: `${tag} Nophone`, phone: null, repId: sehar.id });
    const dne = await makeLead({ name: `${tag} Dne`, doNotEmail: true, repId: sehar.id });
    const notAllowed = await makeLead({ name: `${tag} Notallowed`, emailAllowed: "no", repId: sehar.id });
    const shared = `${unique("gone")}@example.org`;
    await makeLead({ name: `${tag} Elsewhere`, email: shared, doNotEmail: true, repId: eman.id });
    const unsubscribed = await makeLead({ name: `${tag} Unsub`, email: shared, repId: sehar.id });
    const fine = await makeLead({ name: `${tag} Fine`, repId: sehar.id });

    const call = new Map((await searchDock(tag, "call")).map((s) => [s.leadId, s.blocked]));
    expect(call.get(dnc.lead.id)).toBe("Do not call");
    expect(call.get(paused.lead.id)).toBe("Outreach paused");
    expect(call.get(noPhone.lead.id)).toBe("No phone number");
    expect(call.get(dne.lead.id)).toBeNull(); // do not email doesn't stop calls
    expect(call.get(fine.lead.id)).toBeNull();

    const email = new Map((await searchDock(tag, "email")).map((s) => [s.leadId, s.blocked]));
    expect(email.get(dnc.lead.id)).toBe("Do not call");
    expect(email.get(paused.lead.id)).toBe("Outreach paused");
    expect(email.get(dne.lead.id)).toBe("Do not email");
    expect(email.get(notAllowed.lead.id)).toBe("Email allowed: No");
    expect(email.get(unsubscribed.lead.id)).toBe("Unsubscribed");
    expect(email.get(fine.lead.id)).toBeNull();
  });
});

describe("calls from the dock", () => {
  it("refuses a do-not-call, paused or trashed lead's number, and another rep's, recording and dialling nothing (rule 3)", async () => {
    const dnc = await makeLead({ status: "do_not_call", repId: sehar.id });
    await expectRefused(() => startDockCall({ number: dnc.lead.phone! }), DoNotCallError, DOCK_REFUSALS.callDoNotCall);
    // Typed any way at all.
    const p = dnc.lead.phone!;
    await expectRefused(() => startDockCall({ number: `+1 (${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` }), DoNotCallError);
    // Even when the do-not-call lead is another rep's, or the person picked a different lead.
    const theirsDnc = await makeLead({ status: "do_not_call", repId: eman.id });
    const mine = await makeLead({ repId: sehar.id });
    await expectRefused(() => startDockCall({ number: theirsDnc.lead.phone!, leadId: mine.lead.id }), DoNotCallError, DOCK_REFUSALS.callDoNotCall);

    const paused = await makeLead({ repId: sehar.id });
    await pause(paused.lead);
    await expectRefused(() => startDockCall({ number: paused.lead.phone! }), OutreachPausedError, DOCK_REFUSALS.callPaused);

    const trashed = await makeLead({ repId: sehar.id, deleted: true });
    await expectRefused(() => startDockCall({ number: trashed.lead.phone! }), ForbiddenError, DOCK_REFUSALS.callTrash);

    // Another rep's lead: refused without naming it.
    const other = await makeLead({ repId: eman.id });
    const error = await expectRefused(() => startDockCall({ number: other.lead.phone! }), ForbiddenError, DOCK_REFUSALS.callOtherRep);
    expect(error.message).not.toContain(other.name);

    // Not a number.
    await expectRefused(() => startDockCall({ number: "12345" }), InvalidInputError);
    expect((await history(dnc.lead.id)).filter((r) => r.kind === "justcall_call")).toEqual([]);
  });

  it("the action says why and gives no number", async () => {
    const dnc = await makeLead({ status: "do_not_call", repId: sehar.id });
    expect(await startDockCallAction({ number: dnc.lead.phone! })).toEqual({ ok: false, error: DOCK_REFUSALS.callDoNotCall });
    const other = await makeLead({ repId: eman.id });
    expect(await startDockCallAction({ number: other.lead.phone! })).toEqual({ ok: false, error: DOCK_REFUSALS.callOtherRep });
  });

  it("a lead's number takes the record's path: the timeline row and the 2.11 claim (rule 4)", async () => {
    const free = await makeLead({ repId: null });
    const p = free.lead.phone!;
    const result = await startDockCall({ number: `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` });
    expect(result).toMatchObject({ number: `+1${p}`, matched: { leadId: free.lead.id, organizationName: free.name } });
    expect(result.appUrl).toBe(`justcall://app/call?number=+1${p}`);
    const rows = await history(free.lead.id);
    expect(rows.find((r) => r.kind === "justcall_call")).toMatchObject({ changedById: sehar.id, note: `To (${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}.` });
    expect(rows.find((r) => r.kind === "assignment")).toMatchObject({ note: "Assigned to Sehar by their call" });
    const [row] = await db().select().from(leads).where(eq(leads.id, free.lead.id));
    expect(row.assignedRepId).toBe(sehar.id);
    expect(result.lead?.assignedRepId).toBe(sehar.id);
    // Nothing in the person's own history: it is on the lead.
    expect((await logRows()).filter((r) => r.phone === p)).toEqual([]);
  });

  it("an admin's call claims nothing; with several of the person's leads on the number, the picked one (else the oldest) gets it", async () => {
    session.user = admin;
    const free = await makeLead({ repId: null });
    await startDockCall({ number: free.lead.phone! });
    const [row] = await db().select().from(leads).where(eq(leads.id, free.lead.id));
    expect(row.assignedRepId).toBeNull();

    session.user = sehar;
    const shared = phone();
    const older = await makeLead({ phone: shared, repId: sehar.id });
    const newer = await makeLead({ phone: shared, repId: sehar.id });
    expect((await startDockCall({ number: shared, leadId: newer.lead.id })).matched?.leadId).toBe(newer.lead.id);
    expect((await startDockCall({ number: shared })).matched?.leadId).toBe(older.lead.id);
    // A picked lead that isn't one with this number is ignored.
    const unrelated = await makeLead({ repId: sehar.id });
    expect((await startDockCall({ number: shared, leadId: unrelated.lead.id })).matched?.leadId).toBe(older.lead.id);
  });

  it("a number no lead has is allowed and saved to the person's own history, not on any lead (rule 4)", async () => {
    const p = phone();
    const historyBefore = (await db().select().from(leadStatusHistory)).length;
    const result = await startDockCall({ number: `1-${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}` });
    expect(result).toMatchObject({ number: `+1${p}`, matched: null, lead: null });
    expect((await db().select().from(leadStatusHistory)).length).toBe(historyBefore);
    const rows = (await logRows()).filter((r) => r.phone === p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "call", userId: sehar.id, userEmail: sehar.email, email: null });
    expect(noFetch).not.toHaveBeenCalled();
  });
});

describe("email from the dock", () => {
  it("refuses every blocked address before Google is asked anything (rule 3)", async () => {
    const dnc = await makeLead({ status: "do_not_call", repId: sehar.id });
    await expectRefused(() => sendDockEmail({ to: dnc.lead.workingEmail!, ...draft }), DoNotCallError, DOCK_REFUSALS.emailDoNotCall);
    // Typed by hand in another case, with spaces, and the do-not-call lead another rep's.
    const theirs = await makeLead({ status: "do_not_call", repId: eman.id });
    await expectRefused(() => sendDockEmail({ to: `  ${theirs.lead.workingEmail!.toUpperCase()} `, ...draft }), DoNotCallError, DOCK_REFUSALS.emailDoNotCall);
    // A do-not-call lead whose published candidate is the address.
    const candidateDnc = `${unique("cdnc")}@example.org`;
    await makeLead({ status: "do_not_call", email: null, publishedEmail: candidateDnc, repId: null });
    await expectRefused(() => sendDockEmail({ to: candidateDnc, ...draft }), DoNotCallError);

    const paused = await makeLead({ repId: sehar.id });
    await pause(paused.lead);
    await expectRefused(() => sendDockEmail({ to: paused.lead.workingEmail!, ...draft }), OutreachPausedError, DOCK_REFUSALS.emailPaused);

    const trashed = await makeLead({ repId: sehar.id, deleted: true });
    await expectRefused(() => sendDockEmail({ to: trashed.lead.workingEmail!, ...draft }), ForbiddenError, DOCK_REFUSALS.emailTrash);

    const dne = await makeLead({ doNotEmail: true, repId: sehar.id });
    await expectRefused(() => sendDockEmail({ to: dne.lead.workingEmail!, ...draft }), DoNotEmailError, DOCK_REFUSALS.emailDoNotEmail);

    const notAllowed = await makeLead({ emailAllowed: "no", repId: sehar.id });
    await expectRefused(() => sendDockEmail({ to: notAllowed.lead.workingEmail!, ...draft }), DoNotEmailError, DOCK_REFUSALS.emailNotAllowed);

    // An address that unsubscribed through Instantly when no lead had it.
    const gone = `${unique("gone")}@example.org`;
    await db().insert(reviewItems).values({ reason: "instantly_unmatched", details: { email: gone, unsubscribed: true } });
    await expectRefused(() => sendDockEmail({ to: gone, ...draft }), AddressUnsubscribedError, DOCK_REFUSALS.emailUnsubscribed);

    const other = await makeLead({ repId: eman.id });
    const error = await expectRefused(() => sendDockEmail({ to: other.lead.workingEmail!, ...draft }), ForbiddenError, DOCK_REFUSALS.emailOtherRep);
    expect(error.message).not.toContain(other.name);

    // Only a published candidate (not verified).
    const candidate = `${unique("cand")}@example.org`;
    await makeLead({ email: null, publishedEmail: candidate, repId: sehar.id });
    await expectRefused(() => sendDockEmail({ to: candidate, ...draft }), InvalidInputError, DOCK_REFUSALS.emailCandidate);

    await expectRefused(() => sendDockEmail({ to: "not an address", ...draft }), InvalidInputError);
    expect(await sendDockEmailAction({ to: dnc.lead.workingEmail!, ...draft })).toEqual({
      ok: false,
      error: DOCK_REFUSALS.emailDoNotCall,
      refusal: "error",
    });
  });

  it("a lead's address takes the record's path: lead_emails, the timeline row naming the rep, the shared mailbox (rule 4; shared-sender 1)", async () => {
    const lead = await makeLead({ repId: sehar.id });
    const sentBefore = google.sent.length;
    const result = await sendDockEmail({ to: ` ${lead.lead.workingEmail!.toUpperCase()}`, ...draft });
    expect(result).toMatchObject({ toEmail: lead.lead.workingEmail, fromEmail: SHARED_SENDER_EMAIL, matched: { leadId: lead.lead.id, organizationName: lead.name } });
    const [row] = await history(lead.lead.id);
    expect(row).toMatchObject({ kind: "email_sent", changedById: sehar.id });
    expect(row.note).toContain(draft.subject);
    const [stored] = await db().select().from(leadEmails).where(eq(leadEmails.leadId, lead.lead.id));
    expect(stored).toMatchObject({ sentById: sehar.id, fromEmail: SHARED_SENDER_EMAIL });
    expect(google.sent.length).toBe(sentBefore + 1);
    const sent = google.sent.at(-1)!;
    expect(sent.account).toBe(SHARED_SENDER_EMAIL);
    expect(sent.headers.from).toBe(SHARED_SENDER_FROM);
    expect(sent.text).not.toContain(sehar.email);
    expect(sent.headers.to).toContain(lead.lead.workingEmail!);
    expect((await logRows()).filter((r) => r.email === lead.lead.workingEmail)).toEqual([]);
  });

  it("an address no lead has goes from the shared mailbox and is saved to the rep's own history (rule 4; shared-sender 1 and 4)", async () => {
    const to = `${unique("friend")}@elsewhere.example.com`;
    const historyBefore = (await db().select().from(leadStatusHistory)).length;
    const result = await sendDockEmail({ to: to.toUpperCase(), ...draft });
    expect(result).toMatchObject({ toEmail: to, fromEmail: SHARED_SENDER_EMAIL, subject: draft.subject, matched: null });
    const sent = google.sent.at(-1)!;
    expect(sent.account).toBe(SHARED_SENDER_EMAIL);
    expect(sent.headers.from).toBe(SHARED_SENDER_FROM);
    expect(sent.headers["reply-to"]).toBeUndefined();
    expect(sent.text).not.toContain(sehar.email);
    expect(sent.headers.to).toBe(`<${to}>`);
    expect(sent.headers.subject).toBe(draft.subject);
    expect((await db().select().from(leadStatusHistory)).length).toBe(historyBefore);
    const rows = (await logRows()).filter((r) => r.email === to);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "email", userId: sehar.id, userEmail: sehar.email, subject: draft.subject, phone: null });
    expect(rows[0].gmailMessageId).toBeTruthy();
    // The rep's own history names them.
    const mine = (await listOutreachLog()).find((r) => r.email === to);
    expect(mine).toMatchObject({ mine: true, channel: "email" });
    // Nothing but Google's own client was used (no Instantly, no other HTTP).
    expect(noFetch).not.toHaveBeenCalled();
  });

  it("another rep sends from the same shared mailbox, never their own", async () => {
    session.user = eman;
    const to = `${unique("friend")}@elsewhere.example.com`;
    await sendDockEmail({ to, ...draft });
    const sent = google.sent.at(-1)!;
    expect(sent.account).toBe(SHARED_SENDER_EMAIL);
    expect(sent.headers.from).toBe(SHARED_SENDER_FROM);
    expect(sent.text).not.toContain(eman.email);
  });

  it("while the shared mailbox isn't connected nobody can send, and nothing is sent", async () => {
    const saved = await db().select().from(sharedMailbox);
    await db().delete(sharedMailbox);
    try {
      for (const user of [sehar, eman, admin]) {
        session.user = user;
        const to = `${unique("friend")}@elsewhere.example.com`;
        const error = await expectRefused(() => sendDockEmail({ to, ...draft }), GmailNotConnectedError);
        expect(error.message).toContain("hunza.k@properlypr.com is not connected");
        expect(await sendDockEmailAction({ to, ...draft })).toMatchObject({ ok: false, refusal: "connect" });
      }
    } finally {
      await db().insert(sharedMailbox).values(saved);
    }
  });
});

describe("My calls and emails", () => {
  it("a rep sees their own; an admin sees everyone's", async () => {
    session.user = eman;
    const emanNumber = phone();
    await startDockCall({ number: emanNumber });
    session.user = sehar;
    const seharNumber = phone();
    await startDockCall({ number: seharNumber });

    const mine = await listOutreachLog();
    expect(mine.every((r) => r.mine)).toBe(true);
    const shown = mine.map((r) => r.phoneDisplay);
    expect(shown).toContain(`(${seharNumber.slice(0, 3)}) ${seharNumber.slice(3, 6)}-${seharNumber.slice(6)}`);
    expect(shown).not.toContain(`(${emanNumber.slice(0, 3)}) ${emanNumber.slice(3, 6)}-${emanNumber.slice(6)}`);

    session.user = admin;
    const all = await listOutreachLog();
    const theirs = all.find((r) => r.phoneDisplay === `(${emanNumber.slice(0, 3)}) ${emanNumber.slice(3, 6)}-${emanNumber.slice(6)}`);
    expect(theirs).toMatchObject({ mine: false, channel: "call" });
    expect(all.some((r) => r.email !== null && r.channel === "email")).toBe(true);
  });
});
