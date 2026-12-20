import { and, asc, desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { instantlyWebhookEvents, instantlyWebhooks, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { listedInstantlyEvents } from "@/lib/instantly-events";
import type { LeadStatus } from "@/lib/status-values";
import { clearDoNotEmail } from "@/server/do-not-email";
import { DoNotCallError, DoNotEmailError, ForbiddenError, InvalidInputError, ConflictError, NotConfiguredError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import {
  handleInstantlyWebhook,
  hashInstantlySecret,
  INSTANTLY_WEBHOOK_MAX_BYTES,
  removeFromInstantlyCampaigns,
  resetInstantlyLimits,
} from "@/server/instantly";
import {
  connectInstantlyWebhooks,
  getInstantlyOverview,
  removeInstantlyWebhook,
  setInstantlyClientForTests,
} from "@/server/instantly-settings";
import { applyLeadChangeInTx, getLead, getToday, INSTANTLY_ACTOR } from "@/server/leads";
import { assertEmailAllowed, assertOutreachAllowed } from "@/server/outreach";
import { listReviewItems } from "@/server/review";
import { restoreOrganization, trashOrganization } from "@/server/trash";
import { createFakeInstantly, type FakeInstantly } from "../helpers/fake-instantly";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.7: Instantly's events in the CRM (docs/done/instantly.md rules 2-5
 * and 7; all-features.md 2). The real `handleInstantlyWebhook` against a
 * seeded in-memory database, with an in-memory Instantly
 * (tests/helpers/fake-instantly.ts) for Settings → Instantly and the
 * unsubscribe follow-up. `fetch` is stubbed to fail, so nothing reaches the
 * real Instantly.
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

const db = setupTestDb();
const silent = { warn: () => {}, error: () => {} };
const noSleep = async () => {};

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let fake: FakeInstantly;
let secret: string;
let n = 0;

function unique(label = "inst"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(
  values: {
    status?: LeadStatus;
    doNotCall?: boolean;
    workingEmail?: string | null;
    publishedEmail?: string | null;
    emailAllowed?: "yes" | "no" | "unknown";
    repId?: string | null;
    phone?: string | null;
  } = {},
) {
  const name = `Instantly Org ${unique()}`;
  const [org] = await db().insert(organizations).values({ name, assignedRepId: values.repId ?? null }).returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: values.phone ?? null,
      workingEmail: values.workingEmail === undefined ? `${unique("pat")}@example.org` : values.workingEmail,
      publishedEmailCandidate: values.publishedEmail ?? null,
      emailAllowed: values.emailAllowed ?? "yes",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name };
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

async function instantlyRows(leadId: string) {
  return (await historyOf(leadId)).filter((h) => h.source === "instantly");
}

async function leadById(leadId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
  return row;
}

async function logRows() {
  return db().select().from(instantlyWebhookEvents).orderBy(desc(instantlyWebhookEvents.createdAt), desc(instantlyWebhookEvents.id));
}

let clock = Date.parse("2026-12-20T15:00:00Z");
function stamp(): string {
  clock += 1_000;
  return new Date(clock).toISOString();
}

function payload(eventType: string, email: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    timestamp: stamp(),
    event_type: eventType,
    workspace: "11111111-1111-1111-1111-111111111111",
    campaign_id: "22222222-2222-2222-2222-222222222222",
    campaign_name: "Spring outreach",
    ...(email !== null ? { lead_email: email } : {}),
    ...extra,
  };
}

async function deliver(
  body: unknown,
  { token = secret, raw }: { token?: string | null; raw?: string | null } = {},
) {
  const text = raw !== undefined ? raw : JSON.stringify(body);
  const headers = new Headers(token ? { authorization: `Bearer ${token}` } : {});
  return handleInstantlyWebhook(
    { body: text, headers, bodyBytes: text === null ? INSTANTLY_WEBHOOK_MAX_BYTES + 1 : Buffer.byteLength(text) },
    { db: async () => db(), log: silent, client: () => fake, sleep: noSleep },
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

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  // The connection every delivery uses: made through Settings → Instantly, as an admin would.
  fake = createFakeInstantly();
  setInstantlyClientForTests(() => fake);
  vi.stubEnv("AUTH_URL", "https://crm.example.com");
  session.user = admin;
  await connectInstantlyWebhooks();
  secret = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
});

beforeEach(() => {
  session.user = admin;
  resetInstantlyLimits();
  vi.stubEnv("AUTH_URL", "https://crm.example.com");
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

describe("verifying a delivery (rule 7)", () => {
  it("connecting gives Instantly a long random secret in a header and stores only its hash", async () => {
    const [row] = await db().select().from(instantlyWebhooks);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(row.secretHash).toBe(hashInstantlySecret(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row.targetUrl).toBe("https://crm.example.com/api/instantly/webhook");
    expect(row.eventType).toBe("all_events");
    expect(fake.webhooks[0]).toMatchObject({ targetUrl: row.targetUrl, eventType: "all_events", name: "ProperlyPR CRM" });
  });

  it("accepts a delivery with the secret", async () => {
    const { lead } = await makeLead();
    const result = await deliver(payload("email_opened", lead.workingEmail));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, outcome: "processed" });
    expect(await instantlyRows(lead.id)).toHaveLength(1);
  });

  it("refuses (401) a wrong secret and a missing one, logs them as refused and changes nothing", async () => {
    const { lead } = await makeLead();
    const before = await logRows();
    const wrong = await deliver(payload("reply_received", lead.workingEmail), { token: "x".repeat(43) });
    const missing = await deliver(payload("reply_received", lead.workingEmail), { token: null });
    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(wrong.body).toEqual({ ok: false, error: "unauthorized" });
    const all = await logRows();
    const rows = all.slice(0, all.length - before.length);
    expect(rows.map((r) => r.outcome)).toEqual(["refused", "refused"]);
    expect(rows.every((r) => r.httpStatus === 401 && r.payload === null && r.leadEmail === null)).toBe(true);
    expect(await instantlyRows(lead.id)).toHaveLength(0);
    expect((await leadById(lead.id)).status).toBe("new");
  });

  it("checks the secret before reading the body", async () => {
    let reads = 0;
    const reader = async () => {
      reads++;
      return { body: "{}", bytes: 2 };
    };
    const refused = await handleInstantlyWebhook(
      { body: reader, headers: new Headers({ authorization: `Bearer ${"y".repeat(43)}` }), bodyBytes: 3_999_000 },
      { db: async () => db(), log: silent, client: () => fake, sleep: noSleep },
    );
    expect(refused.status).toBe(401);
    expect(reads).toBe(0);
    const [log] = await logRows();
    expect(log).toMatchObject({ outcome: "refused", httpStatus: 401, bodyBytes: 3_999_000 });

    const { lead } = await makeLead();
    const text = JSON.stringify(payload("email_opened", lead.workingEmail));
    const accepted = await handleInstantlyWebhook(
      {
        body: async () => ({ body: text, bytes: Buffer.byteLength(text) }),
        headers: new Headers({ authorization: `Bearer ${secret}` }),
        bodyBytes: 0,
      },
      { db: async () => db(), log: silent, client: () => fake, sleep: noSleep },
    );
    expect(accepted.status).toBe(200);
    const [ok] = await logRows();
    expect(ok.bodyBytes).toBe(Buffer.byteLength(text));
    const tooBig = await handleInstantlyWebhook(
      { body: async () => ({ body: null, bytes: 4_000_001 }), headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: 0 },
      { db: async () => db(), log: silent, client: () => fake, sleep: noSleep },
    );
    expect(tooBig.status).toBe(413);
  });

  it("refuses a body over 4 MB (413) and one that isn't JSON (400), both logged", async () => {
    expect(INSTANTLY_WEBHOOK_MAX_BYTES).toBe(4_000_000);
    const big = await deliver(null, { raw: null });
    expect(big.status).toBe(413);
    const notJson = await deliver(null, { raw: "{not json" });
    expect(notJson.status).toBe(400);
    const [last, first] = await logRows();
    expect(first).toMatchObject({ outcome: "refused", httpStatus: 413 });
    expect(last).toMatchObject({ outcome: "refused", httpStatus: 400 });
  });

  it("logs at most 60 refused deliveries a minute per instance, counting the rest", async () => {
    const before = (await logRows()).length;
    for (let i = 0; i < 65; i++) await deliver({}, { token: null });
    const rows = await logRows();
    expect(rows.length - before).toBe(60);
  });
});

describe("once only", () => {
  it("a repeat of the same event is logged as ignored and does nothing again", async () => {
    const { lead } = await makeLead();
    const body = payload("reply_received", lead.workingEmail, { step: 1, variant: 2, reply_text: "Sure, send it" });
    const first = await deliver(body);
    const second = await deliver(body);
    expect(first.body).toMatchObject({ outcome: "processed" });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ outcome: "ignored" });
    expect(await instantlyRows(lead.id)).toHaveLength(1);
    const [repeat, original] = await logRows();
    expect(repeat).toMatchObject({ outcome: "ignored", dedupeKey: null, eventType: "reply_received" });
    expect(repeat.detail).toContain("repeat");
    expect(original.dedupeKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the same event at another step or time is a new event", async () => {
    const { lead } = await makeLead();
    const body = payload("email_opened", lead.workingEmail, { step: 1 });
    await deliver(body);
    await deliver({ ...body, step: 2 });
    await deliver({ ...body, timestamp: stamp() });
    expect(await instantlyRows(lead.id)).toHaveLength(3);
  });
});

describe("each event kind (rules 2 and 3)", () => {
  for (const { type, rule } of listedInstantlyEvents()) {
    it(`${type}: one timeline entry by Instantly${rule.status ? `, status ${rule.status}` : ""}`, async () => {
      const { lead } = await makeLead();
      const { result, events } = await capture(() =>
        deliver(payload(type, lead.workingEmail, { email_subject: "Hello there", reply_text: "Sounds good", bounce_type: "hard", bounce_reason: "Mailbox not found" })),
      );
      expect(result.body).toMatchObject({ ok: true, outcome: "processed" });
      const rows = await instantlyRows(lead.id);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row.actorLabel).toBe("Instantly");
      expect(row.changedById).toBeNull();
      expect(row.note?.split("\n")[0]).toContain(rule.label);
      expect(row.note).toContain("Campaign: Spring outreach");
      const after = await leadById(lead.id);
      if (rule.status) {
        expect(row.kind).toBe("status_change");
        expect(after.status).toBe(rule.status);
      } else {
        expect(row.kind).toBe("instantly_event");
        expect(after.status).toBe("new");
      }
      expect(after.doNotEmail).toBe(rule.doNotEmail);
      expect(after.doNotCall).toBe(false);
      // Live: one lead.changed after the commit, named Instantly.
      const changed = events.filter((e) => e.type === "lead.changed");
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({ lead: { id: lead.id }, change: { actorName: "Instantly" } });
      // The payload is kept in the log, not on the timeline.
      const [log] = await logRows();
      expect(log.payload).toMatchObject({ event_type: type });
      expect(log.leadIds).toEqual([lead.id]);
    });
  }

  it("the timeline shows a reply's own words, not the quoted earlier email", async () => {
    const { lead } = await makeLead();
    await deliver(
      payload("reply_received", lead.workingEmail, {
        reply_text: "Yes please, send the details.\n\nOn Mon, Dec 14, 2026 Waleed wrote:\n> Would you like to hear more?",
      }),
    );
    const [row] = await instantlyRows(lead.id);
    expect(row.note?.split("\n")[0]).toBe("Replied: Yes please, send the details.");
    expect(row.note).not.toContain("Would you like");
  });

  it("an unknown event type is answered 200, logged as ignored with its name, and changes nothing", async () => {
    const { lead } = await makeLead();
    const result = await deliver(payload("account_error", lead.workingEmail));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ outcome: "ignored" });
    const [log] = await logRows();
    expect(log).toMatchObject({ outcome: "ignored", eventType: "account_error" });
    expect(log.detail).toContain('"account_error"');
    expect(await instantlyRows(lead.id)).toHaveLength(0);
  });

  it("an event with no lead email is logged as ignored", async () => {
    const result = await deliver(payload("campaign_completed", null));
    expect(result.body).toMatchObject({ outcome: "ignored" });
    const [log] = await logRows();
    expect(log.detail).toContain("no usable lead_email");
  });
});

describe("never backwards (rule 3)", () => {
  const cases: [LeadStatus, string, LeadStatus][] = [
    ["interested", "reply_received", "interested"],
    ["meeting_booked", "lead_not_interested", "meeting_booked"],
    ["meeting_booked", "lead_interested", "meeting_booked"],
    ["email_requested", "lead_not_interested", "email_requested"],
    ["new", "lead_not_interested", "not_interested"],
    ["not_interested", "reply_received", "email_requested"],
    ["no_answer", "lead_interested", "interested"],
    ["interested", "lead_meeting_booked", "meeting_booked"],
    ["requested_more_info", "reply_received", "requested_more_info"],
    ["interested", "lead_interested", "interested"],
  ];
  for (const [from, event, to] of cases) {
    it(`${from} + ${event} → ${to}`, async () => {
      const { lead } = await makeLead({ status: from });
      await deliver(payload(event, lead.workingEmail));
      expect((await leadById(lead.id)).status).toBe(to);
      const [row] = await instantlyRows(lead.id);
      if (from === to) {
        expect(row.kind).toBe("instantly_event");
        expect(row.fromStatus).toBe(from);
        expect(row.toStatus).toBe(from);
        if (event === "reply_received" && from === "requested_more_info") {
          // Same rung as Email requested: sideways, not backwards.
          expect(row.note).toContain(
            "The status stays Requested more info: it is as far along as Email requested, and Instantly only moves a lead forward.",
          );
          expect(row.note).not.toContain("backwards");
        } else if (event === "lead_interested" && from === "interested") {
          expect(row.note).toContain("The status is already Interested.");
          expect(row.note).not.toContain("backwards");
        } else {
          expect(row.note).toContain("Instantly never moves a lead backwards");
        }
      } else {
        expect(row).toMatchObject({ kind: "status_change", fromStatus: from, toStatus: to });
      }
    });
  }

  it("a lead whose status is Do not call keeps it, and its flag", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    await deliver(payload("lead_interested", lead.workingEmail));
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ status: "do_not_call", doNotCall: true });
    const [row] = await instantlyRows(lead.id);
    expect(row.note).toContain("The status stays Do not call");
  });

  it("a do-not-call flagged lead that replies may change status, but the flag and every block stay", async () => {
    const { lead } = await makeLead({ status: "no_answer", doNotCall: true, phone: "9735550199" });
    await deliver(payload("reply_received", lead.workingEmail, { reply_text: "Call me maybe" }));
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ status: "email_requested", doNotCall: true });
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    await expect(assertEmailAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    const [row] = await instantlyRows(lead.id);
    expect(row.marksDoNotCall).toBe(false);
    expect(row.note).toContain("This lead is do not call");
  });

  it("Instantly can't set do not call, the rep, other columns, or clear do not email", async () => {
    const { lead } = await makeLead();
    const attempt = (set: Record<string, unknown>) =>
      db().transaction((tx) =>
        applyLeadChangeInTx(tx, INSTANTLY_ACTOR, lead.id, () => ({
          set,
          history: { kind: "instantly_event", fromStatus: "new", toStatus: "new", source: "instantly", note: "x" },
        })),
      );
    await expect(attempt({ doNotCall: true })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ status: "do_not_call" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ assignedRepId: sehar.id })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ workingEmail: "x@example.org" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt({ doNotEmail: false })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      db().transaction((tx) =>
        applyLeadChangeInTx(
          tx,
          INSTANTLY_ACTOR,
          lead.id,
          () => ({ set: {}, history: { kind: "dne_cleared", fromStatus: "new", toStatus: "new", note: "x" } }),
          { clearDoNotEmail: true },
        ),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(await leadById(lead.id)).toMatchObject({ doNotCall: false, assignedRepId: null, status: "new" });
  });
});

describe("matching by email", () => {
  it("every lead with the address (working or published, any case or spaces) gets an entry and the status", async () => {
    const email = `${unique("shared")}@example.org`;
    const a = await makeLead({ workingEmail: `  ${email.toUpperCase()} ` });
    const b = await makeLead({ workingEmail: "other@example.org", publishedEmail: email });
    const c = await makeLead({ workingEmail: email, status: "interested" });
    const trashed = await makeLead({ workingEmail: email });
    session.user = admin;
    await trashOrganization(trashed.org.id);
    const { result, events } = await capture(() => deliver(payload("reply_received", email.toUpperCase(), { reply_text: "Yes" })));
    expect(result.body).toMatchObject({ outcome: "processed" });
    expect((await leadById(a.lead.id)).status).toBe("email_requested");
    expect((await leadById(b.lead.id)).status).toBe("email_requested");
    expect((await leadById(c.lead.id)).status).toBe("interested");
    for (const l of [a, b, c]) expect(await instantlyRows(l.lead.id)).toHaveLength(1);
    expect(await instantlyRows(trashed.lead.id)).toHaveLength(0);
    expect(events.filter((e) => e.type === "lead.changed")).toHaveLength(3);
    const [log] = await logRows();
    expect([...log.leadIds].sort()).toEqual([a.lead.id, b.lead.id, c.lead.id].sort());
  });

  it("more than 50 leads with one address: the first 50 get it, and the log and the server log say so", async () => {
    const email = `${unique("many")}@example.org`;
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) ids.push((await makeLead({ workingEmail: email })).lead.id);
    const warnings: string[] = [];
    const text = JSON.stringify(payload("email_opened", email));
    await handleInstantlyWebhook(
      { body: text, headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: text.length },
      { db: async () => db(), log: { warn: (m: string) => warnings.push(m), error: () => {} }, client: () => fake, sleep: noSleep },
    );
    const [log] = await logRows();
    expect(log.leadIds).toHaveLength(50);
    expect(log.detail).toContain("more than 50 leads have this address");
    expect(warnings.join(" ")).toContain("more than 50 leads");
    const sorted = [...ids].sort();
    expect(await instantlyRows(sorted[50])).toHaveLength(0);
    expect(await instantlyRows(sorted[0])).toHaveLength(1);

    // An unsubscribe still marks every one of them, the 51st directly.
    await deliver(payload("lead_unsubscribed", email));
    for (const id of ids) expect((await leadById(id)).doNotEmail, id).toBe(true);
    const [last] = await instantlyRows(sorted[50]);
    expect(last.note).toContain("got only the mark");
    await expect(assertEmailAllowed(db(), sorted[50])).rejects.toBeInstanceOf(DoNotEmailError);
    const [unsubLog] = await logRows();
    expect(unsubLog.leadIds).toHaveLength(51);
    expect(unsubLog.detail).toContain("1 more lead(s) past the first 50");
  });

  it("Today's changes show Instantly's status changes, not every email event", async () => {
    const { lead, name } = await makeLead();
    await deliver(payload("email_opened", lead.workingEmail));
    await deliver(payload("reply_received", lead.workingEmail, { reply_text: "Yes" }));
    session.user = admin;
    const today = await getToday();
    const mine = today.changes.filter((c) => c.leadId === lead.id);
    expect(mine.map((c) => c.kind)).toEqual(["status_change"]);
    expect(mine[0]).toMatchObject({ organizationName: name, actorName: "Instantly", toStatus: "email_requested" });
  });

  it("an address no lead has goes to Review as instantly_unmatched, admins only; the event is kept in the log", async () => {
    const email = `${unique("nobody")}@example.org`;
    const first = await deliver(payload("reply_received", email, { reply_text: "Who is this?" }));
    expect(first.body).toMatchObject({ outcome: "processed" });
    await deliver(payload("email_opened", email));
    const items = await db().select().from(reviewItems).where(eq(reviewItems.reason, "instantly_unmatched"));
    const mine = items.filter((i) => i.details?.email === email);
    expect(mine).toHaveLength(1);
    expect(mine[0].leadId).toBeNull();
    expect(mine[0].organizationId).toBeNull();
    expect(mine[0].details).toMatchObject({ source: "instantly", email, eventCount: 2 });
    const [log] = await logRows();
    expect(log).toMatchObject({ outcome: "processed", leadEmail: email, reviewItemId: mine[0].id });
    expect(log.payload).toMatchObject({ event_type: "email_opened" });

    session.user = admin;
    const forAdmin = await listReviewItems({ reason: "instantly_unmatched" });
    expect(forAdmin.groups.flatMap((g) => g.items).some((i) => i.id === mine[0].id)).toBe(true);
    session.user = sehar;
    const forRep = await listReviewItems({ reason: "instantly_unmatched" });
    expect(forRep.groups.flatMap((g) => g.items).some((i) => i.id === mine[0].id)).toBe(false);
  });
});

describe("do not email (rule 4; all-features 2)", () => {
  it("an unsubscribe marks the lead, keeps calls allowed, and removes the address from every Instantly campaign", async () => {
    const { lead } = await makeLead({ phone: "9735550123", status: "interested" });
    const email = lead.workingEmail!;
    const inCampaign = fake.addLead(email, "33333333-3333-3333-3333-333333333333");
    const inAnother = fake.addLead(email.toUpperCase(), "44444444-4444-4444-4444-444444444444");
    const onlyInList = fake.addLead(email, null, "55555555-5555-5555-5555-555555555555");
    const other = fake.addLead("someone.else@example.org", "33333333-3333-3333-3333-333333333333");

    const result = await deliver(payload("lead_unsubscribed", email));
    expect(result.status).toBe(200);
    expect(result.followUp).toBeTypeOf("function");
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ doNotEmail: true, doNotEmailReason: "unsubscribed", status: "interested", doNotCall: false });
    expect(after.doNotEmailAt).toBeInstanceOf(Date);

    // The record and the slide-over read this.
    session.user = admin;
    const detail = await getLead(lead.id);
    expect(detail).toMatchObject({ doNotEmail: true, doNotEmailReason: "unsubscribed", canClearDoNotEmail: true });

    // Email refused by the server's guard (2.8's add-to-campaign goes through it); calls still allowed.
    await expect(assertEmailAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotEmailError);
    await expect(assertOutreachAllowed(db(), lead.id)).resolves.toBeUndefined();

    await result.followUp!();
    const left = fake.leads.map((l) => l.id);
    expect(left).not.toContain(inCampaign.id);
    expect(left).not.toContain(inAnother.id);
    expect(left).toContain(onlyInList.id);
    expect(left).toContain(other.id);
    const [log] = await logRows();
    expect(log.campaignRemoval).toMatchObject({ status: "removed", deleted: 2, attempts: 1 });
  });

  it("a second unsubscribe keeps the first mark's reason and time", async () => {
    const { lead } = await makeLead();
    await deliver(payload("lead_unsubscribed", lead.workingEmail));
    const first = await leadById(lead.id);
    await deliver(payload("lead_unsubscribed", lead.workingEmail));
    const second = await leadById(lead.id);
    expect(second.doNotEmailAt).toEqual(first.doNotEmailAt);
    const [row] = await instantlyRows(lead.id);
    expect(row.note).toContain("Already marked do not email.");
  });

  it("a reply that only says stop marks do not email without changing the status", async () => {
    const { lead } = await makeLead({ status: "no_answer" });
    const result = await deliver(payload("reply_received", lead.workingEmail, { reply_text: "STOP.\nJane\n\nOn Mon someone wrote:\n> hi" }));
    expect(result.followUp).toBeTypeOf("function");
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ doNotEmail: true, doNotEmailReason: "replied “stop”", status: "no_answer" });
  });

  it("a stop reply sent from a phone, with a signature and the quoted email, still marks do not email", async () => {
    const { lead } = await makeLead({ status: "new" });
    const result = await deliver(
      payload("reply_received", lead.workingEmail, {
        reply_text: "Stop\r\n\r\nSent from my iPhone\r\n\r\nOn Dec 1, 2026, at 9:00 AM, Waleed <w@properlypr.com> wrote:\r\n> Hi",
      }),
    );
    expect(result.followUp).toBeTypeOf("function");
    expect(await leadById(lead.id)).toMatchObject({ doNotEmail: true, doNotEmailReason: "replied “stop”", status: "new" });
    const signed = await makeLead();
    await deliver(
      payload("reply_received", signed.lead.workingEmail, {
        reply_text: "Remove me\n\nJane Doe\nExecutive Director, Red Bank Free Clinic\n123 Main Street, Red Bank, NJ 07701",
      }),
    );
    expect(await leadById(signed.lead.id)).toMatchObject({ doNotEmail: true, status: "new" });
  });

  it("an unsubscribe marks leads in Trash too, so restoring one doesn't bring the address back", async () => {
    const email = `${unique("trashed")}@example.org`;
    const trashed = await makeLead({ workingEmail: email });
    session.user = admin;
    await trashOrganization(trashed.org.id);
    const result = await deliver(payload("lead_unsubscribed", email));
    expect(result.body).toMatchObject({ outcome: "processed" });
    expect(result.followUp).toBeTypeOf("function");
    expect(await leadById(trashed.lead.id)).toMatchObject({ doNotEmail: true, doNotEmailReason: "unsubscribed" });
    const [log] = await logRows();
    expect(log.detail).toContain("matched only leads in Trash");
    expect(log.reviewItemId).toBeNull();
    const unmatched = (await db().select().from(reviewItems).where(eq(reviewItems.reason, "instantly_unmatched"))).filter(
      (i) => i.details?.email === email,
    );
    expect(unmatched).toHaveLength(0);
    const [row] = await instantlyRows(trashed.lead.id);
    expect(row.note).toContain("Marked do not email while in Trash");

    await restoreOrganization(trashed.org.id);
    expect((await getLead(trashed.lead.id)).doNotEmail).toBe(true);
    await expect(assertEmailAllowed(db(), trashed.lead.id)).rejects.toBeInstanceOf(DoNotEmailError);
  });

  it("an open or a reply for an address only a lead in Trash has goes to Review, saying so", async () => {
    const email = `${unique("trashedonly")}@example.org`;
    const trashed = await makeLead({ workingEmail: email });
    session.user = admin;
    await trashOrganization(trashed.org.id);
    await deliver(payload("email_opened", email));
    const [item] = (await db().select().from(reviewItems).where(eq(reviewItems.reason, "instantly_unmatched"))).filter(
      (i) => i.details?.email === email,
    );
    expect(String(item.details?.note)).toContain("outside Trash");
    expect(await instantlyRows(trashed.lead.id)).toHaveLength(0);
  });

  it("a reply that merely contains the word stop is an ordinary reply", async () => {
    const { lead } = await makeLead();
    const result = await deliver(payload("reply_received", lead.workingEmail, { reply_text: "Please stop by our office on Tuesday." }));
    expect(result.followUp).toBeUndefined();
    expect(await leadById(lead.id)).toMatchObject({ doNotEmail: false, status: "email_requested" });
  });

  it("Email allowed = No is refused by the same guard", async () => {
    const { lead } = await makeLead({ emailAllowed: "no" });
    await expect(assertEmailAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotEmailError);
    const allowed = await makeLead();
    await expect(assertEmailAllowed(db(), allowed.lead.id)).resolves.toBeUndefined();
  });

  it("only an admin clears it, with a reason; the timeline keeps the reason", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    await deliver(payload("lead_unsubscribed", lead.workingEmail));

    session.user = sehar;
    expect((await getLead(lead.id)).canClearDoNotEmail).toBe(false);
    await expect(clearDoNotEmail(lead.id, "They asked again")).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin;
    await expect(clearDoNotEmail(lead.id, "  ")).rejects.toBeInstanceOf(InvalidInputError);

    const { result: summary, events } = await capture(() => clearDoNotEmail(lead.id, "They wrote asking for the brochure"));
    expect(summary).toMatchObject({ doNotEmail: false, doNotEmailReason: null, doNotEmailAt: null });
    expect(await leadById(lead.id)).toMatchObject({ doNotEmail: false, doNotEmailReason: null, doNotEmailAt: null });
    await expect(assertEmailAllowed(db(), lead.id)).resolves.toBeUndefined();
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "dne_cleared", note: "They wrote asking for the brochure", changedById: admin.id });
    expect(events.filter((e) => e.type === "lead.changed")).toHaveLength(1);
    await expect(clearDoNotEmail(lead.id, "again")).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("removal from Instantly's campaigns is retried once, then logged as failed, never thrown", async () => {
    const { lead } = await makeLead();
    const email = lead.workingEmail!;
    const kept = fake.addLead(email, "33333333-3333-3333-3333-333333333333");
    const result = await deliver(payload("lead_unsubscribed", email));
    fake.failNext(1);
    await result.followUp!();
    let [log] = await logRows();
    expect(log.campaignRemoval).toMatchObject({ status: "removed", deleted: 1, attempts: 2 });
    expect(fake.leads.some((l) => l.id === kept.id)).toBe(false);

    const second = await makeLead();
    fake.addLead(second.lead.workingEmail!, "33333333-3333-3333-3333-333333333333");
    const again = await deliver(payload("lead_unsubscribed", second.lead.workingEmail));
    fake.failNext(10);
    const errors: string[] = [];
    await expect(
      removeFromInstantlyCampaigns(db(), fake, second.lead.workingEmail!, (await logRows())[0].id, {
        log: { warn: () => {}, error: (m: string) => errors.push(m) },
        sleep: noSleep,
      }),
    ).resolves.toBeUndefined();
    expect(again.followUp).toBeTypeOf("function");
    [log] = await logRows();
    expect(log.campaignRemoval).toMatchObject({ status: "failed", attempts: 2 });
    expect(errors.join(" ")).toContain("after 2 attempts");
    fake.failNext(0);
  });

  it("without INSTANTLY_API_KEY the removal is recorded as failed and the delivery still succeeds", async () => {
    const { lead } = await makeLead();
    const text = JSON.stringify(payload("lead_unsubscribed", lead.workingEmail));
    const result = await handleInstantlyWebhook(
      { body: text, headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: text.length },
      { db: async () => db(), log: silent, client: () => null, sleep: noSleep },
    );
    expect(result.status).toBe(200);
    await result.followUp!();
    const [log] = await logRows();
    expect(log.campaignRemoval).toMatchObject({ status: "failed", attempts: 0 });
    expect((await leadById(lead.id)).doNotEmail).toBe(true);
  });
});

describe("bounces (rule 5)", () => {
  it("a bounce adds a Review item on the lead with the address and the reason, and changes nothing else", async () => {
    const { lead } = await makeLead({ status: "interested", repId: sehar.id });
    const before = await leadById(lead.id);
    await deliver(payload("email_bounced", lead.workingEmail, { bounce_type: "hard", bounce_reason: "550 Mailbox not found" }));
    const after = await leadById(lead.id);
    expect(after).toMatchObject({
      status: "interested",
      workingEmail: before.workingEmail,
      doNotEmail: false,
      doNotCall: false,
      assignedRepId: sehar.id,
      deletedAt: null,
    });
    const items = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, lead.id), eq(reviewItems.reason, "email_bounced")))
      .orderBy(asc(reviewItems.createdAt));
    expect(items).toHaveLength(1);
    expect(items[0].details).toMatchObject({ email: lead.workingEmail, bounceType: "hard", bounceReason: "550 Mailbox not found" });
    expect(String(items[0].details?.note)).toContain("550 Mailbox not found");
    const [row] = await instantlyRows(lead.id);
    expect(row.kind).toBe("instantly_event");
    expect(row.note?.split("\n")[0]).toBe("Bounced (hard): 550 Mailbox not found");

    // The lead's rep sees it on Review; a second bounce doesn't add another.
    session.user = sehar;
    const forRep = await listReviewItems({ reason: "email_bounced" });
    expect(forRep.groups.flatMap((g) => g.items).some((i) => i.id === items[0].id)).toBe(true);
    await deliver(payload("email_bounced", lead.workingEmail, { bounce_type: "hard" }));
    const again = await db()
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, lead.id), eq(reviewItems.reason, "email_bounced")));
    expect(again).toHaveLength(1);
  });
});

describe("Settings → Instantly (admins only)", () => {
  it("a rep can't read it, connect, or remove", async () => {
    session.user = sehar;
    await expect(getInstantlyOverview()).rejects.toBeInstanceOf(ForbiddenError);
    await expect(connectInstantlyWebhooks()).rejects.toBeInstanceOf(ForbiddenError);
    const [row] = await db().select().from(instantlyWebhooks);
    await expect(removeInstantlyWebhook(row.id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("shows the connection as Instantly reports it, the events and the latest deliveries", async () => {
    session.user = admin;
    const overview = await getInstantlyOverview();
    expect(overview.configured).toBe(true);
    expect(overview.webhookUrl).toBe("https://crm.example.com/api/instantly/webhook");
    expect(overview.connections).toHaveLength(1);
    expect(overview.connections[0]).toMatchObject({ remoteState: "active", eventType: "all_events" });
    expect(overview.events.map((e) => e.type)).toContain("lead_unsubscribed");
    expect(overview.deliveries.length).toBeGreaterThan(0);
    expect(overview.deliveries.length).toBeLessThanOrEqual(20);
    expect(JSON.stringify(overview)).not.toContain(secret);
  });

  it("refuses a second connection while one is active", async () => {
    session.user = admin;
    await expect(connectInstantlyWebhooks()).rejects.toBeInstanceOf(ConflictError);
    expect(fake.webhooks).toHaveLength(1);
  });

  it("without INSTANTLY_API_KEY, connecting says what is missing", async () => {
    session.user = admin;
    setInstantlyClientForTests(() => null);
    try {
      await expect(connectInstantlyWebhooks()).rejects.toBeInstanceOf(NotConfiguredError);
      expect((await getInstantlyOverview()).configured).toBe(false);
    } finally {
      setInstantlyClientForTests(() => fake);
    }
  });

  it("removing deletes the subscription in Instantly and refuses its secret; connecting again makes a new secret", async () => {
    session.user = admin;
    const [row] = await db().select().from(instantlyWebhooks);
    await removeInstantlyWebhook(row.id);
    expect(fake.webhooks).toHaveLength(0);
    const { lead } = await makeLead();
    const refused = await deliver(payload("email_opened", lead.workingEmail));
    expect(refused.status).toBe(401);

    await connectInstantlyWebhooks();
    const fresh = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
    expect(fresh).not.toBe(secret);
    const ok = await deliver(payload("email_opened", lead.workingEmail), { token: fresh });
    expect(ok.status).toBe(200);
    secret = fresh;
  });

  it("a subscription Instantly no longer has can be replaced", async () => {
    session.user = admin;
    fake.webhooks.length = 0;
    expect((await getInstantlyOverview()).connections[0].remoteState).toBe("missing");
    await connectInstantlyWebhooks();
    const all = await db().select().from(instantlyWebhooks);
    expect(all.filter((w) => w.removedAt === null)).toHaveLength(1);
    const overview = await getInstantlyOverview();
    expect(overview.connections).toHaveLength(1);
    expect(overview.connections[0].remoteState).toBe("active");
    secret = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
  });
});
