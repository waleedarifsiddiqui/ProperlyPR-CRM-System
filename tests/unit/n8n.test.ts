import { readFileSync } from "node:fs";
import path from "node:path";
import { and, asc, desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  importBatches,
  leadStatusHistory,
  leads,
  n8nKeys,
  n8nPushLog,
  organizations,
  reviewItems,
} from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import type { LeadStatus } from "@/lib/status-values";
import { clearDoNotCall } from "@/server/do-not-call";
import { DoNotCallError, ForbiddenError, OutreachPausedError } from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { listImportBatches } from "@/server/imports";
import { loadChangeEntry } from "@/server/lead-summary";
import { applyLeadChangeInTx, getLead, getToday, markLeadDoNotCall, type N8nActor } from "@/server/leads";
import {
  handleN8nPush,
  hashN8nKey,
  N8N_BAD_KEY_ATTEMPTS,
  N8N_MAX_BODY_BYTES,
  N8N_PUSHES_PER_MINUTE,
  readN8nMessage,
  resetN8nLimits,
} from "@/server/n8n";
import { createN8nKey, getN8nOverview, revokeN8nKey } from "@/server/n8n-keys";
import { assertOutreachAllowed } from "@/server/outreach";
import { listReviewItems } from "@/server/review";
import { trashOrganization } from "@/server/trash";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.5: the N8N endpoint (docs/done/n8n.md rules 1-8). The real
 * `handleN8nPush` against a seeded in-memory database; `requireUser()` and
 * `requireAdmin()` mocked as in records.test.ts for the admin key functions
 * and the screens' reads. `fetch` is stubbed to fail, so any attempt to reach
 * JustCall (or anything else) would fail the test.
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

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let keyA: string;
let keyAId: string;
let keyB: string;
let n = 0;

function tag(label = "Researchunit"): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}x`;
}

function phone(): string {
  n++;
  return `973555${String(1000 + n).padStart(4, "0")}`;
}

function ein(): string {
  n++;
  return String(810000000 + n);
}

async function makeOrg(
  values: {
    name?: string;
    repId?: string | null;
    status?: LeadStatus;
    doNotCall?: boolean;
    phone?: string | null;
    ein?: string | null;
    domain?: string | null;
    mission?: string | null;
    personName?: string | null;
    workingEmail?: string | null;
  } = {},
) {
  const name = values.name ?? tag();
  const [org] = await db()
    .insert(organizations)
    .values({
      name,
      assignedRepId: values.repId ?? null,
      ein: values.ein ?? null,
      domain: values.domain ?? null,
      mission: values.mission ?? null,
    })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Pat Doe" : values.personName,
      phone: values.phone ?? null,
      workingEmail: values.workingEmail === undefined ? "pat@example.org" : values.workingEmail,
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

async function itemsOf(leadId: string) {
  return db().select().from(reviewItems).where(eq(reviewItems.leadId, leadId)).orderBy(asc(reviewItems.reason));
}

async function leadById(leadId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
  return row;
}

async function logRows() {
  return db().select().from(n8nPushLog).orderBy(desc(n8nPushLog.createdAt), desc(n8nPushLog.id));
}

let clock = Date.parse("2026-12-20T15:00:00Z");
/** Each push a minute after the last, so the per-key rate limit only bites where a test means it to. */
function tick(): Date {
  clock += 61_000;
  return new Date(clock);
}

async function push(
  body: unknown,
  { key = keyA, ip = "203.0.113.5", now = tick(), raw }: { key?: string | null; ip?: string | null; now?: Date; raw?: string | null } = {},
) {
  const text = raw !== undefined ? raw : typeof body === "string" ? body : JSON.stringify(body);
  const headers = new Headers(key ? { authorization: `Bearer ${key}` } : {});
  return handleN8nPush(
    { headers, body: text, bodyBytes: text === null ? N8N_MAX_BODY_BYTES + 1 : Buffer.byteLength(text), ip },
    { db: async () => db(), now, log: silent },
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
  session.user = admin;
  const a = await createN8nKey("Prospect research");
  keyA = a.secret;
  keyAId = a.key.id;
  keyB = (await createN8nKey("News watch")).secret;
});

beforeEach(() => {
  session.user = admin;
  resetN8nLimits();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("Nothing in an N8N push may make an outside request.");
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- Keys (rule 6) -----------------------------------------------------------------

describe("keys: created and revoked by an admin, stored hashed, shown once (rule 6)", () => {
  it("creates a key whose whole value is returned once and only its hash and prefix are stored", async () => {
    const { key, secret } = await createN8nKey("Filings check");
    expect(secret).toMatch(/^n8n_[A-Za-z0-9_-]{43}$/);
    expect(key.workflowName).toBe("Filings check");
    expect(key.keyPrefix).toBe(secret.slice(0, 12));
    expect(key.createdByName).toBe("Waleed");
    const [row] = await db().select().from(n8nKeys).where(eq(n8nKeys.id, key.id));
    expect(row.keyHash).toBe(hashN8nKey(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    const overview = await getN8nOverview();
    expect(JSON.stringify(overview)).not.toContain(secret);
    expect(overview.keys.some((k) => k.id === key.id && k.keyPrefix === secret.slice(0, 12))).toBe(true);
  });

  it("refuses an empty or too long name and a second active key with the same workflow name", async () => {
    await expect(createN8nKey("  ")).rejects.toThrow(/Name the workflow/);
    await expect(createN8nKey("x".repeat(81))).rejects.toThrow(/up to 80/);
    await expect(createN8nKey("prospect RESEARCH")).rejects.toThrow(/already has a key/);
  });

  it("lets only admins list, create and revoke keys", async () => {
    session.user = sehar;
    await expect(getN8nOverview()).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createN8nKey("Rep's own")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(revokeN8nKey(keyAId)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = null;
    await expect(getN8nOverview()).rejects.toThrow(/NEXT_REDIRECT/);
    expect((await db().select().from(n8nKeys).where(eq(n8nKeys.workflowName, "Rep's own"))).length).toBe(0);
  });

  it("revokes a key: the push is refused with 401 and logged with that key, and revoking again changes nothing", async () => {
    const { key, secret } = await createN8nKey("Short lived");
    const { org } = await makeOrg();
    expect((await push({ kind: "note", organization: { id: org.id }, text: "Before" }, { key: secret })).status).toBe(200);
    const revoked = await revokeN8nKey(key.id);
    expect(revoked.revokedAt).not.toBeNull();
    expect(revoked.revokedByName).toBe("Waleed");
    const again = await revokeN8nKey(key.id);
    expect(again.revokedAt).toBe(revoked.revokedAt);
    const [beforeAttempt] = await db().select().from(n8nKeys).where(eq(n8nKeys.id, key.id));
    expect(beforeAttempt.lastUsedAt).not.toBeNull();
    const res = await push({ kind: "note", organization: { id: org.id }, text: "After" }, { key: secret });
    expect(res.status).toBe(401);
    const [afterAttempt] = await db().select().from(n8nKeys).where(eq(n8nKeys.id, key.id));
    expect(afterAttempt.lastUsedAt).toEqual(beforeAttempt.lastUsedAt);
    expect(res.body).toMatchObject({ ok: false, error: "unauthorized" });
    const [log] = await logRows();
    expect(log).toMatchObject({ keyId: key.id, workflowName: "Short lived", outcome: "refused", httpStatus: 401, detail: "Revoked key." });
    // The workflow name can be used again once the old key is revoked.
    await expect(createN8nKey("Short lived")).resolves.toBeTruthy();
  });
});

describe("authentication: a push without a valid key is refused and logged (rule 6)", () => {
  it("refuses a missing, malformed and unknown key with 401 and logs each without a key id", async () => {
    const { org, lead } = await makeOrg();
    const body = { kind: "note", organization: { id: org.id }, text: "Hello" };
    for (const key of [null, "", "n8n_notarealkey"]) {
      const res = await push(body, { key });
      expect(res.status).toBe(401);
      const [log] = await logRows();
      expect(log).toMatchObject({ keyId: null, workflowName: null, outcome: "refused", httpStatus: 401 });
    }
    const basic = await handleN8nPush(
      { headers: new Headers({ authorization: `Basic ${keyA}` }), body: JSON.stringify(body), bodyBytes: 10, ip: "203.0.113.9" },
      { db: async () => db(), now: tick(), log: silent },
    );
    expect(basic.status).toBe(401);
    expect(await historyOf(lead.id)).toHaveLength(0);
  });

  it("throttles an address after too many bad keys, logging only the first throttled request, but never refuses a valid key from it", async () => {
    const { org } = await makeOrg();
    const body = { kind: "note", organization: { id: org.id }, text: "Guess" };
    const ip = "198.51.100.77";
    const now = tick();
    for (let i = 0; i < N8N_BAD_KEY_ATTEMPTS; i++) expect((await push(body, { key: `n8n_wrong${i}`, ip, now })).status).toBe(401);
    const before = (await logRows()).length;
    const throttled = await push(body, { key: "n8n_more", ip, now });
    expect(throttled.status).toBe(429);
    expect(throttled.headers?.["Retry-After"]).toMatch(/^\d+$/);
    expect((await push(body, { key: null, ip, now })).status).toBe(429);
    expect((await logRows()).length).toBe(before + 1);
    // Every workflow on one N8N server shares its address: a valid key still gets through.
    expect((await push(body, { key: keyA, ip, now })).status).toBe(200);
    // Another address is unaffected.
    expect((await push(body, { key: "n8n_other", ip: "198.51.100.78", now })).status).toBe(401);
  });

  it("doesn't count a revoked key towards the address's throttle (it is a stale workflow, not a guess)", async () => {
    const { key, secret } = await createN8nKey("Stale workflow");
    await revokeN8nKey(key.id);
    const { org } = await makeOrg();
    const body = { kind: "note", organization: { id: org.id }, text: "Still running" };
    const ip = "198.51.100.79";
    const now = tick();
    for (let i = 0; i < N8N_BAD_KEY_ATTEMPTS + 5; i++) expect((await push(body, { key: secret, ip, now })).status).toBe(401);
    expect((await push(body, { key: "n8n_typo", ip, now })).status).toBe(401);
    expect((await push(body, { key: keyB, ip, now })).status).toBe(200);
  });
});

describe("size cap and rate limit (rule 6)", () => {
  it("refuses a body over the cap with 413, logged under the key", async () => {
    const res = await push(null, { raw: null });
    expect(res.status).toBe(413);
    const [log] = await logRows();
    expect(log).toMatchObject({ keyId: keyAId, workflowName: "Prospect research", httpStatus: 413, outcome: "refused" });
  });

  it("allows 60 pushes a minute per key, then 429 with Retry-After; another key is unaffected", async () => {
    const { org } = await makeOrg();
    const now = tick();
    const body = { kind: "note", organization: { id: org.id }, text: "Burst" };
    for (let i = 0; i < N8N_PUSHES_PER_MINUTE; i++) expect((await push(body, { now })).status).toBe(200);
    const limited = await push(body, { now });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ ok: false, error: "rate_limited" });
    expect(Number(limited.headers?.["Retry-After"])).toBeGreaterThan(0);
    expect((await logRows()).filter((l) => l.httpStatus === 429 && l.keyId === keyAId)).toHaveLength(1);
    expect((await push(body, { now, key: keyB })).status).toBe(200);
    expect((await push(body, { now: new Date(now.getTime() + 60_001) })).status).toBe(200);
  });

  it("refuses a body that isn't JSON with 400", async () => {
    const res = await push("{not json", {});
    expect(res.status).toBe(400);
    expect((await logRows())[0]).toMatchObject({ httpStatus: 400, outcome: "refused", keyId: keyAId });
  });
});

// --- Rule 1 ---------------------------------------------------------------------

describe("rule 1: N8N never changes status, reps or do-not-call, deletes, or contacts anyone", () => {
  const cases: [string, Record<string, unknown>, string[]][] = [
    ["a status", { kind: "note", text: "x", status: "interested" }, ["status"]],
    ["a rep", { kind: "note", text: "x", assignedRepId: "00000000-0000-0000-0000-000000000001" }, ["assignedRepId"]],
    ["a rep by name", { kind: "fill", fields: { phone: "9735550000", assignedRep: "Sehar" } }, ["fields.assignedRep"]],
    ["do not call", { kind: "fill", fields: { doNotCall: false } }, ["fields.doNotCall"]],
    ["clearing do not call", { kind: "note", text: "x", clearDoNotCall: true }, ["clearDoNotCall"]],
    ["a delete", { kind: "note", text: "x", delete: true }, ["delete"]],
    ["Trash", { kind: "fill", fields: { trash: "yes" } }, ["fields.trash"]],
    ["an email", { kind: "note", text: "x", sendEmail: { to: "a@b.org" } }, ["sendEmail"]],
    ["an SMS", { kind: "note", text: "x", sms: "hi" }, ["sms"]],
    ["a call", { kind: "note", text: "x", call: true }, ["call"]],
    ["a JustCall export", { kind: "note", text: "x", exportToJustCall: true }, ["exportToJustCall"]],
    ["email permission", { kind: "fill", fields: { emailAllowed: "yes" } }, ["fields.emailAllowed"]],
    ["the CSV's status column", { kind: "organization", fields: { name: "X", Status: "Do not call" } }, ["fields.Status"]],
    ["a status kind", { kind: "status", status: "interested" }, ["kind", "status"]],
    ["a delete kind", { kind: "delete" }, ["kind"]],
    ["an email kind", { kind: "email", text: "Hi" }, ["kind"]],
    ["a do-not-call kind written another way", { kind: "Mark-Do-Not-Call" }, ["kind"]],
    ["an outreach kind written another way", { kind: "queue_phone_call", text: "x" }, ["kind"]],
    ["the CSV's work tab", { kind: "fill", fields: { workTab: "Do not call" } }, ["fields.workTab"]],
    ["a status under another name", { kind: "fill", fields: { leadStatusNow: "won" } }, ["fields.leadStatusNow"]],
  ];

  it.each(cases)("refuses %s with 422 naming the fields, writes nothing and logs it", async (_label, message, fields) => {
    const { org, lead } = await makeOrg();
    const body = { organization: { id: org.id }, ...message };
    const before = await leadById(lead.id);
    const res = await push(body);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ ok: false, error: "not_allowed" });
    expect(res.body.fields).toEqual(fields);
    expect(String(res.body.detail)).toMatch(/N8N can't/);
    expect(await historyOf(lead.id)).toHaveLength(0);
    expect(await leadById(lead.id)).toEqual(before);
    expect((await logRows())[0]).toMatchObject({ outcome: "refused", httpStatus: 422, keyId: keyAId, workflowName: "Prospect research" });
  });

  it("refuses unknown fields with 400 instead of ignoring them", async () => {
    const { org } = await makeOrg();
    for (const [message, fields] of [
      [{ kind: "note", organization: { id: org.id }, text: "x", extra: 1 }, ["extra"]],
      [{ kind: "fill", organization: { id: org.id }, fields: { nickname: "Cold" } }, ["fields.nickname"]],
      [{ kind: "fill", organization: { id: org.id }, fields: { name: "Renamed" } }, ["fields.name"]],
      [{ kind: "organization", fields: { name: "Y", nextStep: "Call" } }, ["fields.nextStep"]],
      [{ kind: "signal", organization: { id: org.id }, signal: "News", text: "x", title: "t" }, ["title"]],
    ] as const) {
      const res = await push(message);
      expect(res.status).toBe(400);
      expect(res.body.fields).toEqual(fields);
    }
    expect(() => readN8nMessage({ kind: "remind", organization: { id: org.id } })).toThrow(/"kind" must be/);
  });

  it("refuses an N8N change that sets anything but notes and empty contact fields, whatever the caller asks (defence in depth)", async () => {
    const { lead } = await makeOrg({ status: "do_not_call", doNotCall: true });
    const { lead: other } = await makeOrg();
    const actor: N8nActor = { system: "n8n", keyId: keyAId, label: "N8N (Prospect research)" };
    const attempt = (change: Parameters<typeof applyLeadChangeInTx>[3], options = {}) =>
      db().transaction((tx) => applyLeadChangeInTx(tx, actor, other.id, change, options));
    const note = (s: LeadStatus) => ({ kind: "note" as const, fromStatus: s, toStatus: s, source: "n8n" as const, note: "x" });
    await expect(attempt((l) => ({ set: { status: "interested" }, history: note(l.status) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt((l) => ({ set: { doNotCall: true }, history: note(l.status) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt((l) => ({ set: { justcallContactId: "1" }, history: note(l.status) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt((l) => ({ set: { deletedAt: new Date() }, history: note(l.status) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt((l) => ({ set: {}, organizationRep: sehar.id, history: note(l.status) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt((l) => ({ set: { assignedRepId: sehar.id }, history: note(l.status) }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      attempt((l) => ({ set: {}, history: { ...note(l.status), kind: "status_change" } })),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      db().transaction((tx) =>
        applyLeadChangeInTx(tx, actor, lead.id, (l) => ({ set: {}, history: note(l.status) }), { clearDoNotCall: true }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await leadById(lead.id)).doNotCall).toBe(true);
    expect(await historyOf(other.id)).toHaveLength(0);
  });

  it("never contacts anyone: the N8N code imports nothing that calls, texts, emails or exports", () => {
    for (const file of ["src/server/n8n.ts", "src/server/n8n-keys.ts", "src/app/api/n8n/push/route.ts"]) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      expect(source).not.toMatch(/justcall-export|click-to-call|justcall-api|fetch\(|tel:|sms:|mailto:/);
    }
  });
});

// --- Matching ----------------------------------------------------------------------

describe("matching: exactly one organization by id, EIN, or name and domain", () => {
  it("finds the organization by id, by EIN (any formatting) and by name and domain (the import's normalisation)", async () => {
    const e = ein();
    const name = tag("Harbor Arts Fund");
    const { org, lead } = await makeOrg({ name, ein: e, domain: "harborarts.org" });
    const byId = await push({ kind: "note", organization: { id: org.id }, text: "By id" });
    const byEin = await push({ kind: "note", organization: { ein: `${e.slice(0, 2)}-${e.slice(2)}` }, text: "By EIN" });
    const byName = await push({
      kind: "note",
      organization: { name: `  ${name.toUpperCase()} `, domain: "https://www.HarborArts.org/about" },
      text: "By name and domain",
    });
    for (const res of [byId, byEin, byName]) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, kind: "note", organizationId: org.id, review: [] });
    }
    expect((await historyOf(lead.id)).map((h) => h.note)).toEqual(["By name and domain", "By EIN", "By id"]);
  });

  it("answers 404 when nothing matches (a name alone is never enough; Trash isn't matched) and 409 with a count for several", async () => {
    const name = tag("First Baptist");
    await makeOrg({ name, domain: "fbc-one.org" });
    const missing = await push({ kind: "note", organization: { name, domain: "fbc-two.org" }, text: "x" });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ ok: false, error: "not_found" });
    expect((await push({ kind: "note", organization: { name }, text: "x" })).status).toBe(400);
    expect((await push({ kind: "note", organization: { id: "not-a-uuid" }, text: "x" })).status).toBe(404);

    const shared = ein();
    await makeOrg({ ein: shared });
    await makeOrg({ ein: shared });
    const several = await push({ kind: "note", organization: { ein: shared }, text: "x" });
    expect(several.status).toBe(409);
    expect(several.body).toMatchObject({ ok: false, error: "ambiguous", matchCount: 2 });
    expect(JSON.stringify(several.body)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);

    const { org: trashed } = await makeOrg();
    await trashOrganization(trashed.id);
    expect((await push({ kind: "note", organization: { id: trashed.id }, text: "x" })).status).toBe(404);
    expect((await logRows())[0]).toMatchObject({ outcome: "refused", httpStatus: 404 });
  });

  it("refuses more than one way of naming the organization", async () => {
    const { org } = await makeOrg({ ein: ein() });
    const res = await push({ kind: "note", organization: { id: org.id, ein: org.ein }, text: "x" });
    expect(res.status).toBe(400);
  });
});

// --- Notes and signals (rules 2, 5, 7) ---------------------------------------------------

describe("note and signal: a timeline note by \"N8N (workflow name)\" and nothing else", () => {
  it("adds a note with its title, by N8N (workflow), publishes it live and logs it with the workflow name", async () => {
    const { org, lead } = await makeOrg({ status: "interested", repId: sehar.id });
    const before = await leadById(lead.id);
    const { result: res, events } = await capture(() =>
      push({ kind: "note", organization: { id: org.id }, title: "Annual report", text: "Revenue grew 12%.\nNew board chair.", idempotencyKey: "n-1" }),
    );
    expect(res.status).toBe(200);
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({
      kind: "note",
      source: "n8n",
      changedById: null,
      actorLabel: "N8N (Prospect research)",
      note: "Annual report\n\nRevenue grew 12%.\nNew board chair.",
      fromStatus: "interested",
      toStatus: "interested",
      marksDoNotCall: false,
    });
    expect(res.body.result).toMatchObject({ leadId: lead.id, timelineEntryId: row.id });
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ status: "interested", assignedRepId: sehar.id, doNotCall: false, version: before.version + 1 });

    // The timeline, Today's changes and another instance's rebuilt event all name it.
    const detail = await getLead(lead.id);
    expect(detail.timeline[0]).toMatchObject({ actorName: "N8N (Prospect research)", source: "n8n", kind: "note" });
    const today = await getToday({ now: new Date() });
    expect(today.changes.find((c) => c.id === row.id)).toMatchObject({ actorName: "N8N (Prospect research)", source: "n8n" });
    const rebuilt = await loadChangeEntry(db(), row.id, lead.id, org.name);
    expect(rebuilt).toMatchObject({ actorName: "N8N (Prospect research)", source: "n8n" });
    const changed = events.find((e) => e.type === "lead.changed");
    expect(changed).toMatchObject({ lead: { id: lead.id }, change: { id: row.id, actorName: "N8N (Prospect research)", source: "n8n" } });

    const [log] = await logRows();
    expect(log).toMatchObject({ keyId: keyAId, workflowName: "Prospect research", kind: "note", outcome: "processed", httpStatus: 200, organizationId: org.id, idempotencyKey: "n-1" });
    const [key] = await db().select().from(n8nKeys).where(eq(n8nKeys.id, keyAId));
    expect(key.lastUsedAt).not.toBeNull();
  });

  it("adds a signal as a note prefixed with its type and its source link", async () => {
    const { org, lead } = await makeOrg();
    const res = await push({ kind: "signal", organization: { id: org.id }, signal: "Funding round", text: "Raised $2M seed.", url: "https://news.example.org/a" }, { key: keyB });
    expect(res.status).toBe(200);
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", source: "n8n", actorLabel: "N8N (News watch)", note: "Signal: Funding round. Raised $2M seed.\nSource: https://news.example.org/a" });
    expect((await push({ kind: "signal", organization: { id: org.id }, signal: "News", text: "x", url: "javascript:alert(1)" })).status).toBe(400);
    expect((await push({ kind: "signal", organization: { id: org.id }, text: "x" })).status).toBe(400);
    expect((await push({ kind: "note", organization: { id: org.id }, text: "x".repeat(4001) })).status).toBe(400);
  });

  it("adds a note or a signal to a do-not-call lead, leaving the flag, the status and every outreach block as they were (rule 5)", async () => {
    const { org, lead } = await makeOrg({ status: "do_not_call", doNotCall: true, phone: phone() });
    expect((await push({ kind: "note", organization: { id: org.id }, text: "Still researching." })).status).toBe(200);
    expect((await push({ kind: "signal", organization: { id: org.id }, signal: "New hire", text: "New ED." })).status).toBe(200);
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ doNotCall: true, status: "do_not_call" });
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    expect((await historyOf(lead.id)).every((h) => h.marksDoNotCall === false)).toBe(true);
  });

  it("adds a note to a paused lead without lifting the pause (rule 5)", async () => {
    const shared = phone();
    const { lead: paused, org } = await makeOrg({ phone: shared });
    const { lead: marked } = await makeOrg({ phone: shared });
    await markLeadDoNotCall(marked.id, "Asked us to stop");
    await expect(assertOutreachAllowed(db(), paused.id)).rejects.toBeInstanceOf(OutreachPausedError);
    expect((await push({ kind: "note", organization: { id: org.id }, text: "Research." })).status).toBe(200);
    await expect(assertOutreachAllowed(db(), paused.id)).rejects.toBeInstanceOf(OutreachPausedError);
    expect((await itemsOf(paused.id)).filter((i) => i.reason === "dnc_phone" && !i.resolvedAt)).toHaveLength(1);
  });
});

// --- Organizations (rules 3, 7) -----------------------------------------------------------

describe("organization: a new organization through the CSV import's path (rule 3)", () => {
  it("creates it New and unassigned, by N8N (workflow), in a batch that says it was an N8N push, with Review items for what is missing", async () => {
    const name = tag("Shore Literacy Project");
    const { result: res, events } = await capture(() =>
      push({
        kind: "organization",
        fields: { name, ein: "81-2345678", domain: "https://www.shoreliteracy.org/", mission: "Adult literacy.", reportedRevenueUsd: 125000, personName: "Ana Ruiz" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, kind: "organization", review: ["missing_phone"] });
    expect(res.body.result).toMatchObject({ action: "created", skipped: [], unreadable: [] });
    expect((res.body.result as { filled: string[] }).filled).toEqual(
      expect.arrayContaining(["name", "ein", "domain", "mission", "reportedRevenueUsd", "personName"]),
    );
    const organizationId = String(res.body.organizationId);
    const [org] = await db().select().from(organizations).where(eq(organizations.id, organizationId));
    expect(org).toMatchObject({ name, ein: "812345678", domain: "https://www.shoreliteracy.org/", assignedRepId: null, reportedRevenueUsd: 125000 });
    const [lead] = await db().select().from(leads).where(eq(leads.organizationId, organizationId));
    expect(lead).toMatchObject({ status: "new", assignedRepId: null, doNotCall: false, personName: "Ana Ruiz", importedStatus: null });
    const [first] = await historyOf(lead.id);
    expect(first).toMatchObject({ kind: "status_change", fromStatus: null, toStatus: "new", source: "n8n", changedById: null, actorLabel: "N8N (Prospect research)" });
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, org.importBatchId!));
    expect(batch).toMatchObject({ fileName: "N8N: Prospect research", uploadedById: null, n8nKeyId: keyAId, rowCount: 1 });
    expect((await listImportBatches()).some((b) => b.id === batch.id)).toBe(false);
    const [item] = await itemsOf(lead.id);
    expect(item).toMatchObject({ reason: "missing_phone" });
    expect(item.details).toMatchObject({ addedBy: "n8n", addedByName: "N8N (Prospect research)", n8nKeyId: keyAId, batchId: batch.id });
    expect(events.some((e) => e.type === "leads.imported" && e.batchId === batch.id)).toBe(true);
    const detail = await getLead(lead.id);
    expect(detail.timeline[0].actorName).toBe("N8N (Prospect research)");
  });

  it("fills in the organization with the same EIN instead of adding a second one, empty fields only (the exact-key rule)", async () => {
    const e = ein();
    const { org, lead } = await makeOrg({ ein: e, mission: "Typed by a rep.", personName: null, status: "interested", repId: sehar.id });
    const res = await push({ kind: "organization", fields: { name: "Another Name Entirely", ein: e, mission: "From the web.", personName: "Lee Park", website: "https://example.org" } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ organizationId: org.id, result: { action: "updated" } });
    expect(res.body.result).toMatchObject({ filled: expect.arrayContaining(["website", "personName"]), skipped: expect.arrayContaining(["name", "mission"]) });
    const [after] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(after).toMatchObject({ name: org.name, mission: "Typed by a rep.", website: "https://example.org", assignedRepId: sehar.id });
    expect(await leadById(lead.id)).toMatchObject({ personName: "Lee Park", status: "interested", assignedRepId: sehar.id });
    expect((await db().select().from(organizations).where(eq(organizations.ein, e))).length).toBe(1);
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", source: "n8n", actorLabel: "N8N (Prospect research)" });
    expect(row.note).toMatch(/^Updated by an N8N push \(workflow "Prospect research"\)\. Filled in: website, contact name\.$/);
  });

  it("fills in the organization with the same name and domain, and adds a new one when only the name matches", async () => {
    const name = tag("Ocean Grove Choir");
    const { org } = await makeOrg({ name, domain: "oceangrovechoir.org" });
    const same = await push({ kind: "organization", fields: { name: name.toLowerCase(), domain: "www.oceangrovechoir.org" } });
    expect(same.body).toMatchObject({ organizationId: org.id, result: { action: "updated" } });
    const other = await push({ kind: "organization", fields: { name, domain: "another-choir.org" } });
    expect(other.body).toMatchObject({ result: { action: "created" } });
    expect(other.body.organizationId).not.toBe(org.id);
  });

  it("puts a phone shared with a do-not-call lead on Review and pauses outreach; a phone shared with another lead is a duplicate", async () => {
    const dncPhone = phone();
    await makeOrg({ phone: dncPhone, status: "do_not_call", doNotCall: true });
    const res = await push({ kind: "organization", fields: { name: tag("Paused Org"), phone: `(${dncPhone.slice(0, 3)}) ${dncPhone.slice(3, 6)}-${dncPhone.slice(6)}` } });
    expect(res.body).toMatchObject({ review: ["dnc_phone"] });
    const [lead] = await db().select().from(leads).where(eq(leads.organizationId, String(res.body.organizationId)));
    expect(lead.phone).toBe(dncPhone);
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(OutreachPausedError);

    const plain = phone();
    await makeOrg({ phone: plain });
    const dup = await push({ kind: "organization", fields: { name: tag("Dup Org"), phone: plain } });
    expect(dup.body).toMatchObject({ review: ["duplicate_phone"] });

    const bad = await push({ kind: "organization", fields: { name: tag("Bad Phone Org"), phone: "12345", reportedRevenueUsd: "about 2M" } });
    expect(bad.body).toMatchObject({ review: ["missing_phone"], result: { unreadable: ["phone", "reportedRevenueUsd"] } });
    const [badItem] = await db().select().from(reviewItems).where(eq(reviewItems.organizationId, String(bad.body.organizationId)));
    expect(badItem.details).toMatchObject({ problem: "not_us_number", phone: "12345" });

    // Review shows where it came from, for an admin.
    const listed = await listReviewItems();
    expect(JSON.stringify(listed)).toContain("N8N (Prospect research)");
  });

  it("needs a name", async () => {
    const res = await push({ kind: "organization", fields: { ein: ein() } });
    expect(res.status).toBe(400);
    expect(res.body.fields).toEqual(["fields.name"]);
  });
});

// --- Fill (rules 4, 5) --------------------------------------------------------------

describe("fill: empty fields only, with the import's phone checks (rule 4)", () => {
  it("fills what is empty, reports what it left alone, and never touches status, rep, do-not-call, Trash or JustCall columns", async () => {
    const { org, lead } = await makeOrg({ status: "meeting_booked", repId: sehar.id, mission: "Typed by Sehar.", personName: null, workingEmail: "kept@example.org" });
    await db().update(leads).set({ justcallContactId: "777", justcallExportedAt: new Date() }).where(eq(leads.id, lead.id));
    const before = await leadById(lead.id);
    const res = await push({
      kind: "fill",
      organization: { id: org.id },
      fields: { mission: "From the web.", personName: "Jo Kim", workingEmail: "new@example.org", focusArea: "B82", taxPeriod: "2025-06" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, kind: "fill", organizationId: org.id });
    expect(res.body.result).toEqual({
      filled: ["personName", "focusArea", "taxPeriod"],
      skipped: ["mission", "workingEmail"],
      unreadable: [],
    });
    const after = await leadById(lead.id);
    expect(after).toMatchObject({
      personName: "Jo Kim",
      workingEmail: "kept@example.org",
      status: "meeting_booked",
      assignedRepId: sehar.id,
      doNotCall: false,
      deletedAt: null,
      justcallContactId: "777",
      version: before.version + 1,
    });
    expect(after.justcallExportedAt).toEqual(before.justcallExportedAt);
    const [o] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(o).toMatchObject({ mission: "Typed by Sehar.", focusArea: "B82", taxPeriod: "2025-06", assignedRepId: sehar.id, deletedAt: null });
    const [row] = await historyOf(lead.id);
    expect(row).toMatchObject({ kind: "note", source: "n8n", changedById: null, actorLabel: "N8N (Prospect research)" });
    expect(row.note).toContain("Filled in: focus area, tax period, contact name.");
  });

  it("changes nothing when every field already has a value", async () => {
    const { org, lead } = await makeOrg({ mission: "Set." });
    const res = await push({ kind: "fill", organization: { id: org.id }, fields: { mission: "Other.", personName: "Other" } });
    expect(res.body.result).toEqual({ filled: [], skipped: ["mission", "personName"], unreadable: [] });
    expect(await historyOf(lead.id)).toHaveLength(0);
  });

  it("puts a filled phone that is a do-not-call lead's number on Review and pauses outreach", async () => {
    const dncPhone = phone();
    await makeOrg({ phone: dncPhone, status: "do_not_call", doNotCall: true });
    const { org, lead } = await makeOrg();
    const res = await push({ kind: "fill", organization: { id: org.id }, fields: { phone: dncPhone } });
    expect(res.body).toMatchObject({ result: { filled: ["phone"] }, review: ["dnc_phone"] });
    expect((await leadById(lead.id)).phone).toBe(dncPhone);
    const [item] = (await itemsOf(lead.id)).filter((i) => i.reason === "dnc_phone");
    expect(item.details).toMatchObject({ addedBy: "n8n", addedByName: "N8N (Prospect research)", doNotCallCount: 1 });
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(OutreachPausedError);
  });

  it("puts a filled phone shared with another lead on Review as a shared phone", async () => {
    const shared = phone();
    await makeOrg({ phone: shared });
    const { org, lead } = await makeOrg();
    const res = await push({ kind: "fill", organization: { id: org.id }, fields: { phone: shared } });
    expect(res.body).toMatchObject({ review: ["duplicate_phone"] });
    expect((await itemsOf(lead.id)).map((i) => i.reason)).toEqual(["duplicate_phone"]);
    await expect(assertOutreachAllowed(db(), lead.id)).resolves.toBeUndefined();
  });

  it("fills a do-not-call lead's empty fields but leaves the flag, its status and every block as they were (rule 5)", async () => {
    const { org, lead } = await makeOrg({ status: "do_not_call", doNotCall: true, personName: null });
    const res = await push({ kind: "fill", organization: { id: org.id }, fields: { personName: "Sam Lee", phone: phone() } });
    expect(res.status).toBe(200);
    const after = await leadById(lead.id);
    expect(after).toMatchObject({ personName: "Sam Lee", doNotCall: true, status: "do_not_call" });
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    // Only an admin's "Clear do not call" can clear it, never N8N.
    await clearDoNotCall(lead.id, "Asked to hear from us again");
    expect((await leadById(lead.id)).doNotCall).toBe(false);
  });

  it("fills a paused lead's empty fields without lifting the pause (rule 5)", async () => {
    const shared = phone();
    const { lead: paused, org } = await makeOrg({ phone: shared, personName: null });
    const { lead: marked } = await makeOrg({ phone: shared });
    await markLeadDoNotCall(marked.id, null);
    expect((await push({ kind: "fill", organization: { id: org.id }, fields: { personName: "Kim", phone: phone() } })).status).toBe(200);
    const after = await leadById(paused.id);
    expect(after.phone).toBe(shared);
    await expect(assertOutreachAllowed(db(), paused.id)).rejects.toBeInstanceOf(OutreachPausedError);
  });

  it("unit 2.4d: filling a do-not-call lead's empty phone pauses the other leads with that number, as N8N's change (rules 4 and 7)", async () => {
    const number = phone();
    const { org, lead } = await makeOrg({ status: "do_not_call", doNotCall: true, phone: null });
    const { lead: sharer, org: sharerOrg } = await makeOrg({ repId: sehar.id, phone: number });
    const { lead: alreadyPaused, org: alreadyPausedOrg } = await makeOrg({ phone: number });
    const [priorItem] = await db()
      .insert(reviewItems)
      .values({ leadId: alreadyPaused.id, organizationId: alreadyPausedOrg.id, reason: "dnc_phone", details: { phone: number } })
      .returning();
    const { lead: trashed, org: trashedOrg } = await makeOrg({ phone: number });
    await trashOrganization(trashedOrg.id);

    const { result: res, events } = await capture(() => push({ kind: "fill", organization: { id: org.id }, fields: { phone: number } }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, result: { filled: ["phone"] } });
    // The do-not-call lead got the phone and stays do not call.
    expect(await leadById(lead.id)).toMatchObject({ phone: number, doNotCall: true, status: "do_not_call" });
    await expect(assertOutreachAllowed(db(), lead.id)).rejects.toBeInstanceOf(DoNotCallError);

    const open = (id: string) => itemsOf(id).then((items) => items.filter((i) => i.reason === "dnc_phone" && !i.resolvedAt));
    const [item] = await open(sharer.id);
    expect(item).toMatchObject({ organizationId: sharerOrg.id });
    expect(item.details).toMatchObject({
      source: "dnc_propagation",
      cause: "phone_change",
      phone: number,
      markedLeadId: lead.id,
      markedOrganizationId: org.id,
      markedById: null,
      markedByName: "N8N (Prospect research)",
      markedVia: "n8n",
    });
    // The paused lead's timeline note is N8N's (rule 7).
    const [entry] = await historyOf(sharer.id);
    expect(entry).toMatchObject({ kind: "note", source: "n8n", changedById: null, actorLabel: "N8N (Prospect research)" });
    expect(entry.note).toContain("this phone was just added to another lead that is marked do not call");
    const detail = await getLead(sharer.id);
    expect(detail.timeline[0]).toMatchObject({ actorName: "N8N (Prospect research)", source: "n8n", kind: "note" });
    await expect(assertOutreachAllowed(db(), sharer.id)).rejects.toBeInstanceOf(OutreachPausedError);
    expect((await leadById(sharer.id)).version).toBe(sharer.version + 1);
    // Already paused: still its one item; in Trash: nothing.
    expect(await open(alreadyPaused.id)).toEqual([expect.objectContaining({ id: priorItem.id })]);
    expect(await itemsOf(trashed.id)).toHaveLength(0);
    // Open screens refresh on the import's event.
    expect(events.filter((e) => e.type === "leads.imported")).toHaveLength(1);
  });

  it("unit 2.4d: an organization message that matches a do-not-call lead's organization and fills its phone pauses the others too", async () => {
    const number = phone();
    const orgEin = ein();
    const { org, lead } = await makeOrg({ status: "do_not_call", doNotCall: true, phone: null, ein: orgEin });
    const { lead: sharer } = await makeOrg({ phone: number });
    const res = await push({ kind: "organization", fields: { name: tag("Renamed by research"), ein: orgEin, phone: number } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, organizationId: org.id, result: { action: "updated", filled: expect.arrayContaining(["phone"]) } });
    expect(await leadById(lead.id)).toMatchObject({ phone: number, doNotCall: true });
    const [item] = (await itemsOf(sharer.id)).filter((i) => i.reason === "dnc_phone" && !i.resolvedAt);
    expect(item.details).toMatchObject({
      cause: "phone_change",
      markedLeadId: lead.id,
      markedVia: "n8n",
      markedById: null,
      markedByName: "N8N (Prospect research)",
    });
    await expect(assertOutreachAllowed(db(), sharer.id)).rejects.toBeInstanceOf(OutreachPausedError);
  });

  it("reports an unreadable phone and adds the import's missing-phone item when the lead has none", async () => {
    const { org, lead } = await makeOrg();
    const res = await push({ kind: "fill", organization: { id: org.id }, fields: { phone: "+44 20 7946 0000" } });
    expect(res.body).toMatchObject({ result: { filled: [], unreadable: ["phone"] }, review: ["missing_phone"] });
    expect((await leadById(lead.id)).phone).toBeNull();
  });

  it("answers 404 for an organization that isn't there or is in Trash", async () => {
    const { org } = await makeOrg();
    await trashOrganization(org.id);
    expect((await push({ kind: "fill", organization: { id: org.id }, fields: { mission: "x" } })).status).toBe(404);
  });

  it("refuses with 404 to fill, or match an organization message to, an organization whose lead is in Trash, and adds no lead", async () => {
    const e = ein();
    const { org, lead } = await makeOrg({ ein: e, mission: null });
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, lead.id));
    const fill = await push({ kind: "fill", organization: { id: org.id }, fields: { mission: "From the web." } });
    expect(fill.status).toBe(404);
    expect(fill.body).toMatchObject({ ok: false, error: "not_found", detail: expect.stringMatching(/lead is in Trash/) });
    const organization = await push({ kind: "organization", fields: { name: org.name, ein: e, mission: "From the web." } });
    expect(organization.status).toBe(404);
    expect(await db().select().from(leads).where(eq(leads.organizationId, org.id))).toHaveLength(1);
    const [after] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(after.mission).toBeNull();
    const [log] = await logRows();
    expect(log).toMatchObject({ outcome: "refused", httpStatus: 404, kind: "organization" });
  });

  it("refuses with 409 a fill that would give the organization another one's EIN, or another one's name and domain, and saves nothing", async () => {
    const taken = ein();
    await makeOrg({ ein: taken });
    const { org, lead } = await makeOrg({ ein: null, mission: null, personName: null });
    const res = await push({ kind: "fill", organization: { id: org.id }, fields: { ein: `${taken.slice(0, 2)}-${taken.slice(2)}`, mission: "From the web.", personName: "Lee Park" } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, error: "key_conflict", fields: ["ein"], matchCount: 1 });
    const [after] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(after).toMatchObject({ ein: null, mission: null });
    expect((await leadById(lead.id)).personName).toBeNull();

    const name = tag("Belmar Food Pantry");
    await makeOrg({ name, domain: "belmarpantry.org" });
    const { org: twin } = await makeOrg({ name: `  ${name.toUpperCase()} `, domain: null });
    const domain = await push({ kind: "fill", organization: { id: twin.id }, fields: { domain: "https://www.belmarpantry.org/about" } });
    expect(domain.status).toBe(409);
    expect(domain.body).toMatchObject({ error: "key_conflict", fields: ["domain"] });

    // An EIN or a domain nobody else has is filled as before, and one the organization already has isn't checked.
    const free = await push({ kind: "fill", organization: { id: org.id }, fields: { ein: ein() } });
    expect(free.body).toMatchObject({ ok: true, result: { filled: ["ein"] } });
    const kept = await push({ kind: "fill", organization: { id: org.id }, fields: { ein: taken } });
    expect(kept.body).toMatchObject({ ok: true, result: { filled: [], skipped: ["ein"] } });
  });
});

// --- Idempotency ----------------------------------------------------------------------

describe("idempotency: a repeat with the same key within 24 hours returns the first answer", () => {
  it("doesn't write a repeated note again, and logs the repeat", async () => {
    const { org, lead } = await makeOrg();
    const body = { kind: "note", organization: { id: org.id }, text: "Once only", idempotencyKey: "run-42:item-1" };
    const now = tick();
    const first = await push(body, { now });
    const again = await push(body, { now: new Date(now.getTime() + 1000) });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.body, replayed: true });
    expect(await historyOf(lead.id)).toHaveLength(1);
    const logs = (await logRows()).filter((l) => l.idempotencyKey === "run-42:item-1");
    expect(logs).toHaveLength(2);
    expect(logs[0].detail).toMatch(/Repeat of an earlier push/);

    // Another workflow's key with the same idempotency key is its own push.
    expect((await push(body, { key: keyB, now: new Date(now.getTime() + 2000) })).body.replayed).toBeUndefined();
    expect(await historyOf(lead.id)).toHaveLength(2);
    // After 24 hours it is a new push.
    expect((await push(body, { now: new Date(now.getTime() + 25 * 3600_000) })).body.replayed).toBeUndefined();
    expect(await historyOf(lead.id)).toHaveLength(3);
  });

  it("doesn't create a second organization for a repeated organization push", async () => {
    const name = tag("Idem Org");
    const body = { kind: "organization", fields: { name }, idempotencyKey: "org-1" };
    const first = await push(body);
    const again = await push(body);
    expect(again.body.organizationId).toBe(first.body.organizationId);
    expect(await db().select().from(organizations).where(eq(organizations.name, name))).toHaveLength(1);
  });

  it("doesn't replay a refused push", async () => {
    const { org } = await makeOrg();
    const body = { kind: "note", organization: { id: org.id }, text: "x", status: "new", idempotencyKey: "bad-1" };
    expect((await push(body)).status).toBe(422);
    const ok = await push({ kind: "note", organization: { id: org.id }, text: "x", idempotencyKey: "bad-1" });
    expect(ok.status).toBe(200);
    expect(ok.body.replayed).toBeUndefined();
  });
});

describe("the log", () => {
  it("logs every push with the workflow name, and the admin screen lists the latest", async () => {
    const overview = await getN8nOverview();
    expect(overview.pushes.length).toBeGreaterThan(0);
    expect(overview.pushes.length).toBeLessThanOrEqual(20);
    const processed = await db()
      .select()
      .from(n8nPushLog)
      .where(and(eq(n8nPushLog.outcome, "processed"), eq(n8nPushLog.keyId, keyAId)));
    expect(processed.every((l) => l.workflowName === "Prospect research")).toBe(true);
  });
});
