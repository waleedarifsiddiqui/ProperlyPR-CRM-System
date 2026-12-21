import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { instantlyWebhookEvents, leadEmailMessages, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { campaignMailboxesText } from "@/lib/instantly-campaigns";
import {
  htmlToText,
  instantlyReplyNote,
  messageHeading,
  parseInstantlyReplyNote,
  replyHtml,
  replySubject,
  splitReply,
} from "@/lib/instantly-replies";
import type { LeadStatus } from "@/lib/status-values";
import { refreshConversationAction, sendInstantlyReplyAction } from "@/app/actions/instantly-replies";
import {
  AddressUnsubscribedError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotConfiguredError,
  NotFoundError,
  OutreachPausedError,
  RateLimitedError,
} from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { handleInstantlyWebhook, resetInstantlyLimits } from "@/server/instantly";
import { InstantlyApiError, type InstantlyEmail } from "@/server/instantly-api";
import { getCampaignAssignments, setCampaignReps } from "@/server/instantly-campaigns";
import {
  conversationEmails,
  fetchThreadForDelivery,
  getInstantlyReplyInfo,
  getLeadConversation,
  refreshLeadConversation,
  replyFailure,
  resetConversationRefreshLimits,
  sendInstantlyReply,
  storeInstantlyThread,
} from "@/server/instantly-replies";
import { connectInstantlyWebhooks, setInstantlyClientForTests } from "@/server/instantly-settings";
import { createFakeInstantly, type FakeInstantly } from "../helpers/fake-instantly";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.9: replies from Instantly campaigns in the CRM, answered from the
 * CRM through Instantly (docs/done/instantly.md 1–8, all-features.md 2 and 5,
 * email.md 2). The real server functions against a seeded in-memory
 * database, with an in-memory Instantly (tests/helpers/fake-instantly.ts)
 * that records every call. `fetch` is stubbed to fail, so nothing reaches the
 * real Instantly.
 *
 * The heart of it: a reply to a do-not-call, paused, do-not-email,
 * Email-allowed-No or Trash lead, or to an address that unsubscribed, is
 * refused on the server and Instantly's reply endpoint is never called; a
 * rep replies only in campaigns assigned to them; the same request twice
 * sends once; a failed send records nothing; and nothing about the lead but
 * its timeline changes.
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

const BASE = "https://crm.example.com";
const MAILBOX = "outreach@properlypr-mail.com";
const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };
const noSleep = async () => {};

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let fake: FakeInstantly;
let secret: string;
/** Sehar's alone. */
let solo: { id: string; name: string };
/** Nobody's: admins only. */
let unassigned: { id: string; name: string };
let n = 0;

function unique(label = "x"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

let clock = Date.parse("2026-12-20T15:00:00Z");
function at(): string {
  clock += 60_000;
  return new Date(clock).toISOString();
}

async function makeLead(
  values: {
    status?: LeadStatus;
    doNotCall?: boolean;
    email?: string;
    emailAllowed?: "yes" | "no" | "unknown";
    doNotEmail?: boolean;
    repId?: string | null;
  } = {},
) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Reply Org ${unique()}`, assignedRepId: values.repId ?? null })
    .returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria Lopez",
      workingEmail: values.email ?? `${unique("maria")}@example.org`,
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? false,
      doNotEmail: values.doNotEmail ?? false,
      doNotEmailReason: values.doNotEmail ? "unsubscribed" : null,
      doNotEmailAt: values.doNotEmail ? new Date() : null,
      assignedRepId: values.repId === undefined ? null : values.repId,
    })
    .returning();
  return { org, lead, address: lead.workingEmail!.toLowerCase() };
}

/** A campaign conversation in the fake Instantly: the campaign's email, then the lead's reply. */
function conversation(address: string, campaignId: string, replyText = "Yes, please send the details.\n\nOn Mon, Dec 14, outreach wrote:\n> Hello Maria") {
  const threadId = randomUUID();
  const sent = fake.addEmail({
    campaignId,
    lead: address,
    threadId,
    eaccount: MAILBOX,
    fromEmail: MAILBOX,
    toEmails: address,
    subject: "A grant for your food bank",
    text: "Hello Maria",
    ueType: 1,
    step: "1",
    at: at(),
  });
  const reply = fake.addEmail({
    campaignId,
    lead: address,
    threadId,
    eaccount: MAILBOX,
    fromEmail: address,
    toEmails: MAILBOX,
    subject: "Re: A grant for your food bank",
    text: replyText,
    ueType: 2,
    at: at(),
  });
  return { sent, reply, threadId };
}

/** A lead with a stored conversation in `campaignId`; returns the received message's CRM id. */
async function leadWithReply(values: Parameters<typeof makeLead>[0] = {}, campaignId = solo.id) {
  const made = await makeLead(values);
  const convo = conversation(made.address, campaignId);
  const result = await storeInstantlyThread(
    db(),
    fake,
    { leadIds: [made.lead.id], address: made.address, campaignId, campaignName: null, webhookEventId: null, fallback: null },
    { log: silent },
  );
  expect(result.status).toBe("stored");
  const [received] = await db()
    .select()
    .from(leadEmailMessages)
    .where(and(eq(leadEmailMessages.leadId, made.lead.id), eq(leadEmailMessages.instantlyEmailId, convo.reply.id)));
  fake.calls.length = 0;
  return { ...made, ...convo, messageId: received.id };
}

async function messagesOf(leadId: string) {
  return db().select().from(leadEmailMessages).where(eq(leadEmailMessages.leadId, leadId)).orderBy(leadEmailMessages.messageAt);
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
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

const replies = () => fake.calls.filter((c) => c.method === "replyToEmail");
const draft = { subject: "Re: A grant for your food bank", body: "Hi Maria,\nHere are the details.\nBest" };

async function deliver(payload: Record<string, unknown>) {
  const text = JSON.stringify(payload);
  return handleInstantlyWebhook(
    { body: text, headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: Buffer.byteLength(text) },
    { db: async () => db(), log: silent, client: () => fake, sleep: noSleep },
  );
}

function replyPayload(address: string, campaignId: string, extra: Record<string, unknown> = {}) {
  return {
    timestamp: at(),
    event_type: "reply_received",
    workspace: "11111111-1111-1111-1111-111111111111",
    campaign_id: campaignId,
    campaign_name: "Spring outreach",
    lead_email: address,
    email_account: MAILBOX,
    reply_subject: "Re: A grant for your food bank",
    reply_text: "Yes, please send the details.",
    ...extra,
  };
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  fake = createFakeInstantly();
  setInstantlyClientForTests(() => fake);
  vi.stubEnv("AUTH_URL", BASE);
  session.user = admin;
  await connectInstantlyWebhooks();
  secret = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
  solo = fake.addCampaign("Spring outreach");
  unassigned = fake.addCampaign("Admins' test");
  await setCampaignReps(solo.id, [sehar.id]);
});

beforeEach(() => {
  session.user = admin;
  fake.calls.length = 0;
  fake.replyAnswer = null;
  fake.ready = async () => {};
  resetInstantlyLimits();
  resetConversationRefreshLimits();
  vi.stubEnv("AUTH_URL", BASE);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("No network in unit tests");
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- Wording and pure helpers ----------------------------------------------------------------

describe("wording", () => {
  it("a reply's subject is Re: once", () => {
    expect(replySubject("A grant")).toBe("Re: A grant");
    expect(replySubject("Re: A grant")).toBe("Re: A grant");
    expect(replySubject("RE:A grant")).toBe("RE:A grant");
    expect(replySubject("AW: Hallo")).toBe("AW: Hallo");
    expect(replySubject("")).toBe("Re: your email");
    expect(replySubject(null)).toBe("Re: your email");
    expect(replySubject("Line\none")).toBe("Re: Line one");
    expect(replySubject("x".repeat(300)).length).toBe(200);
  });

  it("the timeline note carries the subject, the mailbox and the campaign, and reads back", () => {
    const note = instantlyReplyNote("Re: A grant", MAILBOX, "maria@example.org", "Spring outreach");
    expect(note).toBe(`Re: A grant\nFrom ${MAILBOX} to maria@example.org\nCampaign “Spring outreach”`);
    expect(parseInstantlyReplyNote(note)).toEqual({
      subject: "Re: A grant",
      mailbox: MAILBOX,
      rest: `From ${MAILBOX} to maria@example.org\nCampaign “Spring outreach”`,
    });
    expect(parseInstantlyReplyNote(null)).toEqual({ subject: "(no subject)", mailbox: null, rest: null });
  });

  it("the reply's HTML is the text escaped, with <br/> line breaks; HTML is only ever turned into text", () => {
    expect(replyHtml(`Hi <b>"Maria"</b> & co\r\nBye`)).toBe("Hi &lt;b&gt;&quot;Maria&quot;&lt;/b&gt; &amp; co<br/>Bye");
    expect(htmlToText("<p>Hello&nbsp;Maria</p><script>alert(1)</script><div>Line 2<br>3</div>")).toBe("Hello Maria\nLine 2\n3");
  });

  it("a reply's own words are split from the quoted email", () => {
    const { own, quoted } = splitReply("Yes, please.\n\nOn Mon, Dec 14, outreach wrote:\n> Hello Maria");
    expect(own).toBe("Yes, please.");
    expect(quoted).toContain("> Hello Maria");
    expect(splitReply("Just this")).toEqual({ own: "Just this", quoted: null });
  });

  it("each message says what it is", () => {
    expect(messageHeading({ kind: "campaign", step: "2", fromEmail: null, sentByName: null })).toBe("Campaign email, step 2");
    expect(messageHeading({ kind: "reply", step: null, fromEmail: "m@x.org", sentByName: null })).toBe("Reply from m@x.org");
    expect(messageHeading({ kind: "auto_reply", step: null, fromEmail: "m@x.org", sentByName: null })).toBe("Automatic reply from m@x.org");
    expect(messageHeading({ kind: "crm_reply", step: null, fromEmail: null, sentByName: "Sehar" })).toBe("Replied via Instantly by Sehar");
    expect(messageHeading({ kind: "sent", step: null, fromEmail: null, sentByName: null })).toBe("Sent from Instantly");
  });

  it("Settings → Instantly says which mailboxes a campaign sends from", () => {
    expect(campaignMailboxesText({ mailboxes: ["a@x.com", "b@x.com"] })).toBe("Sends from: a@x.com, b@x.com");
    expect(campaignMailboxesText({ mailboxes: [], mailboxesByTag: true })).toBe("Sends from mailboxes chosen by tag in Instantly");
    expect(campaignMailboxesText({ mailboxes: ["a@x.com"], mailboxesByTag: true })).toBe("Sends from: a@x.com, and mailboxes chosen by tag");
    expect(campaignMailboxesText({ mailboxes: [] })).toBe("No sending mailboxes set in Instantly");
    expect(campaignMailboxesText({})).toBeNull();
  });

  it("only the emails that mention the address, in a campaign, and not scheduled, belong to the conversation", () => {
    const base: InstantlyEmail = {
      id: "e1",
      threadId: "t1",
      campaignId: "c1",
      eaccount: MAILBOX,
      fromEmail: MAILBOX,
      toEmails: "Maria <maria@example.org>",
      lead: null,
      subject: "Hi",
      text: "Hi",
      html: null,
      bodyPartial: false,
      ueType: 1,
      isAutoReply: false,
      step: null,
      at: null,
    };
    const emails: InstantlyEmail[] = [
      base,
      { ...base, id: "e2", campaignId: null, fromEmail: "maria@example.org", toEmails: MAILBOX, ueType: 2 },
      { ...base, id: "e3", toEmails: "someone@else.org" },
      { ...base, id: "e4", ueType: 4 },
      { ...base, id: "e5", threadId: "t9", campaignId: null },
      { ...base, id: "e6", threadId: "t2", campaignId: "c2" },
    ];
    expect(conversationEmails(emails, "maria@example.org", null).map((e) => [e.id, e.campaignId])).toEqual([
      ["e1", "c1"],
      ["e2", "c1"],
      ["e6", "c2"],
    ]);
    expect(conversationEmails(emails, "maria@example.org", "c1").map((e) => e.id)).toEqual(["e1", "e2"]);
  });

  it("Instantly's failures are said in the rep's words; the unsure ones say to check Unibox", () => {
    expect(replyFailure(new InstantlyApiError("uncertain", "x")).message).toMatch(/may still have gone out: check the conversation in Instantly's Unibox/);
    expect(replyFailure(new InstantlyApiError("timeout", "x")).message).toMatch(/didn't confirm the reply.*Unibox/);
    expect(replyFailure(new InstantlyApiError("server", "x", 503)).message).toMatch(/HTTP 503.*Unibox/);
    expect(replyFailure(new InstantlyApiError("auth", "x", 403)).message).toMatch(/refused the CRM's API key \(HTTP 403\).*emails:create/);
    expect(replyFailure(new InstantlyApiError("plan", "x", 402)).message).toMatch(/no active paid plan/);
    expect(replyFailure(new InstantlyApiError("rate_limited", "x", 429)).message).toMatch(/rate limit.*Wait a minute/);
  });
});

// --- Reading conversations --------------------------------------------------------------------

describe("a reply's conversation is read from Instantly and stored", () => {
  it("after a reply_received delivery: the thread is stored once, newest last, the delivery's row says so, and open records hear it", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    const convo = conversation(address, solo.id);
    const result = await deliver(replyPayload(address, solo.id, { email_id: convo.reply.id }));
    expect(result.status).toBe(200);
    expect(result.fetchThread).toBeTypeOf("function");

    const { events } = await capture(() => result.fetchThread!());
    expect(events).toContainEqual(expect.objectContaining({ type: "conversation.changed", leadId: lead.id, leadAssignedRepId: sehar.id }));
    expect(fake.calls.filter((c) => c.method === "listEmails")).toEqual([
      { method: "listEmails", args: [{ lead: address, campaignId: solo.id }] },
    ]);

    const rows = await messagesOf(lead.id);
    expect(rows.map((r) => [r.instantlyEmailId, r.direction, r.ueType, r.source, r.mailbox])).toEqual([
      [convo.sent.id, "out", 1, "instantly", MAILBOX],
      [convo.reply.id, "in", 2, "instantly", MAILBOX],
    ]);
    expect(rows[1].campaignName).toBe("Spring outreach");
    const [event] = await db().select().from(instantlyWebhookEvents).where(eq(instantlyWebhookEvents.id, rows[1].webhookEventId!));
    expect(event.threadFetch).toMatchObject({ status: "stored", messages: 2, added: 2, usedFallback: false });

    // The same read again (Instantly retried, or Check Instantly): nothing twice.
    const again = await storeInstantlyThread(
      db(),
      fake,
      { leadIds: [lead.id], address, campaignId: solo.id, campaignName: null, webhookEventId: null, fallback: null },
      { log: silent },
    );
    expect(again).toMatchObject({ status: "stored", messages: 2, added: 0 });
    expect(await messagesOf(lead.id)).toHaveLength(2);

    session.user = sehar;
    const shown = await getLeadConversation(lead.id);
    expect(shown.messages.map((m) => [m.kind, m.text, m.quoted !== null, m.partial])).toEqual([
      ["campaign", "Hello Maria", false, false],
      ["reply", "Yes, please send the details.", true, false],
    ]);
    expect(shown.messages.map((m) => m.canReply)).toEqual([false, true]);
    expect(shown.blocked).toBeNull();
    expect(shown.configured).toBe(true);
  });

  it("Instantly can't be read: the delivery's text stands in, marked partial, the failure is logged on the delivery row, nothing is thrown; Check Instantly replaces it", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    const result = await deliver(replyPayload(address, solo.id));
    fake.failNextWith(new InstantlyApiError("rate_limited", "Instantly's rate limit was reached.", 429), "listEmails");
    await expect(result.fetchThread!()).resolves.toBeUndefined();

    let rows = await messagesOf(lead.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "webhook", direction: "in", instantlyEmailId: null, bodyText: "Yes, please send the details.", mailbox: MAILBOX });
    const [event] = await db().select().from(instantlyWebhookEvents).where(eq(instantlyWebhookEvents.id, rows[0].webhookEventId!));
    expect(event.threadFetch).toMatchObject({ status: "fallback", usedFallback: true, error: "Instantly's rate limit was reached." });

    session.user = sehar;
    const shown = await getLeadConversation(lead.id);
    expect(shown.messages).toHaveLength(1);
    expect(shown.messages[0]).toMatchObject({ kind: "reply", partial: true, canReply: false });

    // Instantly answers again: Check Instantly stores its copy and the stand-in goes.
    const convo = conversation(address, solo.id);
    expect(await refreshLeadConversation(lead.id, { log: silent })).toEqual({ messages: 2, added: 2 });
    rows = await messagesOf(lead.id);
    expect(rows.map((r) => [r.instantlyEmailId, r.source])).toEqual([
      [convo.sent.id, "instantly"],
      [convo.reply.id, "instantly"],
    ]);
  });

  it("neither Instantly nor a stand-in: the failure is recorded, and Check Instantly says Instantly couldn't be read", async () => {
    const { lead, address } = await makeLead();
    fake.failNextWith(new InstantlyApiError("server", "Instantly had a problem (HTTP 502).", 502), "listEmails");
    const out = await fetchThreadForDelivery(
      db(),
      fake,
      { leadIds: [lead.id], address, campaignId: solo.id, campaignName: null, webhookEventId: null, fallback: null },
      { log: silent },
    );
    expect(out).toMatchObject({ status: "failed", error: "Instantly had a problem (HTTP 502)." });
    fake.failNextWith(new InstantlyApiError("server", "Instantly had a problem (HTTP 502).", 502), "listEmails");
    await expect(refreshLeadConversation(lead.id, { log: silent })).rejects.toThrow("Instantly had a problem (HTTP 502).");
    await expect(refreshLeadConversation(lead.id, { client: null })).rejects.toBeInstanceOf(NotConfiguredError);
  });

  it("a long body Instantly listed only in part is read in full", async () => {
    const { lead, address } = await makeLead();
    const convo = conversation(address, solo.id);
    const original = fake.emails.find((e) => e.id === convo.reply.id)!;
    const list = fake.listEmails.bind(fake);
    fake.listEmails = async (input) => (await list(input)).map((e) => (e.id === original.id ? { ...e, text: "Yes, ple", bodyPartial: true } : e));
    try {
      await storeInstantlyThread(
        db(),
        fake,
        { leadIds: [lead.id], address, campaignId: solo.id, campaignName: null, webhookEventId: null, fallback: null },
        { log: silent },
      );
    } finally {
      fake.listEmails = list;
    }
    expect(fake.calls.filter((c) => c.method === "getEmail")).toEqual([{ method: "getEmail", args: [original.id] }]);
    const rows = await messagesOf(lead.id);
    expect(rows[1].bodyText).toBe(original.text);
  });

  it("a lead in Trash gets nothing stored; a stop reply still stores the conversation (the lead becomes do not email)", async () => {
    const trashed = await makeLead();
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, trashed.lead.id));
    conversation(trashed.address, solo.id);
    const none = await storeInstantlyThread(
      db(),
      fake,
      { leadIds: [trashed.lead.id], address: trashed.address, campaignId: solo.id, campaignName: null, webhookEventId: null, fallback: null },
      { log: silent },
    );
    expect(none.added).toBe(0);
    expect(await messagesOf(trashed.lead.id)).toHaveLength(0);

    const { lead, address } = await makeLead({ repId: sehar.id });
    conversation(address, solo.id, "stop");
    const result = await deliver(replyPayload(address, solo.id, { reply_text: "stop" }));
    await result.fetchThread!();
    expect((await leadRow(lead.id)).doNotEmail).toBe(true);
    session.user = sehar;
    const shown = await getLeadConversation(lead.id);
    expect(shown.messages).toHaveLength(2);
    expect(shown.blocked).toMatch(/.+/);
    expect(shown.messages.every((m) => !m.canReply)).toBe(true);
  });
});

// --- Who sees what ----------------------------------------------------------------------------

describe("who sees a conversation (unit 2.8's campaign rule)", () => {
  it("a rep sees the messages of campaigns assigned to them; an admin all; another rep's lead is not found", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    conversation(address, solo.id);
    conversation(address, unassigned.id);
    await refreshLeadConversation(lead.id, { log: silent });
    expect(await messagesOf(lead.id)).toHaveLength(4);

    session.user = admin;
    expect((await getLeadConversation(lead.id)).messages).toHaveLength(4);
    session.user = sehar;
    const mine = await getLeadConversation(lead.id);
    expect(mine.messages).toHaveLength(2);
    expect(new Set(mine.messages.map((m) => m.campaignId))).toEqual(new Set([solo.id]));
    session.user = eman;
    await expect(getLeadConversation(lead.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getLeadConversation("not-a-uuid")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("an unassigned lead: a rep without the campaign sees no messages and can't open or send a reply in it; an admin can", async () => {
    const { lead, messageId } = await leadWithReply({ repId: null }, unassigned.id);
    session.user = sehar;
    expect((await getLeadConversation(lead.id)).messages).toEqual([]);
    await expect(getInstantlyReplyInfo(messageId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(sendInstantlyReply(messageId, draft, randomUUID())).rejects.toBeInstanceOf(ForbiddenError);
    expect(replies()).toHaveLength(0);

    session.user = admin;
    const info = await getInstantlyReplyInfo(messageId);
    expect(info).toMatchObject({ fromMailbox: MAILBOX, subject: "Re: A grant for your food bank", blocked: null });
    await sendInstantlyReply(messageId, draft, randomUUID());
    expect(replies()).toHaveLength(1);
  });

  it("a rep can't reply on another rep's lead, even in their own campaign", async () => {
    const { messageId } = await leadWithReply({ repId: eman.id });
    session.user = sehar;
    await expect(sendInstantlyReply(messageId, draft, randomUUID())).rejects.toBeInstanceOf(NotFoundError);
    expect(replies()).toHaveLength(0);
  });
});

// --- Replying ---------------------------------------------------------------------------------

describe("replying from the CRM through Instantly", () => {
  it("sends Instantly the exact reply from the conversation's mailbox; the timeline says who; nothing else about the lead changes", async () => {
    const { lead, reply, messageId } = await leadWithReply({ repId: sehar.id, status: "email_requested" });
    const before = await leadRow(lead.id);
    session.user = sehar;
    const info = await getInstantlyReplyInfo(messageId);
    expect(info).toEqual({
      messageId,
      leadId: lead.id,
      organizationName: expect.stringMatching(/^Reply Org/),
      campaignName: "Spring outreach",
      fromMailbox: MAILBOX,
      toEmail: lead.workingEmail!.toLowerCase(),
      toName: "Maria Lopez",
      subject: "Re: A grant for your food bank",
      blocked: null,
    });

    const key = randomUUID();
    const { result, events } = await capture(() => sendInstantlyReply(messageId, draft, key));
    expect(result).toMatchObject({ already: false, fromMailbox: MAILBOX, toEmail: lead.workingEmail!.toLowerCase(), subject: draft.subject });
    expect(replies()).toEqual([
      {
        method: "replyToEmail",
        args: [
          {
            replyToUuid: reply.id,
            eaccount: MAILBOX,
            subject: "Re: A grant for your food bank",
            text: "Hi Maria,\nHere are the details.\nBest",
            html: "Hi Maria,<br/>Here are the details.<br/>Best",
          },
        ],
      },
    ]);

    const after = await leadRow(lead.id);
    expect(after.status).toBe(before.status);
    expect(after.assignedRepId).toBe(before.assignedRepId);
    expect(after.doNotCall).toBe(false);
    expect(after.doNotEmail).toBe(false);
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({
      kind: "instantly_reply_sent",
      fromStatus: before.status,
      toStatus: before.status,
      changedById: sehar.id,
      source: "manual",
      note: instantlyReplyNote(draft.subject, MAILBOX, lead.workingEmail!.toLowerCase(), "Spring outreach"),
    });
    const out = (await messagesOf(lead.id)).at(-1)!;
    expect(out).toMatchObject({ direction: "out", source: "crm", sentById: sehar.id, inReplyToId: messageId, sendKey: key, historyId: row.id, mailbox: MAILBOX });
    expect(events).toContainEqual(expect.objectContaining({ type: "lead.changed" }));

    // The record shows it as the CRM's reply, by Sehar.
    const shown = await getLeadConversation(lead.id);
    expect(shown.messages.at(-1)).toMatchObject({ kind: "crm_reply", sentByName: "Sehar", text: draft.body });

    // Read from Instantly again: still one reply, the person's own words kept.
    await refreshLeadConversation(lead.id, { log: silent });
    const all = await messagesOf(lead.id);
    expect(all.filter((m) => m.direction === "out" && m.ueType === 3)).toHaveLength(1);
    expect(all.at(-1)).toMatchObject({ source: "crm", bodyText: draft.body });
  });

  it("the same request twice (a retry after a lost answer) sends once", async () => {
    const { lead, messageId } = await leadWithReply({ repId: sehar.id });
    session.user = sehar;
    const key = randomUUID();
    const [a, b] = await Promise.all([sendInstantlyReply(messageId, draft, key), sendInstantlyReply(messageId, draft, key)]);
    expect([a.already, b.already].sort()).toEqual([false, true]);
    const third = await sendInstantlyReply(messageId, draft, key);
    expect(third.already).toBe(true);
    expect(replies()).toHaveLength(1);
    expect((await historyOf(lead.id)).filter((h) => h.kind === "instantly_reply_sent")).toHaveLength(1);
    // Another person can't reuse the key; a new draft (new key) is a new reply.
    session.user = admin;
    await expect(sendInstantlyReply(messageId, draft, key)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(sendInstantlyReply(messageId, draft, "not-a-key")).rejects.toBeInstanceOf(InvalidInputError);
    await sendInstantlyReply(messageId, draft, randomUUID());
    expect(replies()).toHaveLength(2);
  });

  it("Instantly gave no id for the reply: its copy, read later, becomes the CRM's reply instead of a second one", async () => {
    const { lead, messageId } = await leadWithReply({ repId: sehar.id });
    session.user = sehar;
    fake.replyAnswer = { id: null };
    await sendInstantlyReply(messageId, draft, randomUUID());
    fake.replyAnswer = null;
    let outs = (await messagesOf(lead.id)).filter((m) => m.source === "crm");
    expect(outs).toHaveLength(1);
    expect(outs[0].instantlyEmailId).toBeNull();
    await refreshLeadConversation(lead.id, { log: silent });
    outs = (await messagesOf(lead.id)).filter((m) => m.direction === "out" && m.ueType === 3);
    expect(outs).toHaveLength(1);
    expect(outs[0]).toMatchObject({ source: "crm", sentById: sehar.id });
    expect(outs[0].instantlyEmailId).not.toBeNull();
  });

  const refusals: {
    label: string;
    values?: Parameters<typeof makeLead>[0];
    after?: (made: Awaited<ReturnType<typeof leadWithReply>>) => Promise<void>;
    error: new (...args: never[]) => Error;
  }[] = [
    { label: "do not call", values: { doNotCall: true, status: "do_not_call" }, error: DoNotCallError },
    {
      label: "paused (its phone matches a do-not-call lead)",
      after: async (m) => {
        await db().insert(reviewItems).values({ organizationId: m.org.id, leadId: m.lead.id, reason: "dnc_phone", details: {} });
      },
      error: OutreachPausedError,
    },
    { label: "do not email", values: { doNotEmail: true }, error: DoNotEmailError },
    { label: "Email allowed = No", values: { emailAllowed: "no" }, error: DoNotEmailError },
    {
      label: "in Trash",
      after: async (m) => {
        await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, m.lead.id));
      },
      error: NotFoundError,
    },
    {
      label: "its address unsubscribed on another lead",
      after: async (m) => {
        await makeLead({ email: m.address, doNotEmail: true });
      },
      error: AddressUnsubscribedError,
    },
    {
      label: "the conversation's address is no longer the lead's",
      after: async (m) => {
        await db().update(leads).set({ workingEmail: `${unique("new")}@example.org` }).where(eq(leads.id, m.lead.id));
      },
      error: InvalidInputError,
    },
  ];

  for (const refusal of refusals) {
    it(`refuses a reply to a lead that is ${refusal.label}: Instantly is never called and nothing is recorded`, async () => {
      const made = await leadWithReply({ repId: sehar.id, ...refusal.values });
      await refusal.after?.(made);
      const before = await historyOf(made.lead.id);
      for (const user of [sehar, admin]) {
        session.user = user;
        await expect(sendInstantlyReply(made.messageId, draft, randomUUID())).rejects.toBeInstanceOf(refusal.error);
        const action = await sendInstantlyReplyAction(made.messageId, draft, randomUUID());
        expect(action.ok).toBe(false);
      }
      expect(replies()).toHaveLength(0);
      expect(await historyOf(made.lead.id)).toHaveLength(before.length);
      expect((await messagesOf(made.lead.id)).filter((m) => m.source === "crm")).toHaveLength(0);
      if (refusal.error !== NotFoundError) {
        session.user = sehar;
        expect((await getInstantlyReplyInfo(made.messageId)).blocked).toMatch(/.+/);
        if (refusal.error !== InvalidInputError) {
          const shown = await getLeadConversation(made.lead.id);
          expect(shown.blocked).toMatch(/.+/);
          expect(shown.messages.some((m) => m.canReply)).toBe(false);
        }
      }
    });
  }

  it("a stand-in without Instantly's id can't be answered; an empty or too-long draft is refused; nothing is sent", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    const result = await deliver(replyPayload(address, solo.id));
    fake.failNextWith(new InstantlyApiError("network", "Couldn't reach Instantly."), "listEmails");
    await result.fetchThread!();
    const [standIn] = await messagesOf(lead.id);
    session.user = sehar;
    await expect(sendInstantlyReply(standIn.id, draft, randomUUID())).rejects.toThrow(/Check Instantly/);

    const ok = await leadWithReply({ repId: sehar.id });
    await expect(sendInstantlyReply(ok.messageId, { subject: "", body: "x" }, randomUUID())).rejects.toBeInstanceOf(InvalidInputError);
    await expect(sendInstantlyReply(ok.messageId, { subject: "Re: x", body: "" }, randomUUID())).rejects.toBeInstanceOf(InvalidInputError);
    await expect(sendInstantlyReply(ok.messageId, { subject: "Re: x", body: "x".repeat(20_001) }, randomUUID())).rejects.toBeInstanceOf(
      InvalidInputError,
    );
    await expect(sendInstantlyReply(ok.messageId, draft, randomUUID(), { client: null })).rejects.toBeInstanceOf(NotConfiguredError);
    expect(replies()).toHaveLength(0);
  });

  const failures: { kind: ConstructorParameters<typeof InstantlyApiError>[0]; status: number | null; says: RegExp }[] = [
    { kind: "auth", status: 401, says: /refused the CRM's API key \(HTTP 401\)/ },
    { kind: "auth", status: 403, says: /refused the CRM's API key \(HTTP 403\)/ },
    { kind: "plan", status: 402, says: /no active paid plan/ },
    { kind: "rate_limited", status: 429, says: /rate limit/ },
    { kind: "server", status: 500, says: /HTTP 500.*Unibox/ },
    { kind: "timeout", status: null, says: /didn't confirm.*Unibox/ },
    { kind: "uncertain", status: 400, says: /may still have gone out/ },
  ];

  for (const failure of failures) {
    it(`Instantly fails (${failure.kind}${failure.status ? ` ${failure.status}` : ""}): the rep is told why and nothing is recorded as sent`, async () => {
      const { lead, messageId } = await leadWithReply({ repId: sehar.id });
      const before = await historyOf(lead.id);
      session.user = sehar;
      fake.failNextWith(new InstantlyApiError(failure.kind, "Instantly's own words", failure.status), "replyToEmail");
      const action = await sendInstantlyReplyAction(messageId, draft, randomUUID());
      expect(action.ok).toBe(false);
      if (!action.ok) expect(action.error).toMatch(failure.says);
      expect(replies()).toHaveLength(1);
      expect(await historyOf(lead.id)).toHaveLength(before.length);
      expect((await messagesOf(lead.id)).filter((m) => m.source === "crm")).toHaveLength(0);
    });
  }
});

// --- Settings → Instantly ------------------------------------------------------------------------

describe("Settings → Instantly shows each campaign's sending mailboxes", () => {
  it("from the campaign list, with no extra request", async () => {
    const campaign = fake.campaigns.find((c) => c.id === solo.id)!;
    campaign.mailboxes = [MAILBOX, "second@properlypr-mail.com"];
    try {
      const view = await getCampaignAssignments();
      expect(view.campaigns.find((c) => c.id === solo.id)?.mailboxes).toEqual([MAILBOX, "second@properlypr-mail.com"]);
      expect(view.campaigns.find((c) => c.id === unassigned.id)).not.toHaveProperty("mailboxes");
      expect(fake.calls.map((c) => c.method)).toEqual(["listCampaigns"]);
    } finally {
      delete campaign.mailboxes;
    }
  });
});

describe("review notes: what Check Instantly counts, and a later reply Instantly doesn't list yet", () => {
  it("Check Instantly counts only what this person sees: nothing for a rep without the campaign", async () => {
    const { lead, address } = await makeLead({ repId: null });
    conversation(address, unassigned.id);
    session.user = sehar;
    expect(await refreshLeadConversation(lead.id, { log: silent })).toEqual({ messages: 0, added: 0 });
    expect(await messagesOf(lead.id)).toHaveLength(2);
    expect((await getLeadConversation(lead.id)).messages).toEqual([]);
    session.user = admin;
    expect(await refreshLeadConversation(lead.id, { log: silent })).toEqual({ messages: 2, added: 0 });
  });

  it("a second reply Instantly doesn't list yet stands in until it does; an older listed reply doesn't remove it", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    conversation(address, solo.id);
    const first = await deliver(replyPayload(address, solo.id));
    await first.fetchThread!();
    expect((await messagesOf(lead.id)).map((m) => m.source)).toEqual(["instantly", "instantly"]);

    // The lead writes again; the delivery arrives before Instantly lists the new email.
    clock += 30 * 60_000;
    const second = await deliver(replyPayload(address, solo.id, { reply_text: "Also, can we talk on Friday?" }));
    await second.fetchThread!();
    let rows = await messagesOf(lead.id);
    expect(rows.map((m) => m.source)).toEqual(["instantly", "instantly", "webhook"]);
    expect(rows[2].bodyText).toBe("Also, can we talk on Friday?");
    const [event] = await db().select().from(instantlyWebhookEvents).where(eq(instantlyWebhookEvents.id, rows[2].webhookEventId!));
    expect(event.threadFetch).toMatchObject({ status: "stored", usedFallback: true });

    // A read that still lists only the first reply keeps the stand-in.
    await refreshLeadConversation(lead.id, { log: silent });
    expect((await messagesOf(lead.id)).map((m) => m.source)).toEqual(["instantly", "instantly", "webhook"]);

    // Instantly lists it now: its copy replaces the stand-in.
    const latest = fake.addEmail({
      campaignId: solo.id,
      lead: address,
      eaccount: MAILBOX,
      fromEmail: address,
      toEmails: MAILBOX,
      subject: "Re: A grant for your food bank",
      text: "Also, can we talk on Friday?",
      ueType: 2,
      at: new Date(clock - 60_000).toISOString(),
    });
    // The second check of this lead within 30 s would wait out the cooldown (unit 2.13).
    resetConversationRefreshLimits();
    await refreshLeadConversation(lead.id, { log: silent });
    rows = await messagesOf(lead.id);
    expect(rows.map((m) => m.source)).toEqual(["instantly", "instantly", "instantly"]);
    expect(rows[2].instantlyEmailId).toBe(latest.id);
  });
});

// --- Unit 2.13: the cooldown on "Check Instantly" (done rule phase2-followups.md 6) ---------------

describe("Check Instantly's cooldown (unit 2.13)", () => {
  const T = Date.parse("2026-12-21T16:00:00Z");
  const listCalls = () => fake.calls.filter((c) => c.method === "listEmails").length;

  it("a second check of the same lead within 30 s is refused on the server, asks Instantly nothing, and says how long to wait", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    conversation(address, solo.id);
    session.user = sehar;
    expect(await refreshLeadConversation(lead.id, { log: silent, now: T })).toEqual({ messages: 2, added: 2 });
    const before = listCalls();
    expect(before).toBe(1);

    const refused = await refreshLeadConversation(lead.id, { log: silent, now: T + 12_000 }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RateLimitedError);
    expect(refused).toMatchObject({
      retryAfterSeconds: 18,
      reason: "Instantly was checked for this lead less than 30 seconds ago.",
      message: "Instantly was checked for this lead less than 30 seconds ago. Check again in 18 s.",
    });
    expect(listCalls()).toBe(before);

    // Another person may check the same lead meanwhile; after 30 s the rep may again.
    session.user = admin;
    await expect(refreshLeadConversation(lead.id, { log: silent, now: T + 13_000 })).resolves.toMatchObject({ messages: 2 });
    session.user = sehar;
    await expect(refreshLeadConversation(lead.id, { log: silent, now: T + 30_000 })).resolves.toEqual({ messages: 2, added: 0 });
  });

  it("at most 10 checks a minute per person across leads; the 11th is refused with the wait", async () => {
    session.user = admin;
    const made = [];
    for (let i = 0; i < 11; i++) made.push(await makeLead());
    for (let i = 0; i < 10; i++) {
      await expect(refreshLeadConversation(made[i].lead.id, { log: silent, now: T + i * 1_000 })).resolves.toBeDefined();
    }
    const calls = listCalls();
    const refused = await refreshLeadConversation(made[10].lead.id, { log: silent, now: T + 20_000 }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RateLimitedError);
    expect(refused).toMatchObject({ retryAfterSeconds: 40, message: expect.stringMatching(/10 times in the last minute.*Check again in 40 s\.$/) });
    expect(listCalls()).toBe(calls);
    // Another person isn't held back by this one's checks.
    session.user = sehar;
    const own = await makeLead({ repId: sehar.id });
    await expect(refreshLeadConversation(own.lead.id, { log: silent, now: T + 20_000 })).resolves.toBeDefined();
    // A minute after the first check, the admin's 11th goes through.
    session.user = admin;
    await expect(refreshLeadConversation(made[10].lead.id, { log: silent, now: T + 60_000 })).resolves.toBeDefined();
  });

  it("a check Instantly failed still counts (it cost a read); refusals before Instantly would be asked don't", async () => {
    const { lead } = await makeLead();
    // Not set up: refused before the cooldown, so it doesn't use it up.
    await expect(refreshLeadConversation(lead.id, { client: null, now: T })).rejects.toBeInstanceOf(NotConfiguredError);
    fake.failNextWith(new InstantlyApiError("server", "Instantly had a problem (HTTP 502).", 502), "listEmails");
    await expect(refreshLeadConversation(lead.id, { log: silent, now: T + 1 })).rejects.toThrow("Instantly had a problem (HTTP 502).");
    await expect(refreshLeadConversation(lead.id, { log: silent, now: T + 2 })).rejects.toBeInstanceOf(RateLimitedError);
    // A lead with no address never reaches Instantly and isn't counted either.
    const bare = await makeLead();
    await db().update(leads).set({ workingEmail: null }).where(eq(leads.id, bare.lead.id));
    await expect(refreshLeadConversation(bare.lead.id, { log: silent, now: T + 3 })).rejects.toBeInstanceOf(InvalidInputError);
    await db().update(leads).set({ workingEmail: bare.address }).where(eq(leads.id, bare.lead.id));
    await expect(refreshLeadConversation(bare.lead.id, { log: silent, now: T + 4 })).resolves.toBeDefined();
  });

  it("the read after a reply webhook is never refused and doesn't use up the person's checks", async () => {
    const { lead, address } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await refreshLeadConversation(lead.id, { log: silent });
    await expect(refreshLeadConversation(lead.id, { log: silent })).rejects.toBeInstanceOf(RateLimitedError);
    // Instantly delivers a reply now: its conversation is read and stored all the same.
    conversation(address, solo.id);
    const result = await deliver(replyPayload(address, solo.id));
    await result.fetchThread!();
    expect((await messagesOf(lead.id)).map((m) => m.source)).toEqual(["instantly", "instantly"]);
    // And the next webhook for another lead too, however many arrive.
    for (let i = 0; i < 12; i++) {
      const other = await makeLead({ repId: sehar.id });
      conversation(other.address, solo.id);
      const delivered = await deliver(replyPayload(other.address, solo.id));
      await delivered.fetchThread!();
      expect(await messagesOf(other.lead.id)).toHaveLength(2);
    }
  });

  it("the action hands the refusal to the button: why, and the wait in seconds", async () => {
    const { lead } = await makeLead();
    const first = await refreshConversationAction(lead.id);
    expect(first.ok).toBe(true);
    const second = await refreshConversationAction(lead.id);
    expect(second).toMatchObject({
      ok: false,
      reason: "Instantly was checked for this lead less than 30 seconds ago.",
      retryAfterSeconds: expect.any(Number),
    });
    if (second.ok || !("retryAfterSeconds" in second)) throw new Error("expected a cooldown refusal");
    expect(second.retryAfterSeconds).toBeGreaterThanOrEqual(29);
    expect(second.retryAfterSeconds).toBeLessThanOrEqual(30);
    expect(second.error).toBe(`${second.reason} Check again in ${second.retryAfterSeconds} s.`);
  });
});