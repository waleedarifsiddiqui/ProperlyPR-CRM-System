import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadEmails, leadTracks, leads, organizations, receivedEmailReads, receivedEmails, reviewItems, tasks, users } from "@/db/schema";
import { trackStep, type TrackKind } from "@/lib/follow-up";
import {
  emailStepBlock,
  firstLine,
  inboxHref,
  parseInboxQuery,
  pktDayRange,
  INBOX_PAGE_SIZE,
  UNASSIGNED,
  type InboxQuery,
} from "@/lib/sales-inbox";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import type { LeadStatus } from "@/lib/status-values";
import { addDays } from "@/lib/time";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { DoNotCallError, DoNotEmailError, NotFoundError } from "@/server/errors";
import { setGoogleClientForTests } from "@/server/google-api";
import {
  getInboxEmail,
  listEmailsDue,
  listInbox,
  markInboxEmailRead,
  markInboxEmailUnread,
} from "@/server/sales-inbox";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * The Sales inbox (unit 5.1, docs/done/inbox-templates.md 1–4 and
 * all-features.md 2 and 4): the real server functions (src/server/sales-inbox.ts)
 * against an in-memory database, with received emails stored as the inbox
 * poll (unit 5.4) stores them, and Reply through 5.4's path against the fake
 * Google. Nothing reaches Google.
 *
 * - rule 1: newest first; sender, subject, first line, lead and rep; admins
 *   see every lead's emails, reps their own and unassigned leads'; filters
 *   unanswered, rep, date (PKT days); search by sender and subject; read and
 *   unread per person.
 * - rule 2: the open email has its whole text and the thread on its lead;
 *   opening marks it read for that person only; Mark unread; "answered" is a
 *   reply sent in its thread after it arrived, worked out, not stored.
 * - rule 3: Emails due: the person's email steps due today or overdue
 *   (admins everyone's, with a rep filter), not calls, not later days.
 * - rule 4: mail that matched no lead is never listed; leads in Trash neither.
 * - all-features 2: Reply from an inbox email to a do-not-call lead is refused
 *   by the server, not only by the button.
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

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let google: FakeGoogle;
let n = 0;

function unique(label = "in"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

const BASE: Omit<InboxQuery, "tab" | "email"> = { q: "", unanswered: false, rep: null, from: null, to: null, limit: INBOX_PAGE_SIZE };

async function makeLead(
  values: { repId?: string | null; deleted?: boolean; doNotCall?: boolean; doNotEmail?: boolean; status?: LeadStatus; email?: string | null } = {},
) {
  const name = `Inbox Org ${unique()}`;
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, deletedAt: values.deleted ? new Date() : null })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria López",
      workingEmail: values.email === undefined ? `${unique("maria")}@example.org` : values.email,
      emailAllowed: "yes",
      status: values.status ?? "interested",
      doNotCall: values.doNotCall ?? false,
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId ?? null,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  return { org, lead, name };
}

/** An email the inbox poll stored: on `leadId`, or (null) on Review. */
async function receive(
  leadId: string | null,
  values: { subject?: string; text?: string; fromName?: string; fromEmail?: string; at?: Date; threadId?: string; attachments?: string[]; rfcMessageId?: string } = {},
) {
  const [row] = await db()
    .insert(receivedEmails)
    .values({
      gmailMessageId: unique("gm"),
      gmailThreadId: values.threadId ?? unique("thread"),
      leadId,
      fromName: values.fromName ?? "Maria López",
      fromEmail: values.fromEmail ?? `${unique("from")}@example.org`,
      subject: values.subject ?? `Subject ${unique()}`,
      receivedAt: values.at ?? new Date(),
      bodyText: values.text ?? "Hello there.",
      attachmentNames: values.attachments ?? [],
      matchedBy: leadId ? "address" : null,
      rfcMessageId: values.rfcMessageId ?? null,
    })
    .returning();
  return row;
}

async function sentInThread(leadId: string, threadId: string, at: Date, byId: string | null = null, subject = "Re: hello", body: string | null = "Thanks!") {
  const [row] = await db()
    .insert(leadEmails)
    .values({ leadId, sentById: byId, fromEmail: "hunza.k@properlypr.com", toEmail: "x@example.org", subject, gmailMessageId: unique("sent"), gmailThreadId: threadId, sentAt: at, bodyText: body })
    .returning();
  return row;
}

async function inbox(query: Partial<InboxQuery> = {}) {
  return listInbox({ ...BASE, ...query });
}

const ids = (list: { emails: { id: string }[] }) => list.emails.map((e) => e.id);

beforeAll(async () => {
  session.db = db();
  await db()
    .insert(users)
    .values([
      { email: "waleed@properlypr.com", name: "Waleed", role: "admin", status: "approved" },
      { email: "sehar@properlypr.com", name: "Sehar", role: "rep", status: "approved" },
      { email: "eman@properlypr.com", name: "Eman", role: "rep", status: "approved" },
    ]);
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  const hunza = await sharedSenderUser(db(), "admin");
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(() => {
  session.user = sehar;
});

// --- The query in the URL and the small rules ------------------------------------------

describe("the page's query and pure rules", () => {
  it("reads the URL: tab, search, unanswered, rep, PKT dates (swapped when backwards), the open email and the limit", () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    expect(parseInboxQuery({})).toEqual({ tab: "inbox", q: "", unanswered: false, rep: null, from: null, to: null, email: null, limit: 100 });
    expect(
      parseInboxQuery({ tab: "due", q: "  maria ", unanswered: "1", rep: id.toUpperCase(), from: "2026-12-31", to: "2026-12-01", email: id, limit: "250" }),
    ).toEqual({ tab: "due", q: "maria", unanswered: true, rep: id, from: "2026-12-01", to: "2026-12-31", email: id, limit: 300 });
    expect(parseInboxQuery({ rep: "unassigned", email: "nope", from: "2026-02-30", limit: "99999" })).toMatchObject({
      rep: UNASSIGNED,
      email: null,
      from: null,
      limit: 1000,
    });
    expect(parseInboxQuery({ rep: "<script>" }).rep).toBeNull();
    expect(inboxHref({ tab: "inbox", q: "a b", unanswered: true, email: id, limit: 100 })).toBe(`/sales-inbox?q=a+b&unanswered=1&email=${id}`);
    expect(inboxHref({ tab: "due" })).toBe("/sales-inbox?tab=due");
    expect(inboxHref({})).toBe("/sales-inbox");
  });

  it("a PKT day runs from midnight in Karachi (UTC+5) to the next", () => {
    const { start, end } = pktDayRange("2026-12-30", "2026-12-30");
    expect(start!.toISOString()).toBe("2026-12-29T19:00:00.000Z");
    expect(end!.toISOString()).toBe("2026-12-30T19:00:00.000Z");
    expect(pktDayRange(null, null)).toEqual({ start: null, end: null });
  });

  it("the first line is the first line with text, its spaces collapsed, cut with an ellipsis", () => {
    expect(firstLine("\n\n  Yes   please,\tcall me.\nSecond line")).toBe("Yes please, call me.");
    expect(firstLine(null)).toBe("");
    expect(firstLine("x".repeat(200))).toHaveLength(140);
    expect(firstLine("x".repeat(200)).endsWith("…")).toBe(true);
  });

  it("an email step says why it can't be sent, with the server's refusals", () => {
    const ok = { outreachBlock: null, doNotCall: false, doNotEmail: false, emailAllowed: "yes" as const, workingEmail: "a@example.org", canEdit: true };
    expect(emailStepBlock(ok)).toBeNull();
    expect(emailStepBlock({ ...ok, doNotCall: true })).toMatch(/^Do not call/);
    expect(emailStepBlock({ ...ok, outreachBlock: "dnc_phone_review" })).toMatch(/^Outreach paused/);
    expect(emailStepBlock({ ...ok, doNotEmail: true })).toBe("Do not email: no email from this step.");
    expect(emailStepBlock({ ...ok, emailAllowed: "no" })).toBe("Email allowed is No: no email from this step.");
    expect(emailStepBlock({ ...ok, workingEmail: " " })).toMatch(/^No working email/);
    expect(emailStepBlock({ ...ok, canEdit: false })).toMatch(/^Now another rep's lead/);
  });
});

// --- Rules 1 and 4: who sees what -------------------------------------------------------

describe("the list (rules 1 and 4)", () => {
  it("lists emails newest first with sender, subject, first line, lead and rep", async () => {
    const tag = unique("order");
    const { lead, name } = await makeLead({ repId: sehar.id });
    const older = await receive(lead.id, { subject: `${tag} older`, text: "\nFirst line here.\nMore.", at: new Date(Date.now() - 3_600_000) });
    const newer = await receive(lead.id, { subject: `${tag} newer`, fromName: "Ana Ruiz", fromEmail: "ana@example.org", attachments: ["a.pdf", "b.pdf"] });
    const list = await inbox({ q: tag });
    expect(ids(list)).toEqual([newer.id, older.id]);
    expect(list.total).toBe(2);
    const [first, second] = list.emails;
    expect(first).toMatchObject({
      fromName: "Ana Ruiz",
      fromEmail: "ana@example.org",
      subject: `${tag} newer`,
      firstLine: "Hello there.",
      read: false,
      answered: false,
      attachmentCount: 2,
      lead: { id: lead.id, organizationName: name, assignedRepId: sehar.id, assignedRepName: "Sehar", canEdit: true },
    });
    expect(second.firstLine).toBe("First line here.");
  });

  it("admins see every lead's emails; a rep sees their own and unassigned leads' only", async () => {
    const tag = unique("who");
    const mine = await receive((await makeLead({ repId: sehar.id })).lead.id, { subject: `${tag} mine` });
    const nobody = await receive((await makeLead({ repId: null })).lead.id, { subject: `${tag} unassigned` });
    const others = await receive((await makeLead({ repId: eman.id })).lead.id, { subject: `${tag} eman` });

    session.user = sehar;
    expect(ids(await inbox({ q: tag })).sort()).toEqual([mine.id, nobody.id].sort());
    await expect(getInboxEmail(others.id)).rejects.toThrow(NotFoundError);
    await expect(markInboxEmailRead(others.id)).rejects.toThrow(NotFoundError);

    session.user = eman;
    expect(ids(await inbox({ q: tag })).sort()).toEqual([nobody.id, others.id].sort());

    session.user = admin;
    expect(ids(await inbox({ q: tag })).sort()).toEqual([mine.id, nobody.id, others.id].sort());
  });

  it("rule 4: mail that matched no lead (on Review) is never listed, not even for admins; nor mail on leads in Trash", async () => {
    const tag = unique("rule4");
    const [item] = await db().insert(reviewItems).values({ reason: "email_unmatched", details: {} }).returning();
    const unmatched = await receive(null, { subject: `${tag} unmatched` });
    await db().update(receivedEmails).set({ reviewItemId: item.id }).where(eq(receivedEmails.id, unmatched.id));
    const trashed = await receive((await makeLead({ repId: sehar.id, deleted: true })).lead.id, { subject: `${tag} trash` });
    const kept = await receive((await makeLead({ repId: sehar.id })).lead.id, { subject: `${tag} kept` });

    for (const user of [admin, sehar]) {
      session.user = user;
      expect(ids(await inbox({ q: tag }))).toEqual([kept.id]);
      await expect(getInboxEmail(unmatched.id)).rejects.toThrow(NotFoundError);
      await expect(getInboxEmail(trashed.id)).rejects.toThrow(NotFoundError);
      await expect(markInboxEmailRead(unmatched.id)).rejects.toThrow(NotFoundError);
    }
  });

  it("searches sender name, sender address and subject (LIKE characters taken literally)", async () => {
    const tag = unique("srch");
    const { lead } = await makeLead({ repId: sehar.id });
    const byName = await receive(lead.id, { fromName: `Zed ${tag}`, subject: "One" });
    const byAddress = await receive(lead.id, { fromEmail: `${tag}@example.net`, subject: "Two" });
    const bySubject = await receive(lead.id, { subject: `About ${tag} 100%` });
    await receive(lead.id, { subject: "Nothing to do with it", text: `${tag} only in the text` });
    expect(ids(await inbox({ q: tag })).sort()).toEqual([byName.id, byAddress.id, bySubject.id].sort());
    expect(ids(await inbox({ q: `${tag} 100%` }))).toEqual([bySubject.id]);
    expect(ids(await inbox({ q: `${tag}_` }))).toEqual([]);
  });

  it("filters by rep (a person, or unassigned) and by received date in PKT days", async () => {
    const tag = unique("flt");
    const seharLead = (await makeLead({ repId: sehar.id })).lead;
    const freeLead = (await makeLead({ repId: null })).lead;
    // 23:30 PKT on Dec 29 (18:30 UTC) and 00:30 PKT on Dec 30 (19:30 UTC on Dec 29).
    const late29 = await receive(seharLead.id, { subject: `${tag} a`, at: new Date("2026-12-29T18:30:00Z") });
    const early30 = await receive(freeLead.id, { subject: `${tag} b`, at: new Date("2026-12-29T19:30:00Z") });

    session.user = admin;
    expect(ids(await inbox({ q: tag, rep: sehar.id }))).toEqual([late29.id]);
    expect(ids(await inbox({ q: tag, rep: UNASSIGNED }))).toEqual([early30.id]);
    expect(ids(await inbox({ q: tag, from: "2026-12-30", to: "2026-12-30" }))).toEqual([early30.id]);
    expect(ids(await inbox({ q: tag, to: "2026-12-29" }))).toEqual([late29.id]);
    expect(ids(await inbox({ q: tag, from: "2026-12-31" }))).toEqual([]);

    // A rep's "rep" filter can't reach past what they see.
    session.user = eman;
    expect(ids(await inbox({ q: tag, rep: sehar.id }))).toEqual([]);
  });

  it("lists at most `limit` emails, with the total that match", async () => {
    const tag = unique("lim");
    const { lead } = await makeLead({ repId: sehar.id });
    for (let i = 0; i < 3; i++) await receive(lead.id, { subject: `${tag} ${i}`, at: new Date(Date.now() - i * 1000) });
    const list = await inbox({ q: tag, limit: 2 });
    expect(list.emails).toHaveLength(2);
    expect(list.total).toBe(3);
  });
});

// --- Rules 1 and 2: read per person, the open email, answered ---------------------------

describe("read and unread, per person (rules 1 and 2)", () => {
  it("opening marks it read for that person only; Mark unread undoes it; the unread count follows", async () => {
    const tag = unique("read");
    const email = await receive((await makeLead({ repId: null })).lead.id, { subject: tag });

    session.user = sehar;
    const before = (await inbox()).unread;
    await markInboxEmailRead(email.id);
    await markInboxEmailRead(email.id); // twice is the same
    expect((await inbox({ q: tag })).emails[0].read).toBe(true);
    expect((await inbox()).unread).toBe(before - 1);
    expect((await getInboxEmail(email.id)).read).toBe(true);

    // Eman (and admins) still have it unread.
    session.user = eman;
    expect((await inbox({ q: tag })).emails[0].read).toBe(false);
    session.user = admin;
    expect((await inbox({ q: tag })).emails[0].read).toBe(false);

    session.user = sehar;
    await markInboxEmailUnread(email.id);
    expect((await inbox({ q: tag })).emails[0].read).toBe(false);
    expect((await inbox()).unread).toBe(before);
    const marks = await db().select().from(receivedEmailReads).where(eq(receivedEmailReads.receivedEmailId, email.id));
    expect(marks).toEqual([]);
  });

  it("reading the email (as the page does) doesn't mark it read: only the open action does", async () => {
    const email = await receive((await makeLead({ repId: sehar.id })).lead.id);
    await getInboxEmail(email.id);
    expect((await getInboxEmail(email.id)).read).toBe(false);
  });

  it("the open email has its whole text, attachments and the thread on its lead, oldest first", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const other = (await makeLead({ repId: sehar.id })).lead;
    const thread = unique("thr");
    const t0 = Date.now() - 10 * 3_600_000;
    const sentFirst = await sentInThread(lead.id, thread, new Date(t0), sehar.id, "Spring feature", "Would you like a feature?");
    const reply = await receive(lead.id, { threadId: thread, subject: "Re: Spring feature", text: "Yes please.\nCall me.", at: new Date(t0 + 3_600_000), attachments: ["brochure.pdf"] });
    const later = await receive(lead.id, { threadId: thread, subject: "Re: Spring feature", text: "Also, one more thing.", at: new Date(t0 + 2 * 3_600_000) });
    // Not in the thread on this lead: another thread, and the same thread id on another lead.
    await receive(lead.id, { subject: "Something else" });
    await receive(other.id, { threadId: thread });

    const open = await getInboxEmail(reply.id);
    expect(open.text).toBe("Yes please.\nCall me.");
    expect(open.attachmentNames).toEqual(["brochure.pdf"]);
    expect(open.thread.map((m) => [m.kind, m.id, m.current])).toEqual([
      ["sent", sentFirst.id, false],
      ["received", reply.id, true],
      ["received", later.id, false],
    ]);
    expect(open.thread[0]).toMatchObject({ sentByName: "Sehar", subject: "Spring feature", text: "Would you like a feature?" });
  });

  it("answered: a reply sent in its thread after it arrived; one sent before, or in another thread, doesn't count; nothing is stored", async () => {
    const tag = unique("ans");
    const { lead } = await makeLead({ repId: sehar.id });
    const thread = unique("thr");
    const at = new Date(Date.now() - 3_600_000);
    const email = await receive(lead.id, { threadId: thread, subject: tag, at });
    await sentInThread(lead.id, thread, new Date(at.getTime() - 60_000)); // before it arrived
    await sentInThread(lead.id, unique("thr"), new Date()); // another thread
    expect((await inbox({ q: tag })).emails[0].answered).toBe(false);
    expect(ids(await inbox({ q: tag, unanswered: true }))).toEqual([email.id]);

    const reply = await sentInThread(lead.id, thread, new Date(at.getTime() + 60_000));
    expect((await inbox({ q: tag })).emails[0].answered).toBe(true);
    expect(ids(await inbox({ q: tag, unanswered: true }))).toEqual([]);
    expect((await getInboxEmail(email.id)).answeredAt).toBe(reply.sentAt.toISOString());

    // Derived, not a flag: take the reply away and it is unanswered again.
    await db().delete(leadEmails).where(eq(leadEmails.id, reply.id));
    expect((await inbox({ q: tag })).emails[0].answered).toBe(false);
  });

  it("Reply from the inbox goes through 5.4's path into the same thread, and the email turns answered", async () => {
    const tag = unique("rpl");
    const address = `${unique("ana")}@example.org`;
    const { lead } = await makeLead({ repId: sehar.id, email: address });
    // A thread Gmail knows (the fake files a reply into an existing thread only).
    const delivered = google.deliver(SHARED_SENDER_EMAIL, { from: address, subject: `Question ${tag}`, text: "Can you send details?" });
    const thread = delivered.threadId;
    const email = await receive(lead.id, { threadId: thread, rfcMessageId: delivered.messageId, subject: `Question ${tag}`, fromEmail: address, at: new Date(Date.now() - 60_000) });

    session.user = sehar;
    const info = await getEmailComposeInfo(lead.id, email.id);
    expect(info.reply).toEqual({ receivedId: email.id, subject: `Re: Question ${tag}` });
    expect(info.blocked).toBeNull();
    await sendLeadEmail(lead.id, { subject: `Re: Question ${tag}`, body: "Here you go." }, { replyTo: email.id, client: google });
    expect(google.sent.at(-1)!.askedThreadId).toBe(thread);
    expect(google.sent.at(-1)!.threadId).toBe(thread);
    expect((await inbox({ q: tag })).emails[0].answered).toBe(true);
  });

  it("all-features rule 2: replying from an inbox email to a do-not-call or do-not-email lead is refused by the server; nothing is sent", async () => {
    for (const block of [{ doNotCall: true }, { doNotEmail: true }]) {
      const address = `${unique("dnc")}@example.org`;
      const { lead } = await makeLead({ repId: sehar.id, email: address, ...block });
      const email = await receive(lead.id, { fromEmail: address });
      // Still in the inbox (they wrote to us), and its lead says why there's no Reply.
      const listed = (await inbox({ q: email.subject })).emails[0];
      expect(listed.id).toBe(email.id);
      expect(block.doNotCall ? listed.lead.outreachBlock : listed.lead.doNotEmail).toBeTruthy();
      const sends = google.sent.length;
      await expect(sendLeadEmail(lead.id, { subject: "Re: hi", body: "Hello" }, { replyTo: email.id, client: google })).rejects.toThrow(
        block.doNotCall ? DoNotCallError : DoNotEmailError,
      );
      expect(google.sent.length).toBe(sends);
    }
  });
});

// --- Rule 3: Emails due ------------------------------------------------------------------

async function step(leadId: string, orgId: string, ownerId: string | null, kind: TrackKind, index: number, dueAt: Date) {
  const def = trackStep(kind, null, index)!;
  const [track] = await db()
    .insert(leadTracks)
    .values({ leadId, kind, dayOne: addDays("2026-12-31", -40), stepIndex: def.index, startedById: ownerId })
    .returning();
  const [task] = await db()
    .insert(tasks)
    .values({ leadId, organizationId: orgId, ownerId, type: def.taskType, title: def.title, note: def.note, dueAt, trackId: track.id, trackStep: def.index })
    .returning();
  return task;
}

describe("Emails due (rule 3)", () => {
  it("lists the person's email steps due today or overdue, most overdue first; not call steps, later days, Trash or Closed for now", async () => {
    const now = new Date("2026-12-31T08:00:00Z"); // 1:00 PM PKT
    const a = await makeLead({ repId: sehar.id });
    const b = await makeLead({ repId: sehar.id });
    const overdue = await step(a.lead.id, a.org.id, sehar.id, "email", 0, new Date("2026-12-30T08:00:00Z"));
    const laterToday = await step(b.lead.id, b.org.id, sehar.id, "nurture", 0, new Date("2026-12-31T17:00:00Z")); // 10 PM PKT today
    const c = await makeLead({ repId: sehar.id });
    await step(c.lead.id, c.org.id, sehar.id, "email", 1, new Date("2026-12-30T08:00:00Z")); // a call step
    const d = await makeLead({ repId: sehar.id });
    await step(d.lead.id, d.org.id, sehar.id, "email", 0, new Date("2026-12-31T19:30:00Z")); // 12:30 AM PKT tomorrow
    const e = await makeLead({ repId: sehar.id, deleted: true });
    await step(e.lead.id, e.org.id, sehar.id, "email", 0, new Date("2026-12-30T08:00:00Z"));
    const f = await makeLead({ repId: sehar.id, status: "closed_for_now" });
    await step(f.lead.id, f.org.id, sehar.id, "email", 0, new Date("2026-12-30T08:00:00Z"));
    const g = await makeLead({ repId: eman.id });
    const emans = await step(g.lead.id, g.org.id, eman.id, "email", 0, new Date("2026-12-30T09:00:00Z"));

    session.user = sehar;
    const mine = await listEmailsDue({ now });
    expect(mine.scope).toBe("mine");
    expect(mine.items.map((i) => i.taskId)).toEqual([overdue.id, laterToday.id]);
    expect(mine.items[0]).toMatchObject({ channel: "email", title: overdue.title, ownerName: "Sehar", blocked: null, lead: { id: a.lead.id, canEdit: true } });

    // Admins: everyone's, or one person's; a rep's own filter is ignored.
    session.user = admin;
    const all = await listEmailsDue({ now });
    expect(all.scope).toBe("everyone");
    expect(all.items.map((i) => i.taskId)).toEqual([overdue.id, emans.id, laterToday.id]);
    const emanOnly = await listEmailsDue({ now, owner: eman.id });
    expect(emanOnly.owner).toEqual({ id: eman.id, name: "Eman" });
    expect(emanOnly.items.map((i) => i.taskId)).toEqual([emans.id]);
    session.user = sehar;
    expect((await listEmailsDue({ now, owner: eman.id })).items.map((i) => i.taskId)).toEqual([overdue.id, laterToday.id]);
  });

  it("a step whose lead may not be emailed says why; the compose panel from a listed step opens with its template", async () => {
    const now = new Date();
    const blocked = await makeLead({ repId: sehar.id, doNotEmail: true });
    const blockedStep = await step(blocked.lead.id, blocked.org.id, sehar.id, "email", 0, new Date(now.getTime() - 60_000));
    const fine = await makeLead({ repId: sehar.id });
    const fineStep = await step(fine.lead.id, fine.org.id, sehar.id, "email", 0, new Date(now.getTime() - 60_000));

    session.user = sehar;
    const due = await listEmailsDue({ now });
    // Unit 8.3 (rep-workflow-fixes.md 3): the shared derivation's words (src/lib/email-blockers.ts), with who can resolve it.
    expect(due.items.find((i) => i.taskId === blockedStep.id)?.blocked).toBe(
      "Contact stop: do not email (they unsubscribed), so the email can't go. Only an admin can clear it, with Clear do not email on the lead.",
    );
    expect(due.items.find((i) => i.taskId === fineStep.id)?.blocked).toBeNull();
    const info = await getEmailComposeInfo(fine.lead.id, null, fineStep.id);
    expect(info.step).toMatchObject({ taskId: fineStep.id, title: fineStep.title, source: "template" });
    expect(info.step?.subject).toBeTruthy();
  });
});
