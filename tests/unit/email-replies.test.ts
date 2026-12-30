import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  leadEmails,
  leadStatusHistory,
  leads,
  mailboxFailures,
  mailboxSync,
  notifications,
  organizations,
  receivedEmails,
  reviewItems,
  sharedMailbox,
} from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { DOCK_REFUSALS } from "@/lib/dock";
import { GMAIL_READ_SCOPE, hasScope } from "@/lib/email";
import { automatedReason, ownWords, receivedEmailHeadline, replyNotificationTitle } from "@/lib/mailbox";
import { notificationTitle } from "@/lib/notifications";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import type { LeadStatus } from "@/lib/status-values";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { attachEmailToLead } from "@/server/email-replies";
import { AddressUnsubscribedError, DoNotCallError, DoNotEmailError, ForbiddenError, OutreachPausedError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { getSharedMailbox } from "@/server/gmail-connect";
import { GoogleApiError, setGoogleClientForTests } from "@/server/google-api";
import { getLead } from "@/server/leads";
import { FALLBACK_QUERY, matchReceived, pollSharedMailbox } from "@/server/mailbox-poll";
import { listReviewItems, resolveReviewItem } from "@/server/review";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Replies into the CRM (unit 5.4, docs/done/email-replies.md): the inbox of
 * hunza.k@properlypr.com read by the poll (src/server/mailbox-poll.ts) into
 * the leads, Review for what matches no single lead, Reply in the same
 * thread. The real server functions against a seeded in-memory database and
 * an in-memory Google with a pretend inbox (tests/helpers/fake-google.ts).
 * Nothing reaches Google.
 *
 * - rule 1: one connection asks for gmail.readonly too; without it sending
 *   works, reading doesn't, Settings says so; the CRM only ever reads.
 * - rule 2: the history id advances; an expired one falls back to the last
 *   two days; nothing is missed or stored twice.
 * - rule 3: thread → lead; address on exactly one lead → lead; several or
 *   none → Review (admins), attach links the thread, dismiss clears it.
 * - rule 4: the timeline row and its text (quoted mail stripped,
 *   attachments by name), live; the rep's "<name> replied".
 * - rule 5: Reply goes to the sender, "Re: …", in the same Gmail thread.
 * - rule 6: nothing else on the lead changes; a do-not-email lead's mail is
 *   shown and Reply is refused.
 * - rule 7: mail on no lead that isn't a person writing leaves nothing;
 *   losing read permission stops the poll, Settings says so, sending works.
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
let hunza: User;
let google: FakeGoogle;
let n = 0;

function unique(label = "re"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(
  values: { email?: string | null; repId?: string | null; doNotEmail?: boolean; status?: LeadStatus; deleted?: boolean } = {},
) {
  const name = `Reply Org ${unique()}`;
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
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name };
}

const poll = () => pollSharedMailbox({ db: db(), client: google });

async function receivedOn(leadId: string) {
  return db().select().from(receivedEmails).where(eq(receivedEmails.leadId, leadId));
}

async function timelineRows(leadId: string) {
  const rows = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId));
  return rows.filter((r) => r.kind === "email_received");
}

async function replyNotices(leadId: string) {
  return db()
    .select()
    .from(notifications)
    .where(and(eq(notifications.leadId, leadId), eq(notifications.kind, "email_reply")));
}

async function syncRow() {
  const [row] = await db().select().from(mailboxSync).limit(1);
  return row;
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

/** A lead email sent from the CRM, as Gmail filed it: its thread and Message-ID. */
async function sendFromCrm(leadId: string, subject = "Spring newsletter") {
  session.user = sehar;
  await sendLeadEmail(leadId, { subject, body: "Hi Maria,\n\nWould you like a feature?\n\nSehar" }, { client: google });
  const sent = google.sent[google.sent.length - 1];
  return { threadId: sent.threadId, messageId: sent.headers["message-id"] ?? (await messageIdOf(sent.id)), sent };
}

async function messageIdOf(gmailId: string): Promise<string> {
  const m = google.mailbox(SHARED_SENDER_EMAIL).messages.find((x) => x.id === gmailId)!;
  return m.payload.headers.find((h) => h.name.toLowerCase() === "message-id")!.value;
}

const GMAIL_READS = new Set(["getProfile", "listHistory", "listMessages", "getMessage"]);
const readCalls = () => google.calls.filter((c) => GMAIL_READS.has(c.method)).length;

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  hunza = await sharedSenderUser(db(), "admin");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(() => {
  session.user = sehar;
});

// --- Rule 1: the permission ------------------------------------------------------------

describe("the read permission (rule 1)", () => {
  it("an old connection without gmail.readonly still sends, but nothing is read and Settings says it needs a reconnect", async () => {
    expect((await connectSharedMailbox(db(), google, hunza, { dropReadScope: true })).result).toBe("connected_no_read");
    const [row] = await db().select().from(sharedMailbox);
    expect(hasScope(row.scope, GMAIL_READ_SCOPE)).toBe(false);

    // Sending works.
    const { lead } = await makeLead({ repId: sehar.id });
    await sendLeadEmail(lead.id, { subject: "Hello", body: "Hi" }, { client: google });
    expect(google.sent.length).toBeGreaterThan(0);

    // Reading doesn't: the poll is off and asks Gmail nothing.
    const before = readCalls();
    expect(await poll()).toMatchObject({ status: "off", reason: "no_read_scope" });
    expect(readCalls()).toBe(before);

    session.user = admin;
    const view = await getSharedMailbox();
    expect(view.connected).toBe(true);
    expect(view.reading.state).toBe("needs_reconnect");
  });

  it("connecting again with both permissions turns reading on; the first read is the last two days and sets the history id", async () => {
    // An email from before the connect, already in the inbox.
    const { lead } = await makeLead({ repId: sehar.id, email: `${unique("early")}@example.org` });
    google.deliver(SHARED_SENDER_EMAIL, { from: `Early Bird <${lead.workingEmail}>`, subject: "Before the connect", text: "Hello there." });

    expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
    const [row] = await db().select().from(sharedMailbox);
    expect(hasScope(row.scope, GMAIL_READ_SCOPE)).toBe(true);
    session.user = admin;
    expect((await getSharedMailbox()).reading.state).toBe("on");

    const lists = google.callsOf("listMessages").length;
    const result = await poll();
    expect(result).toMatchObject({ status: "checked", fallback: true });
    expect(google.callsOf("listMessages").length).toBe(lists + 1);
    expect((google.callsOf("listMessages").at(-1)!.args[0] as { q: string }).q).toBe(FALLBACK_QUERY);
    expect((await syncRow()).historyId).toBeTruthy();
    expect((await receivedOn(lead.id)).length).toBe(1);

    const view = await getSharedMailbox();
    expect(view.reading.lastCheckedAt).toBeTruthy();
    expect(view.reading.lastError).toBeNull();
  });

  it("only ever reads: no Gmail call or code path changes, moves, labels, archives or deletes mail", () => {
    const methods = new Set(google.calls.map((c) => c.method));
    for (const m of methods) expect(["exchangeCode", "refresh", "revoke", "sendMessage", ...GMAIL_READS], m).toContain(m);
    const client = readFileSync(path.join(process.cwd(), "src/server/google-api.ts"), "utf8");
    expect(client).not.toMatch(/\/modify|batchModify|\/trash|batchDelete|method: "DELETE"|labels\//);
    expect(client).toContain("gmail.readonly");
  });
});

// --- Rule 2: polling --------------------------------------------------------------------

describe("polling (rule 2)", () => {
  it("reads only what arrived after the history id, then moves it on", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const before = (await syncRow()).historyId!;
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Quick question", text: "Is the feature free?" });
    const lists = google.callsOf("listMessages").length;
    const result = await poll();
    expect(result).toMatchObject({ status: "checked", fallback: false, onLeads: 1 });
    expect(google.callsOf("listMessages").length).toBe(lists);
    expect(google.callsOf("listHistory").length).toBeGreaterThan(0);
    const after = (await syncRow()).historyId!;
    expect(Number(after)).toBeGreaterThan(Number(before));
    // Nothing new: nothing read.
    expect(await poll()).toMatchObject({ seen: 0 });
  });

  it("an expired history id falls back to the last two days without storing anything twice", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "First", text: "One." });
    await poll();
    expect((await receivedOn(lead.id)).length).toBe(1);

    // The server was down for a week: Gmail no longer has the history id. A new email arrived meanwhile.
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Second", text: "Two." });
    google.expireHistory(SHARED_SENDER_EMAIL);
    const result = await poll();
    expect(result).toMatchObject({ status: "checked", fallback: true });
    const rows = await receivedOn(lead.id);
    expect(rows.map((r) => r.subject).sort()).toEqual(["First", "Second"]);
    expect((await timelineRows(lead.id)).length).toBe(2);
  });

  it("a two-day fallback with more than 200 emails says the older ones weren't read, not 'more next minute'", async () => {
    for (let i = 0; i < 205; i++) {
      google.deliver(SHARED_SENDER_EMAIL, { from: `${unique("bulk")}@example.net`, subject: `Bulk ${i}`, text: "x" });
    }
    google.expireHistory(SHARED_SENDER_EMAIL);
    const result = await poll();
    expect(result).toMatchObject({ status: "checked", fallback: true, more: true, seen: 200 });
    if (result.status !== "checked") throw new Error("not checked");
    expect(result.summary).toContain("More than 200 emails in the last two days: the older ones weren't read.");
    expect(result.summary).not.toContain("More next minute");
  });

  it("reading the same messages again (a run that died before saving its place) stores nothing twice", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const start = (await syncRow()).historyId!;
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Once only", text: "Hi." });
    await poll();
    await db().update(mailboxSync).set({ historyId: start });
    await poll();
    expect((await receivedOn(lead.id)).length).toBe(1);
    expect((await timelineRows(lead.id)).length).toBe(1);
    expect((await replyNotices(lead.id)).length).toBe(1);
  });

  it("a failed read is recorded for Settings and the place isn't moved", async () => {
    const start = (await syncRow()).historyId;
    google.failNextRead(new GoogleApiError("server", "Gmail had a problem. The CRM tries again in a minute.", 503));
    await expect(poll()).rejects.toThrow("Gmail had a problem");
    expect((await syncRow()).historyId).toBe(start);
    session.user = admin;
    expect((await getSharedMailbox()).reading.lastError).toMatch(/Gmail had a problem/);
    await poll();
    expect((await getSharedMailbox()).reading.lastError).toBeNull();
  });

  it("never reads mail sent from the shared mailbox (the CRM's own sends, or hunza.k's) as a reply", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    await sendFromCrm(lead.id, "Our own email");
    google.deliver(SHARED_SENDER_EMAIL, { from: `Hunza <${SHARED_SENDER_EMAIL}>`, to: lead.workingEmail!, subject: "Hunza wrote", text: "x" });
    await poll();
    expect(await receivedOn(lead.id)).toEqual([]);
  });
});

// --- Rule 2: a message that can't be stored ---------------------------------------------

describe("a message that can't be stored (rule 2: nothing missed)", () => {
  const NUL = "\u0000";
  const nulCases: { what: string; mail: (address: string) => { from: string; subject: string; text: string }; stored: Record<string, unknown> }[] = [
    {
      what: "its text",
      mail: (a) => ({ from: `Maria <${a}>`, subject: "Plain subject", text: `hi${NUL}there\u0007, and a tab\tstays` }),
      stored: { bodyText: "hithere, and a tab\tstays", subject: "Plain subject", fromName: "Maria" },
    },
    {
      what: "its subject",
      mail: (a) => ({ from: `Maria <${a}>`, subject: `Spring${NUL} offer`, text: "Hello." }),
      stored: { subject: "Spring offer", bodyText: "Hello." },
    },
    {
      what: "its sender's name",
      mail: (a) => ({ from: `"Ma${NUL}ria" <${a}>`, subject: "Name test", text: "Hello." }),
      stored: { fromName: "Maria", subject: "Name test" },
    },
  ];
  for (const c of nulCases) {
    it(`a NUL character in ${c.what} is dropped: the email is stored, and so is the next one`, async () => {
      const { lead } = await makeLead({ repId: sehar.id });
      const other = await makeLead({ repId: sehar.id });
      google.deliver(SHARED_SENDER_EMAIL, c.mail(lead.workingEmail!));
      google.deliver(SHARED_SENDER_EMAIL, { from: other.lead.workingEmail!, subject: "The next one", text: "Hi." });
      const result = await poll();
      expect(result).toMatchObject({ status: "checked", setAside: 0 });
      const [row] = await receivedOn(lead.id);
      expect(row).toMatchObject({ ...c.stored, fromEmail: lead.workingEmail });
      expect(JSON.stringify(row)).not.toContain("\\u0000");
      expect((await timelineRows(lead.id)).length).toBe(1);
      expect((await replyNotices(lead.id)).length).toBe(1);
      expect((await receivedOn(other.lead.id)).map((r) => r.subject)).toEqual(["The next one"]);
      session.user = admin;
      expect((await getSharedMailbox()).reading.lastError).toBeNull();
    });
  }

  it("a NUL character in an email that goes to Review is dropped from the Review item too", async () => {
    const stranger = `${unique("nul")}@example.org`;
    google.deliver(SHARED_SENDER_EMAIL, { from: `St${NUL}ranger <${stranger}>`, subject: `Hello${NUL} there`, text: `a${NUL}b` });
    expect(await poll()).toMatchObject({ status: "checked", onReview: 1 });
    session.user = admin;
    const item = (await listReviewItems({ reason: "email_unmatched" })).groups[0].items.find((i) => i.email?.fromEmail === stranger)!;
    expect(item.details).toMatchObject({ fromName: "Stranger", subject: "Hello there" });
    const [row] = await db().select().from(receivedEmails).where(eq(receivedEmails.fromEmail, stranger));
    expect(row.bodyText).toBe("ab");
  });

  it("an email whose insert always fails is tried on runs 1 to 3, set aside on run 3 with a Review item for admins, and reading goes on", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const other = await makeLead({ repId: sehar.id });
    const start = (await syncRow()).historyId;
    const poison = google.deliver(SHARED_SENDER_EMAIL, { from: `Polly <${lead.workingEmail}>`, subject: "Poison", text: "x" });
    google.deliver(SHARED_SENDER_EMAIL, { from: other.lead.workingEmail!, subject: "After it", text: "Hello." });
    await db().execute(
      sql.raw(`create or replace function test_poison_insert() returns trigger language plpgsql as $$
        begin
          if new.gmail_message_id = '${poison.id}' then raise exception 'test: this insert always fails'; end if;
          return new;
        end $$`),
    );
    await db().execute(sql.raw(`create trigger test_poison_insert before insert on received_emails for each row execute function test_poison_insert()`));
    try {
      for (const run of [1, 2]) {
        await expect(poll()).rejects.toThrow(`try ${run} of 3`);
        // The place isn't moved, nothing after the email is stored, and Settings says so.
        expect((await syncRow()).historyId).toBe(start);
        expect(await receivedOn(other.lead.id)).toEqual([]);
        const [failure] = await db().select().from(mailboxFailures).where(eq(mailboxFailures.gmailMessageId, poison.id));
        expect(failure).toMatchObject({ failures: run, setAsideAt: null, reviewItemId: null });
        expect(failure.lastError).toContain("this insert always fails");
        // The error, never the email: drizzle's "Failed query … params" text would carry its content.
        expect(failure.lastError).not.toMatch(/Polly|Poison|params|insert into/i);
        session.user = admin;
        expect((await getSharedMailbox()).reading.lastError).toContain(`try ${run} of 3`);
      }

      // Run 3: set aside on Review, the place moves past it, the next email is stored, Settings is clear.
      const third = await poll();
      expect(third).toMatchObject({ status: "checked", setAside: 1, onLeads: 1 });
      expect((await syncRow()).historyId).not.toBe(start);
      expect(await receivedOn(lead.id)).toEqual([]);
      expect((await receivedOn(other.lead.id)).map((r) => r.subject)).toEqual(["After it"]);
      session.user = admin;
      expect((await getSharedMailbox()).reading.lastError).toBeNull();
      const [failure] = await db().select().from(mailboxFailures).where(eq(mailboxFailures.gmailMessageId, poison.id));
      expect(failure.setAsideAt).toBeTruthy();
      const group = (await listReviewItems({ reason: "email_set_aside" })).groups[0];
      const item = group.items.find((i) => i.details.gmailMessageId === poison.id)!;
      expect(item.id).toBe(failure.reviewItemId);
      expect(item).toMatchObject({ leadId: null, canResolve: true });
      expect(item.details).toMatchObject({
        gmailMessageId: poison.id,
        gmailThreadId: poison.threadId,
        fromName: "Polly",
        fromEmail: lead.workingEmail,
        subject: "Poison",
        failures: 3,
      });
      expect(String(item.details.error)).toContain("this insert always fails");
      expect(typeof item.details.receivedAt).toBe("string");
      // Admins only: a rep doesn't see it.
      session.user = sehar;
      expect((await listReviewItems({ reason: "email_set_aside" })).groups.flatMap((g) => g.items)).toEqual([]);

      // Run 4: a new email is stored; the set-aside one isn't tried again.
      google.deliver(SHARED_SENDER_EMAIL, { from: other.lead.workingEmail!, subject: "Later still", text: "Hi again." });
      const triesBefore = google.callsOf("getMessage").filter((c) => c.args[0] === poison.id).length;
      expect(await poll()).toMatchObject({ status: "checked", setAside: 0 });
      expect((await receivedOn(other.lead.id)).map((r) => r.subject).sort()).toEqual(["After it", "Later still"]);
      expect(google.callsOf("getMessage").filter((c) => c.args[0] === poison.id).length).toBe(triesBefore);
      session.user = admin;
      expect((await listReviewItems({ reason: "email_set_aside" })).groups[0].items.filter((i) => i.details.gmailMessageId === poison.id)).toHaveLength(1);
    } finally {
      await db().execute(sql.raw(`drop trigger if exists test_poison_insert on received_emails`));
    }
  });

  it("a message Gmail itself keeps refusing is set aside with its id and the error when its headers couldn't be read", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const poison = google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Unreadable", text: "x" });
    google.failMessage(poison.id, new GoogleApiError("server", "Gmail had a problem with this one.", 500));
    try {
      await expect(poll()).rejects.toThrow("try 1 of 3");
      await expect(poll()).rejects.toThrow("try 2 of 3");
      expect(await poll()).toMatchObject({ status: "checked", setAside: 1 });
      session.user = admin;
      const item = (await listReviewItems({ reason: "email_set_aside" })).groups[0].items.find((i) => i.details.gmailMessageId === poison.id)!;
      expect(item.details).toMatchObject({ gmailMessageId: poison.id, failures: 3 });
      expect(item.details.fromEmail).toBeUndefined();
      expect(String(item.details.error)).toContain("Gmail had a problem with this one.");
    } finally {
      google.failMessage(poison.id, null);
    }
  });

  it("a message that fails twice and then works is stored, and its failures are forgotten", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const flaky = google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Flaky", text: "x" });
    google.failMessage(flaky.id, new GoogleApiError("server", "Gmail had a problem.", 500));
    await expect(poll()).rejects.toThrow("try 1 of 3");
    await expect(poll()).rejects.toThrow("try 2 of 3");
    google.failMessage(flaky.id, null);
    expect(await poll()).toMatchObject({ status: "checked", onLeads: 1, setAside: 0 });
    expect((await receivedOn(lead.id)).map((r) => r.subject)).toEqual(["Flaky"]);
    expect(await db().select().from(mailboxFailures).where(eq(mailboxFailures.gmailMessageId, flaky.id))).toEqual([]);
  });

  it("failures about the connection (rate limit, timeout, network) are never counted against a message", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const busy = google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Busy", text: "x" });
    const errors = [
      new GoogleApiError("rate_limited", "Gmail is busy.", 429),
      new GoogleApiError("timeout", "Gmail didn't answer in time.", null),
      new GoogleApiError("network", "Gmail couldn't be reached.", null),
      new GoogleApiError("rate_limited", "Gmail is busy.", 429),
    ];
    for (const error of errors) {
      google.failMessage(busy.id, error);
      await expect(poll()).rejects.toThrow(error.message);
    }
    google.failMessage(busy.id, null);
    expect(await db().select().from(mailboxFailures).where(eq(mailboxFailures.gmailMessageId, busy.id))).toEqual([]);
    expect(await poll()).toMatchObject({ status: "checked", onLeads: 1, setAside: 0 });
    expect((await receivedOn(lead.id)).map((r) => r.subject)).toEqual(["Busy"]);
  });
});

// --- Rule 3: matching -------------------------------------------------------------------

describe("matching (rule 3)", () => {
  it("a reply in a thread the CRM started goes on that lead, even from another address", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { threadId, messageId } = await sendFromCrm(lead.id);
    const delivered = google.deliver(SHARED_SENDER_EMAIL, {
      from: `Maria's Assistant <${unique("assistant")}@example.org>`,
      subject: "Re: Spring newsletter",
      text: "Maria asked me to answer.",
      inReplyTo: messageId,
      references: messageId,
    });
    expect(delivered.threadId).toBe(threadId);
    await poll();
    const [row] = await receivedOn(lead.id);
    expect(row).toMatchObject({ matchedBy: "thread", gmailThreadId: threadId });
  });

  it("an address on exactly one lead goes on that lead", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.deliver(SHARED_SENDER_EMAIL, { from: `Maria <${lead.workingEmail!.toUpperCase()}>`, subject: "Hello", text: "Hi." });
    await poll();
    expect((await receivedOn(lead.id))[0]).toMatchObject({ matchedBy: "address" });
    expect(await matchReceived(db(), { threadId: "nope", addresses: [lead.workingEmail!] })).toEqual({
      kind: "lead",
      leadId: lead.id,
      by: "address",
    });
  });

  it("an address on several leads goes on Review for admins, listing them; reps don't see it", async () => {
    const shared = `${unique("shared")}@example.org`;
    const a = await makeLead({ repId: sehar.id, email: shared });
    const b = await makeLead({ repId: eman.id, email: shared });
    google.deliver(SHARED_SENDER_EMAIL, { from: shared, subject: "Which of you?", text: "Hello." });
    await poll();
    expect(await receivedOn(a.lead.id)).toEqual([]);
    expect(await receivedOn(b.lead.id)).toEqual([]);

    session.user = admin;
    const { groups } = await listReviewItems({ reason: "email_unmatched" });
    const item = groups[0].items.find((i) => i.email?.fromEmail === shared)!;
    expect(item.email!.candidates.map((c) => c.leadId).sort()).toEqual([a.lead.id, b.lead.id].sort());
    expect(item.email!.subject).toBe("Which of you?");
    expect(item.email!.snippet).toBe("Hello.");
    // Nobody is notified about an email on no lead.
    expect(await replyNotices(a.lead.id)).toEqual([]);

    session.user = sehar;
    const asRep = await listReviewItems({ reason: "email_unmatched" });
    expect(asRep.groups).toEqual([]);
  });

  it("a person writing from an address on no lead goes on Review", async () => {
    const stranger = `${unique("stranger")}@example.net`;
    google.deliver(SHARED_SENDER_EMAIL, { from: `A Stranger <${stranger}>`, subject: "Interested", text: "Saw your site." });
    await poll();
    session.user = admin;
    const { groups } = await listReviewItems({ reason: "email_unmatched" });
    expect(groups[0].items.some((i) => i.email?.fromEmail === stranger && i.email.candidates.length === 0)).toBe(true);
  });

  it("an admin attaches it to a lead: it goes on the timeline, the rep is told, and later emails in that thread follow", async () => {
    const stranger = `${unique("attach")}@example.net`;
    const first = google.deliver(SHARED_SENDER_EMAIL, { from: `New Contact <${stranger}>`, subject: "About my org", text: "First email." });
    await poll();
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = admin;
    const item = (await listReviewItems({ reason: "email_unmatched" })).groups[0].items.find((i) => i.email?.fromEmail === stranger)!;

    // A rep can't.
    session.user = sehar;
    await expect(attachEmailToLead(item.id, lead.id)).rejects.toBeInstanceOf(ForbiddenError);

    session.user = admin;
    const { result, events } = await capture(() => attachEmailToLead(item.id, lead.id));
    expect(result.lead?.id).toBe(lead.id);
    expect(events.some((e) => e.type === "lead.changed" && e.lead.id === lead.id)).toBe(true);
    const [row] = await receivedOn(lead.id);
    expect(row).toMatchObject({ matchedBy: "attached", attachedById: admin.id, bodyText: "First email." });
    const [history] = await timelineRows(lead.id);
    expect(history.note).toContain("Attached from Review by");
    expect((await replyNotices(lead.id)).map((r) => r.userId)).toEqual([sehar.id]);
    const [resolved] = await db().select().from(reviewItems).where(eq(reviewItems.id, item.id));
    expect(resolved.resolvedAt).not.toBeNull();
    // Twice: refused, nothing doubled.
    await expect(attachEmailToLead(item.id, lead.id)).rejects.toThrow(/already sorted out/);

    // The next email in that thread goes there by itself.
    google.deliver(SHARED_SENDER_EMAIL, { from: stranger, subject: "Re: About my org", text: "Second email.", threadId: first.threadId });
    await poll();
    const rows = await receivedOn(lead.id);
    expect(rows.map((r) => r.matchedBy).sort()).toEqual(["attached", "thread"]);
  });

  it("dismissing deletes the email's text from the CRM; a later read doesn't bring it back", async () => {
    const stranger = `${unique("dismiss")}@example.net`;
    google.deliver(SHARED_SENDER_EMAIL, { from: stranger, subject: "Private", text: "Something private.", attachments: ["cv.pdf"] });
    await poll();
    session.user = admin;
    const item = (await listReviewItems({ reason: "email_unmatched" })).groups[0].items.find((i) => i.email?.fromEmail === stranger)!;
    await resolveReviewItem(item.id);
    const [row] = await db().select().from(receivedEmails).where(eq(receivedEmails.reviewItemId, item.id));
    expect(row).toMatchObject({ bodyText: null, attachmentNames: [], dismissedById: admin.id });
    const [stored] = await db().select().from(reviewItems).where(eq(reviewItems.id, item.id));
    expect(JSON.stringify(stored.details)).not.toContain("Something private");

    await db().update(mailboxSync).set({ historyId: "1" });
    google.expireHistory(SHARED_SENDER_EMAIL);
    await poll();
    const again = await db().select().from(receivedEmails).where(eq(receivedEmails.fromEmail, stranger));
    expect(again.length).toBe(1);
  });

  it("a lead in Trash is never matched", async () => {
    const { lead } = await makeLead({ repId: sehar.id, deleted: true });
    expect(await matchReceived(db(), { threadId: "x", addresses: [lead.workingEmail!] })).toEqual({ kind: "review", candidateLeadIds: [] });
  });
});

// --- Rule 4: on the lead ----------------------------------------------------------------

describe("on the lead (rule 4)", () => {
  it("one timeline row with the headline, the sender's own words (quoted mail stripped) and attachment names, live", async () => {
    const { lead, org } = await makeLead({ repId: sehar.id });
    google.deliver(SHARED_SENDER_EMAIL, {
      from: `Maria López <${lead.workingEmail}>`,
      subject: "Re: Spring newsletter",
      text: "Yes, please send the details.\nThanks,\nMaria\n\nOn Mon, Dec 28, 2026 at 10:00 AM ProperlyPR <hunza.k@properlypr.com> wrote:\n> Hi Maria,\n> Would you like a feature?",
      attachments: ["brochure.pdf", "logo.png"],
    });
    const { events } = await capture(() => poll());
    expect(events.some((e) => e.type === "lead.changed" && e.lead.id === lead.id && e.change.kind === "email_received")).toBe(true);

    for (const viewer of [sehar, admin]) {
      session.user = viewer;
      const detail = await getLead(lead.id);
      const entry = detail.timeline.find((t) => t.kind === "email_received")!;
      expect(entry.source).toBe("mailbox");
      expect(entry.actorName).toBe("Maria López");
      expect(entry.email).toMatchObject({
        fromName: "Maria López",
        fromEmail: lead.workingEmail,
        subject: "Re: Spring newsletter",
        text: "Yes, please send the details.\nThanks,\nMaria",
        attachmentNames: ["brochure.pdf", "logo.png"],
      });
      expect(receivedEmailHeadline(entry.email!.fromName, entry.email!.fromEmail, entry.email!.subject)).toBe(
        `Reply from Maria López <${lead.workingEmail}>: 'Re: Spring newsletter'`,
      );
    }
    void org;
  });

  it("the lead's rep gets '<name> replied'; nobody else, and nobody for an unassigned lead", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.deliver(SHARED_SENDER_EMAIL, { from: `Jane Doe <${lead.workingEmail}>`, subject: "Hi", text: "Hello." });
    const unassigned = await makeLead({ repId: null });
    google.deliver(SHARED_SENDER_EMAIL, { from: unassigned.lead.workingEmail!, subject: "Hi", text: "Hello." });
    await poll();
    const notices = await replyNotices(lead.id);
    expect(notices.map((r) => r.userId)).toEqual([sehar.id]);
    expect(notices[0].actorLabel).toBe("Jane Doe");
    expect(notificationTitle({ kind: "email_reply", reviewReason: null, actorName: "Jane Doe" })).toBe("Jane Doe replied");
    expect(replyNotificationTitle(null)).toBe("Someone replied");
    expect(await replyNotices(unassigned.lead.id)).toEqual([]);
  });
});

// --- Rule 5: Reply ----------------------------------------------------------------------

describe("Reply (rule 5)", () => {
  it("goes to the sender with 'Re: subject', In-Reply-To and References, into the same Gmail thread", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const { threadId } = await sendFromCrm(lead.id, "Spring feature");
    const delivered = google.deliver(SHARED_SENDER_EMAIL, {
      from: `Maria <${lead.workingEmail}>`,
      replyTo: `Maria Office <${unique("office")}@example.org>`,
      subject: "Re: Spring feature",
      text: "Tell me more.",
      threadId,
    });
    await poll();
    const [received] = await receivedOn(lead.id);

    session.user = sehar;
    const info = await getEmailComposeInfo(lead.id, received.id);
    expect(info.toEmail).toBe(received.replyToEmail);
    expect(info.reply).toEqual({ receivedId: received.id, subject: "Re: Spring feature" });
    expect(info.blocked).toBeNull();

    await sendLeadEmail(lead.id, { subject: info.reply!.subject, body: "Here is more." }, { client: google, replyTo: received.id });
    const sent = google.sent.at(-1)!;
    expect(sent.askedThreadId).toBe(threadId);
    expect(sent.threadId).toBe(threadId);
    expect(sent.headers.to).toContain(received.replyToEmail!);
    expect(sent.headers.subject).toBe("Re: Spring feature");
    expect(sent.headers["in-reply-to"]).toBe(delivered.messageId);
    expect(sent.headers.references).toContain(delivered.messageId);
    const [row] = await db().select().from(leadEmails).where(eq(leadEmails.gmailMessageId, sent.id));
    expect(row).toMatchObject({ leadId: lead.id, gmailThreadId: threadId });
  });

  it("an email on another lead can't be answered from this one", async () => {
    const a = await makeLead({ repId: sehar.id });
    const b = await makeLead({ repId: sehar.id });
    google.deliver(SHARED_SENDER_EMAIL, { from: a.lead.workingEmail!, subject: "Mine", text: "x" });
    await poll();
    const [received] = await receivedOn(a.lead.id);
    const sends = google.callsOf("sendMessage").length;
    await expect(sendLeadEmail(b.lead.id, { subject: "Re: Mine", body: "y" }, { client: google, replyTo: received.id })).rejects.toThrow();
    expect(google.callsOf("sendMessage").length).toBe(sends);
  });

  // all-features.md rule 2: the reply's address may belong to another lead, which counts too.
  const otherLeadBlocks: {
    what: string;
    set: Partial<typeof leads.$inferInsert>;
    trashOrg?: boolean;
    paused?: boolean;
    asCandidate?: boolean;
    error: typeof DoNotCallError | typeof DoNotEmailError | typeof ForbiddenError;
    message: string;
  }[] = [
    { what: "do not call", set: { doNotCall: true }, error: DoNotCallError, message: DOCK_REFUSALS.emailDoNotCall },
    {
      what: "do not call, with the address only as its published candidate",
      set: { doNotCall: true },
      asCandidate: true,
      error: DoNotCallError,
      message: DOCK_REFUSALS.emailDoNotCall,
    },
    { what: "paused by a dnc_phone item", set: {}, paused: true, error: OutreachPausedError, message: DOCK_REFUSALS.emailPaused },
    { what: "in Trash", set: {}, trashOrg: true, error: ForbiddenError, message: DOCK_REFUSALS.emailTrash },
    {
      what: "do not email",
      set: { doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date() },
      error: DoNotEmailError,
      message: DOCK_REFUSALS.emailDoNotEmail,
    },
    { what: "Email allowed No", set: { emailAllowed: "no" }, error: DoNotEmailError, message: DOCK_REFUSALS.emailNotAllowed },
  ];
  for (const c of otherLeadBlocks) {
    it(`a reply in this lead's thread from another lead's address is refused when that lead is ${c.what}, without sending`, async () => {
      const a = await makeLead({ repId: sehar.id });
      const b = await makeLead({ repId: sehar.id, deleted: c.trashOrg });
      const address = `${unique("beta")}@example.org`;
      await db()
        .update(leads)
        .set({ ...c.set, ...(c.asCandidate ? { workingEmail: null, publishedEmailCandidate: address } : { workingEmail: address }) })
        .where(eq(leads.id, b.lead.id));
      if (c.paused) {
        await db().insert(reviewItems).values({ leadId: b.lead.id, reason: "dnc_phone", details: {} });
      }
      const { threadId } = await sendFromCrm(a.lead.id, "Spring offer");
      google.deliver(SHARED_SENDER_EMAIL, { from: `Beta <${address}>`, subject: "Re: Spring offer", text: "Count me in.", threadId });
      await poll();
      const [received] = await receivedOn(a.lead.id);
      expect(received).toMatchObject({ matchedBy: "thread", fromEmail: address });

      session.user = sehar;
      const info = await getEmailComposeInfo(a.lead.id, received.id);
      expect(info.toEmail).toBe(address);
      expect(info.blocked).toBe(c.message);
      const sends = google.callsOf("sendMessage").length;
      const attempt = sendLeadEmail(a.lead.id, { subject: "Re: Spring offer", body: "Great." }, { client: google, replyTo: received.id });
      await expect(attempt).rejects.toBeInstanceOf(c.error);
      await expect(attempt).rejects.toThrow(c.message);
      expect(google.callsOf("sendMessage").length).toBe(sends);
      expect(await db().select().from(leadEmails).where(eq(leadEmails.toEmail, address))).toEqual([]);
    });
  }

  it("a reply to an address that unsubscribed through Instantly while no lead had it gets the dock's wording", async () => {
    const a = await makeLead({ repId: sehar.id });
    const address = `${unique("gone")}@example.org`;
    await db().insert(reviewItems).values({ reason: "instantly_unmatched", details: { email: address, unsubscribed: true } });
    const { threadId } = await sendFromCrm(a.lead.id, "Spring note");
    google.deliver(SHARED_SENDER_EMAIL, { from: `Gone <${address}>`, subject: "Re: Spring note", text: "Hi.", threadId });
    await poll();
    const [received] = await receivedOn(a.lead.id);
    session.user = sehar;
    expect((await getEmailComposeInfo(a.lead.id, received.id)).blocked).toBe(DOCK_REFUSALS.emailUnsubscribed);
    const sends = google.callsOf("sendMessage").length;
    const attempt = sendLeadEmail(a.lead.id, { subject: "Re: Spring note", body: "Hi." }, { client: google, replyTo: received.id });
    await expect(attempt).rejects.toBeInstanceOf(AddressUnsubscribedError);
    await expect(attempt).rejects.toThrow(DOCK_REFUSALS.emailUnsubscribed);
    expect(google.callsOf("sendMessage").length).toBe(sends);
  });

  it("a reply to the Reply-To address of another lead's do-not-call contact is refused the same way", async () => {
    const a = await makeLead({ repId: sehar.id });
    const b = await makeLead({ repId: sehar.id });
    await db().update(leads).set({ doNotCall: true }).where(eq(leads.id, b.lead.id));
    const { threadId } = await sendFromCrm(a.lead.id, "Hello");
    google.deliver(SHARED_SENDER_EMAIL, {
      from: `Maria <${a.lead.workingEmail}>`,
      replyTo: b.lead.workingEmail!,
      subject: "Re: Hello",
      text: "Hi.",
      threadId,
    });
    await poll();
    const [received] = await receivedOn(a.lead.id);
    expect(received.replyToEmail).toBe(b.lead.workingEmail);
    session.user = sehar;
    expect((await getEmailComposeInfo(a.lead.id, received.id)).blocked).toBe(DOCK_REFUSALS.emailDoNotCall);
    const sends = google.callsOf("sendMessage").length;
    await expect(
      sendLeadEmail(a.lead.id, { subject: "Re: Hello", body: "Hi." }, { client: google, replyTo: received.id }),
    ).rejects.toBeInstanceOf(DoNotCallError);
    expect(google.callsOf("sendMessage").length).toBe(sends);
  });
});

// --- Rule 6: nothing automatic ----------------------------------------------------------

describe("nothing automatic (rule 6)", () => {
  it("the lead's status, rep, do not call and do not email stay as they were", async () => {
    const { lead } = await makeLead({ repId: sehar.id, status: "requested_more_info" });
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Unsubscribe me", text: "Please stop emailing me. Unsubscribe." });
    await poll();
    const [after] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(after).toMatchObject({ status: "requested_more_info", assignedRepId: sehar.id, doNotCall: false, doNotEmail: false });
    const [row] = await timelineRows(lead.id);
    expect(row).toMatchObject({ fromStatus: "requested_more_info", toStatus: "requested_more_info", source: "mailbox" });
  });

  it("a do-not-email lead's email is shown, and Reply is refused by the usual checks without asking Google", async () => {
    const { lead } = await makeLead({ repId: sehar.id, doNotEmail: true });
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "Changed my mind", text: "Actually, tell me more." });
    await poll();
    const [received] = await receivedOn(lead.id);
    expect(received.bodyText).toBe("Actually, tell me more.");
    session.user = sehar;
    const detail = await getLead(lead.id);
    expect(detail.timeline.some((t) => t.kind === "email_received")).toBe(true);
    expect((await getEmailComposeInfo(lead.id, received.id)).blocked).toBeTruthy();
    const sends = google.callsOf("sendMessage").length;
    await expect(
      sendLeadEmail(lead.id, { subject: "Re: Changed my mind", body: "Sure." }, { client: google, replyTo: received.id }),
    ).rejects.toBeInstanceOf(DoNotEmailError);
    expect(google.callsOf("sendMessage").length).toBe(sends);
    const [after] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(after.doNotEmail).toBe(true);
  });
});

// --- Rule 7: privacy --------------------------------------------------------------------

describe("privacy (rule 7)", () => {
  it("a newsletter or notification on no lead leaves nothing: only its headers were read", async () => {
    const sender = `${unique("news")}@lists.example.com`;
    google.deliver(SHARED_SENDER_EMAIL, {
      from: `Weekly News <${sender}>`,
      subject: "This week",
      text: "Big secret body.",
      headers: { "List-Unsubscribe": "<mailto:unsub@example.com>", "List-Id": "<weekly.example.com>" },
    });
    google.deliver(SHARED_SENDER_EMAIL, { from: `noreply@${unique("svc")}.example.com`, subject: "Your receipt", text: "Receipt body." });
    const fulls = google.calls.filter((c) => c.method === "getMessage" && c.args[1] === "full").length;
    await poll();
    expect(await db().select().from(receivedEmails).where(eq(receivedEmails.fromEmail, sender))).toEqual([]);
    // The whole message was never fetched for them.
    expect(google.calls.filter((c) => c.method === "getMessage" && c.args[1] === "full").length).toBe(fulls);
    session.user = admin;
    const { groups } = await listReviewItems({ reason: "email_unmatched" });
    expect(JSON.stringify(groups)).not.toContain("Big secret body");
  });

  it("tells automated mail from a person writing", () => {
    const person = { name: "Jane", email: "jane@example.org" };
    expect(automatedReason({}, ["INBOX", "CATEGORY_PERSONAL"], person)).toBeNull();
    expect(automatedReason({ "list-unsubscribe": "<x>" }, ["INBOX"], person)).not.toBeNull();
    expect(automatedReason({ precedence: "bulk" }, ["INBOX"], person)).not.toBeNull();
    expect(automatedReason({ "auto-submitted": "auto-replied" }, ["INBOX"], person)).not.toBeNull();
    expect(automatedReason({}, ["INBOX", "CATEGORY_PROMOTIONS"], person)).not.toBeNull();
    expect(automatedReason({}, ["INBOX"], { name: null, email: "no-reply@example.org" })).not.toBeNull();
    expect(automatedReason({}, ["INBOX"], { name: null, email: "sehar@properlypr.com" })).not.toBeNull();
  });

  it("keeps only the sender's own words of a reply", () => {
    expect(ownWords("Sounds good.\n\nOn Tue, Dec 29, 2026, Hunza wrote:\n> old text")).toBe("Sounds good.");
    expect(ownWords("Sure\n-----Original Message-----\nFrom: x")).toBe("Sure");
  });

  it("losing the read permission stops the poll and Settings says so; sending still works; a reconnect resumes", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.dropRead(SHARED_SENDER_EMAIL);
    google.deliver(SHARED_SENDER_EMAIL, { from: lead.workingEmail!, subject: "While lost", text: "Hello?" });
    const { result, events } = await capture(() => poll());
    expect(result).toMatchObject({ status: "off", reason: "read_lost" });
    expect(events.some((e) => e.type === "mailbox.changed")).toBe(true);
    session.user = admin;
    const view = await getSharedMailbox();
    expect(view.connected).toBe(true);
    expect(view.reading.state).toBe("lost");

    // The poll stops asking Gmail.
    const before = readCalls();
    expect(await poll()).toMatchObject({ status: "off", reason: "read_lost" });
    expect(readCalls()).toBe(before);

    // Sending isn't affected.
    session.user = sehar;
    await sendLeadEmail(lead.id, { subject: "Still sending", body: "Yes." }, { client: google });
    expect(google.sent.at(-1)!.headers.subject).toBe("Still sending");

    // hunza.k connects again: reading resumes where it stopped, and the email that came meanwhile arrives.
    expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
    session.user = admin;
    expect((await getSharedMailbox()).reading.state).toBe("on");
    await poll();
    expect((await receivedOn(lead.id)).map((r) => r.subject)).toEqual(["While lost"]);
  });

  it("Google refusing the whole permission while reading forgets it at once: Settings says connect again, not 'Sending email works'", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.revokeAll(SHARED_SENDER_EMAIL);
    const { result, events } = await capture(() => poll());
    expect(result).toMatchObject({ status: "off", reason: "not_connected" });
    expect(events.some((e) => e.type === "mailbox.changed" && e.connected === false)).toBe(true);
    expect(await db().select().from(sharedMailbox)).toEqual([]);
    session.user = admin;
    const view = await getSharedMailbox();
    expect(view.connected).toBe(false);
    expect(view.reading.state).toBe("off");
    // Sending says connect, rather than failing at Google.
    session.user = sehar;
    expect((await getEmailComposeInfo(lead.id)).connected).toBe(false);
    // Nothing more is asked of Google until hunza.k connects again.
    const before = readCalls();
    expect(await poll()).toMatchObject({ status: "off", reason: "not_connected" });
    expect(readCalls()).toBe(before);

    expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
    session.user = admin;
    expect((await getSharedMailbox()).reading.state).toBe("on");
  });
});
