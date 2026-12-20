import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gmailConnections, leadEmails, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import type { Database } from "@/db/client";
import { seedDatabase } from "@/db/seed-data";
import { checkDraft, GMAIL_SEND_SCOPE, parseEmailSentNote, readConnectResult, safeReturnPath, SUBJECT_MAX } from "@/lib/email";
import type { LeadStatus } from "@/lib/status-values";
import { sendLeadEmailAction } from "@/app/actions/email";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { buildMessage, encodedWords, InvalidAddressError, isPlainAddress, rfc5322Date, toBase64Url } from "@/server/email-message";
import {
  AddressUnsubscribedError,
  DoNotCallError,
  DoNotEmailError,
  InvalidInputError,
  NotFoundError,
  OutreachPausedError,
} from "@/server/errors";
import { subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import {
  disconnectGmail,
  finishGmailConnect,
  getMyGmailConnection,
  GMAIL_CONNECT_SCOPES,
  GmailNotConnectedError,
  GmailReconnectError,
  isGmailConnectCallback,
  startGmailConnect,
} from "@/server/gmail-connect";
import { createGoogleClient, decodeIdToken, googleConfig, GoogleApiError, setGoogleClientForTests } from "@/server/google-api";
import { decryptToken, encryptToken, TokenDecryptError } from "@/server/token-crypto";
import { getUsersOverview } from "@/server/user-admin";
import { createFakeGoogle, FAKE_CLIENT_ID, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.10: email from the CRM through the rep's own Google Workspace
 * mailbox (docs/done/email.md rules 1 to 5; all-features.md 2 and 5). The
 * real server functions against a seeded in-memory database, with an
 * in-memory Google (tests/helpers/fake-google.ts) that records every call.
 * Nothing reaches Google.
 *
 * The heart of it is rule 3 with all-features 2: a do-not-call, paused,
 * Trash, do-not-email or Email-allowed-No lead (and one whose address
 * unsubscribed on another lead) is refused on the server, for a rep and an
 * admin, and Google is asked nothing at all, not even for a fresh token.
 * Then rule 2: the permission is stored only for the very account the person
 * signed in with; and rule 5: stored encrypted, visible to admins, removable.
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
const BASE = "https://crm.example.com";
const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let google: FakeGoogle;
let n = 0;

function unique(label = "mail"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(
  values: {
    status?: LeadStatus;
    doNotCall?: boolean;
    email?: string | null;
    emailAllowed?: "yes" | "no" | "unknown";
    doNotEmail?: boolean;
    repId?: string | null;
    deleted?: boolean;
    personName?: string | null;
  } = {},
) {
  const name = `Email Org ${unique()}`;
  const deletedAt = values.deleted ? new Date() : null;
  const [org] = await db().insert(organizations).values({ name, assignedRepId: values.repId ?? null, deletedAt }).returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Maria López" : values.personName,
      workingEmail: values.email === undefined ? `${unique("maria")}@example.org` : values.email,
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

async function emailRows(leadId: string) {
  return db().select().from(leadEmails).where(eq(leadEmails.leadId, leadId));
}

async function sentRows(leadId: string) {
  const rows = await db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt));
  return rows.filter((r) => r.kind === "email_sent");
}

async function connectionOf(userId: string) {
  const [row] = await db().select().from(gmailConnections).where(eq(gmailConnections.userId, userId));
  return row ?? null;
}

/** Connects `user` the way the browser trip would: start, Google's consent, the return. */
async function connect(user: User, consent: Parameters<FakeGoogle["consent"]>[1] & { as?: string; database?: Database } = {}) {
  const started = startGmailConnect(user, { returnTo: "/organizations", baseUrl: BASE }, { client: google });
  if (!started.ok) throw new Error(`didn't start: ${started.redirectTo}`);
  const state = new URL(started.url).searchParams.get("state")!;
  const code = google.consent(consent.as ?? user.email, consent);
  return finishGmailConnect(
    { user, sealed: started.cookie, query: new URLSearchParams({ state, code, scope: "x" }) },
    { client: google, db: consent.database ?? db() },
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

const draft = { subject: "Your spring newsletter", body: "Hi Maria,\n\nThanks for the call.\n\nSehar" };

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", SECRET);
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(() => {
  session.user = sehar;
});

// --- Token encryption ------------------------------------------------------------------

describe("token encryption at rest", () => {
  const env = { AUTH_SECRET: SECRET };

  it("round-trips, and the stored text contains no part of the token", () => {
    const stored = encryptToken("1//refresh-token-value", "user-1", env);
    expect(stored).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(stored).not.toContain("refresh-token-value");
    expect(decryptToken(stored, "user-1", env)).toBe("1//refresh-token-value");
    // A fresh IV each time.
    expect(encryptToken("1//refresh-token-value", "user-1", env)).not.toBe(stored);
  });

  it("refuses another user's row, a changed secret and tampering", () => {
    const stored = encryptToken("secret-token", "user-1", env);
    expect(() => decryptToken(stored, "user-2", env)).toThrow(TokenDecryptError);
    expect(() => decryptToken(stored, "user-1", { AUTH_SECRET: `${SECRET}-rotated` })).toThrow(TokenDecryptError);
    const parts = stored.split(".");
    parts[2] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptToken(parts.join("."), "user-1", env)).toThrow(TokenDecryptError);
    expect(() => decryptToken("plain-token", "user-1", env)).toThrow(TokenDecryptError);
  });

  it("needs AUTH_SECRET", () => {
    expect(() => encryptToken("x", "user-1", {})).toThrow(/AUTH_SECRET/);
  });
});

// --- The message -----------------------------------------------------------------------

describe("the message handed to Gmail", () => {
  const at = new Date("2026-12-20T15:04:05Z");

  it("is a plain-text RFC 5322 message: From, To, Subject, Date, UTF-8 base64 body, CRLF", () => {
    const text = buildMessage({
      fromName: "Sehar",
      fromEmail: "sehar@properlypr.com",
      toName: "Maria Lopez",
      toEmail: "maria@example.org",
      subject: "Spring newsletter",
      body: "Hi Maria,\nThanks!\n",
      date: at,
    });
    const [head, body] = text.split("\r\n\r\n");
    expect(head.split("\r\n")).toEqual([
      'From: "Sehar" <sehar@properlypr.com>',
      'To: "Maria Lopez" <maria@example.org>',
      "Subject: Spring newsletter",
      "Date: Sun, 20 Dec 2026 15:04:05 +0000",
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
    ]);
    expect(Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8")).toBe("Hi Maria,\r\nThanks!\r\n");
    expect(text).not.toMatch(/[^\r]\n/);
  });

  it("encodes non-ASCII names and subjects as RFC 2047 words of at most 75 characters", () => {
    const subject = "Résumé für Ünïcode — ".repeat(5).trim();
    const text = buildMessage({ fromName: null, fromEmail: "sehar@properlypr.com", toName: "María López", toEmail: "maria@example.org", subject, body: "ü", date: at });
    const head = text.split("\r\n\r\n")[0];
    expect(head).toContain("From: <sehar@properlypr.com>");
    expect(head).toContain(`To: ${encodedWords("María López")} <maria@example.org>`);
    for (const word of head.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? []) expect(word.length).toBeLessThanOrEqual(75);
    const decoded = (head.match(/Subject: ([\s\S]*?)\r\nDate/)?.[1] ?? "")
      .split(/\r\n /)
      .map((w) => Buffer.from(w.replace(/^=\?UTF-8\?B\?|\?=$/g, ""), "base64").toString("utf8"))
      .join("");
    expect(decoded).toBe(subject);
  });

  it("can't be made to carry extra headers: line breaks in names and the subject become spaces", () => {
    const text = buildMessage({
      fromName: "Sehar\r\nBcc: victim@example.com",
      fromEmail: "sehar@properlypr.com",
      toName: "x\nCc: a@b.c",
      toEmail: "maria@example.org",
      subject: "Hello\r\nBcc: everyone@example.com",
      body: "body",
      date: at,
    });
    const head = text.split("\r\n\r\n")[0];
    expect(head.split("\r\n").map((l) => l.split(":")[0])).toEqual([
      "From",
      "To",
      "Subject",
      "Date",
      "MIME-Version",
      "Content-Type",
      "Content-Transfer-Encoding",
    ]);
    expect(head).toContain("Subject: Hello Bcc: everyone@example.com");
  });

  it("refuses addresses that aren't plain local@domain addresses", () => {
    for (const bad of ["maria@example.org, x@y.z", "Maria <maria@example.org>", "maria@example.org\r\nBcc: x@y.z", "maria", "a@b", "a..b@example.org"]) {
      expect(isPlainAddress(bad), bad).toBe(false);
      expect(() => buildMessage({ fromName: null, fromEmail: "s@properlypr.com", toName: null, toEmail: bad, subject: "s", body: "b" })).toThrow(
        InvalidAddressError,
      );
    }
    expect(isPlainAddress("maria.lopez+crm@sub.example.org")).toBe(true);
  });

  it("is base64url for Gmail's raw field, and dates are RFC 5322", () => {
    expect(toBase64Url("??>>")).toBe(Buffer.from("??>>").toString("base64url"));
    expect(toBase64Url("??>>")).not.toMatch(/[+/=]/);
    expect(rfc5322Date(new Date("2026-01-05T03:02:01Z"))).toBe("Mon, 5 Jan 2026 03:02:01 +0000");
  });
});

describe("the draft and the return path", () => {
  it("needs a subject and a body, puts the subject on one line, and caps both", () => {
    expect(checkDraft({ subject: "  ", body: "x" })).toEqual({ ok: false, error: "Add a subject." });
    expect(checkDraft({ subject: "Hi", body: " \n " })).toEqual({ ok: false, error: "Write the email first." });
    expect(checkDraft({ subject: "x".repeat(SUBJECT_MAX + 1), body: "b" }).ok).toBe(false);
    expect(checkDraft({ subject: "a\r\nb", body: "line 1\r\nline 2\n\n" })).toEqual({ ok: true, draft: { subject: "a b", body: "line 1\nline 2" } });
  });

  it("only returns to a page of this site", () => {
    expect(safeReturnPath("/organizations/1?lead=2")).toBe("/organizations/1?lead=2");
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "/api/gmail/connect", "javascript:alert(1)", null]) {
      expect(safeReturnPath(bad), String(bad)).toBe("/today");
    }
    expect(readConnectResult("theme=dark; ppcrm.gmail-result=wrong_account; other=1")).toBe("wrong_account");
    expect(readConnectResult("ppcrm.gmail-result=whatever")).toBeNull();
    expect(readConnectResult("")).toBeNull();
  });

  it("the timeline note keeps the subject on its first line", () => {
    expect(parseEmailSentNote("Hello there\nFrom a@properlypr.com to b@x.org")).toEqual({
      subject: "Hello there",
      rest: "From a@properlypr.com to b@x.org",
    });
  });
});

// --- The HTTP client ---------------------------------------------------------------------

describe("the Google client", () => {
  const config = googleConfig({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csecret" })!;

  it("asks for gmail.send incrementally, offline, with PKCE, for the signed-in address in the Workspace", () => {
    const client = createGoogleClient(config, async () => new Response("{}"));
    const url = new URL(
      client.authorizeUrl({
        state: "gmail.abc",
        codeChallenge: "challenge",
        redirectUri: `${BASE}/api/auth/callback/google`,
        loginHint: "sehar@properlypr.com",
        scopes: GMAIL_CONNECT_SCOPES,
        hostedDomain: "properlypr.com",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "cid",
      redirect_uri: `${BASE}/api/auth/callback/google`,
      response_type: "code",
      scope: `openid email ${GMAIL_SEND_SCOPE}`,
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: "consent",
      login_hint: "sehar@properlypr.com",
      hd: "properlypr.com",
      state: "gmail.abc",
      code_challenge: "challenge",
      code_challenge_method: "S256",
    });
    // gmail.send and nothing else from Gmail (no reading).
    expect(GMAIL_CONNECT_SCOPES.filter((s) => s.includes("gmail"))).toEqual([GMAIL_SEND_SCOPE]);
  });

  it("maps Google's answers to error kinds, and never retries a send", async () => {
    const answers: Response[] = [];
    const seen: string[] = [];
    const client = createGoogleClient(config, async (url) => {
      seen.push(url);
      return answers.shift()!;
    });
    answers.push(Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }));
    await expect(client.refresh("rt")).rejects.toMatchObject({ kind: "invalid_grant" });
    answers.push(Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }));
    await expect(client.sendMessage("at", "raw")).rejects.toMatchObject({ kind: "unauthorized" });
    answers.push(Response.json({ error: { code: 403, message: "Request had insufficient authentication scopes." } }, { status: 403 }));
    await expect(client.sendMessage("at", "raw")).rejects.toMatchObject({ kind: "insufficient_scope" });
    answers.push(Response.json({ error: { code: 500, message: "Backend Error" } }, { status: 500 }));
    const before = seen.length;
    await expect(client.sendMessage("at", "raw")).rejects.toMatchObject({ kind: "server" });
    expect(seen.length - before).toBe(1);
    answers.push(Response.json({ id: "m1", threadId: "t1", labelIds: ["SENT"] }));
    await expect(client.sendMessage("at", "raw")).resolves.toEqual({ id: "m1", threadId: "t1" });
    expect(seen.at(-1)).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
  });

  it("puts no token in its error messages", async () => {
    const client = createGoogleClient(config, async () => Response.json({ error: { code: 400, message: "Invalid To header" } }, { status: 400 }));
    const error = await client.sendMessage("ya29.secret-access-token", "raw").catch((e: unknown) => e as GoogleApiError);
    expect(error).toBeInstanceOf(GoogleApiError);
    expect((error as Error).message).not.toContain("ya29");
  });

  it("honours GOOGLE_API_BASE_URL only where the test routes are on", () => {
    const env = { GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", GOOGLE_API_BASE_URL: "http://localhost:3100/api/test/google" };
    expect(googleConfig(env)!.tokenUrl).toBe("https://oauth2.googleapis.com/token");
    expect(googleConfig({ ...env, NODE_ENV: "production", E2E_TEST_ROUTES: "1" })!.tokenUrl).toBe("https://oauth2.googleapis.com/token");
    expect(googleConfig({ ...env, NODE_ENV: "test", E2E_TEST_ROUTES: "1" })!.gmailUrl).toBe("http://localhost:3100/api/test/google/gmail/v1");
    expect(googleConfig({ GOOGLE_CLIENT_ID: "c" })).toBeNull();
  });

  it("reads the ID token's claims", () => {
    const token = `x.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "c", sub: "1", email: "Sehar@ProperlyPR.com", email_verified: true, hd: "properlypr.com" })).toString("base64url")}.y`;
    expect(decodeIdToken(token)).toEqual({ iss: "https://accounts.google.com", aud: "c", sub: "1", email: "sehar@properlypr.com", emailVerified: true, hd: "properlypr.com" });
    expect(decodeIdToken("garbage")).toBeNull();
  });
});

// --- Connecting (rules 2 and 5) ---------------------------------------------------------

describe("connecting Gmail", () => {
  it("recognises only its own return trips on the sign-in's callback", () => {
    expect(isGmailConnectCallback(new URL(`${BASE}/api/auth/callback/google?state=gmail.abc&code=1`))).toBe(true);
    expect(isGmailConnectCallback(new URL(`${BASE}/api/auth/callback/google?state=eyJhbGciOi&code=1`))).toBe(false);
    expect(isGmailConnectCallback(new URL(`${BASE}/api/auth/callback/credentials?state=gmail.abc`))).toBe(false);
  });

  it("stores the permission for the signed-in account, encrypted, and returns to the page", async () => {
    const outcome = await connect(eman);
    expect(outcome).toEqual({ redirectTo: "/organizations", result: "connected" });
    const row = await connectionOf(eman.id);
    expect(row).toMatchObject({ googleEmail: "eman@properlypr.com", googleSub: "sub-eman@properlypr.com" });
    expect(row!.scope.split(" ")).toContain(GMAIL_SEND_SCOPE);
    const grant = google.grants.at(-1)!;
    // Encrypted at rest: the refresh token isn't in the row, and decrypts only for Eman.
    expect(JSON.stringify(row)).not.toContain(grant.refreshToken);
    expect(decryptToken(row!.refreshTokenEnc, eman.id)).toBe(grant.refreshToken);
    expect(() => decryptToken(row!.refreshTokenEnc, sehar.id)).toThrow(TokenDecryptError);
    // The exchange used the sign-in's own redirect URI.
    expect(google.callsOf("exchangeCode").at(-1)!.args[0]).toEqual({ redirectUri: `${BASE}/api/auth/callback/google` });
  });

  it("refuses another account's tokens (rule 2), revokes them at Google and stores nothing", async () => {
    const before = google.callsOf("revoke").length;
    for (const as of ["hunza@properlypr.com", "someone@gmail.com"]) {
      const outcome = await connect(admin, { as });
      expect(outcome.result).toBe("wrong_account");
      expect(outcome.redirectTo).toBe("/organizations");
    }
    expect(google.callsOf("revoke").length - before).toBe(2);
    expect(google.grants.filter((g) => g.email !== admin.email && g.email !== "eman@properlypr.com").every((g) => g.revoked)).toBe(true);
    expect(await connectionOf(admin.id)).toBeNull();
  });

  it("refuses a connected colleague's account without revoking it, so the colleague can still send", async () => {
    await connect(eman);
    const before = google.callsOf("revoke").length;
    const outcome = await connect(admin, { as: "eman@properlypr.com" });
    expect(outcome.result).toBe("wrong_account");
    expect(google.callsOf("revoke").length).toBe(before);
    expect(await connectionOf(admin.id)).toBeNull();
    expect(await connectionOf(eman.id)).toMatchObject({ googleEmail: "eman@properlypr.com" });
  });

  it("says it failed, stores nothing and logs no parameters when saving the connection fails", async () => {
    const real = db();
    const broken = new Proxy(real, {
      get(target, property, receiver) {
        if (property === "insert") {
          return () => {
            throw Object.assign(new Error("Failed query: insert ... params: v1.secret-ciphertext"), { name: "DrizzleQueryError" });
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await connect(admin, { database: broken });
      expect(outcome).toEqual({ redirectTo: "/organizations", result: "failed" });
      expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-ciphertext");
    } finally {
      logged.mockRestore();
    }
    expect(await connectionOf(admin.id)).toBeNull();
  });

  it("refuses the right address outside the Workspace, unverified, or for another OAuth client", async () => {
    expect((await connect(admin, { hd: null })).result).toBe("wrong_account");
    expect((await connect(admin, { verified: false })).result).toBe("wrong_account");
    expect((await connect(admin, { aud: "someone-elses-client" })).result).toBe("failed");
    expect(await connectionOf(admin.id)).toBeNull();
  });

  it("stores nothing without the send scope or a refresh token", async () => {
    expect((await connect(admin, { dropScope: true })).result).toBe("no_send_scope");
    expect((await connect(admin, { noRefresh: true })).result).toBe("no_refresh");
    expect(await connectionOf(admin.id)).toBeNull();
  });

  it("refuses a trip it didn't start, another person's, a stale one, or one Google was refused", async () => {
    const started = startGmailConnect(admin, { returnTo: "/today", baseUrl: BASE }, { client: google });
    if (!started.ok) throw new Error("didn't start");
    const state = new URL(started.url).searchParams.get("state")!;
    const code = () => google.consent(admin.email);
    const finish = (input: { user?: User | null; sealed?: string; query: Record<string, string> }, now?: number) =>
      finishGmailConnect(
        { user: input.user === undefined ? admin : input.user, sealed: input.sealed ?? started.cookie, query: new URLSearchParams(input.query) },
        { client: google, db: db(), ...(now ? { now: () => now } : {}) },
      );
    expect((await finish({ query: { state: "gmail.forged", code: code() } })).result).toBe("expired");
    expect((await finish({ sealed: "", query: { state, code: code() } })).result).toBe("expired");
    expect((await finish({ user: sehar, query: { state, code: code() } })).result).toBe("expired");
    expect((await finish({ user: null, query: { state, code: code() } })).redirectTo).toBe("/sign-in");
    expect((await finish({ query: { state, code: code() } }, Date.now() + 11 * 60_000)).result).toBe("expired");
    expect((await finish({ query: { state, error: "access_denied" } })).result).toBe("denied");
    expect(await connectionOf(admin.id)).toBeNull();
    // The real one still works.
    expect((await finish({ query: { state, code: code() } })).result).toBe("connected");
    expect(await connectionOf(admin.id)).not.toBeNull();
  });

  it("says it isn't set up without the OAuth client or a public address", () => {
    expect(startGmailConnect(sehar, { returnTo: "/x", baseUrl: null }, { client: google })).toEqual({ ok: false, redirectTo: "/x", result: "not_configured" });
    expect(startGmailConnect(sehar, { returnTo: "/x", baseUrl: BASE }, { client: null })).toEqual({ ok: false, redirectTo: "/x", result: "not_configured" });
  });
});

// --- Sending (rules 3 and 4) -----------------------------------------------------------

describe("sending an email", () => {
  beforeAll(async () => {
    if (!(await connectionOf(sehar.id))) await connect(sehar);
    if (!(await connectionOf(admin.id))) await connect(admin);
  });

  it("sends from the rep's own address to the lead's working email, and records it on the timeline, live", async () => {
    const { lead, name } = await makeLead({ repId: sehar.id, status: "email_requested" });
    const before = { ...(await db().select().from(leads).where(eq(leads.id, lead.id)))[0] };
    const { result, events } = await capture(() => sendLeadEmail(lead.id, draft));
    expect(result).toMatchObject({ subject: draft.subject, toEmail: lead.workingEmail, fromEmail: "sehar@properlypr.com" });

    const message = google.sent.at(-1)!;
    expect(message.account).toBe("sehar@properlypr.com");
    expect(message.headers.from).toBe('"Sehar" <sehar@properlypr.com>');
    // A non-ASCII name goes as an RFC 2047 word; decoded, it reads as typed.
    expect(message.headers.to).toBe(`Maria López <${lead.workingEmail}>`);
    expect(message.headers.subject).toBe(draft.subject);
    expect(message.body).toBe(draft.body);

    // Rule 4: who, when, the subject; Gmail's ids kept.
    const [row] = await sentRows(lead.id);
    expect(row).toMatchObject({ kind: "email_sent", changedById: sehar.id, source: "manual", fromStatus: "email_requested", toStatus: "email_requested" });
    expect(parseEmailSentNote(row.note)).toEqual({ subject: draft.subject, rest: `From sehar@properlypr.com to ${lead.workingEmail}` });
    const [stored] = await emailRows(lead.id);
    expect(stored).toMatchObject({ historyId: row.id, sentById: sehar.id, fromEmail: "sehar@properlypr.com", toEmail: lead.workingEmail, subject: draft.subject });
    expect(stored.gmailMessageId).toMatch(/^msg-/);
    expect(stored.gmailThreadId).toBe(`thread-${stored.gmailMessageId}`);

    // Nothing else about the lead changed: status, rep, do-not-call, do-not-email.
    const after = (await db().select().from(leads).where(eq(leads.id, lead.id)))[0];
    expect(after).toMatchObject({
      status: before.status,
      assignedRepId: before.assignedRepId,
      doNotCall: false,
      doNotEmail: false,
      version: before.version + 1,
    });

    const changed = events.filter((e) => e.type === "lead.changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ lead: { id: lead.id, organizationName: name }, change: { kind: "email_sent", actorName: "Sehar" } });
    expect((await connectionOf(sehar.id))!.lastSentAt).toBeInstanceOf(Date);
  });

  it("an admin sends from their own address too", async () => {
    session.user = admin;
    const { lead } = await makeLead({ repId: sehar.id });
    await sendLeadEmail(lead.id, draft);
    expect(google.sent.at(-1)!.headers.from).toBe('"Waleed" <waleed@properlypr.com>');
    expect((await sentRows(lead.id))[0].changedById).toBe(admin.id);
  });

  type Case = [label: string, setup: () => Promise<{ lead: { id: string; organizationId: string } }>, error: new (...args: never[]) => Error];
  const blocked: Case[] = [
    ["do not call", () => makeLead({ doNotCall: true, status: "do_not_call" }), DoNotCallError],
    [
      "outreach paused (dnc_phone Review item)",
      async () => {
        const made = await makeLead();
        await db().insert(reviewItems).values({ organizationId: made.org.id, leadId: made.lead.id, reason: "dnc_phone", details: {} });
        return made;
      },
      OutreachPausedError,
    ],
    ["in Trash", () => makeLead({ deleted: true }), NotFoundError],
    ["do not email", () => makeLead({ doNotEmail: true }), DoNotEmailError],
    ["Email allowed = No", () => makeLead({ emailAllowed: "no" }), DoNotEmailError],
    [
      "an address that unsubscribed on another lead",
      async () => {
        const email = `${unique("gone")}@example.org`;
        await makeLead({ email, doNotEmail: true });
        return makeLead({ email: email.toUpperCase() });
      },
      AddressUnsubscribedError,
    ],
    ["no working email", () => makeLead({ email: null }), InvalidInputError],
  ];

  for (const who of ["rep", "admin"] as const) {
    it.each(blocked)(`refuses a lead that is %s for a ${who}, and Google is asked nothing`, async (_label, setup, errorType) => {
      session.user = who === "rep" ? sehar : admin;
      const { lead } = await setup();
      const calls = google.calls.length;
      const sent = google.sent.length;
      const error = await sendLeadEmail(lead.id, draft).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(errorType);
      expect(google.calls.length).toBe(calls);
      expect(google.sent.length).toBe(sent);
      expect(await sentRows(lead.id)).toHaveLength(0);
      expect(await emailRows(lead.id)).toHaveLength(0);
      // The action says why, with the same messages as 2.7 and 2.8.
      const result = await sendLeadEmailAction(lead.id, draft);
      expect(result).toEqual({ ok: false, error: (error as Error).message, refusal: "error" });
      expect(google.calls.length).toBe(calls);
    });
  }

  it("refuses a rep another rep's lead (as if it didn't exist), and Google is asked nothing", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    const calls = google.calls.length;
    await expect(sendLeadEmail(lead.id, draft)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getEmailComposeInfo(lead.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(google.calls.length).toBe(calls);
  });

  it("refuses a lead marked do not call between the first look and the lock: Gmail never sees it", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.expireAccessTokens();
    await db().update(gmailConnections).set({ accessTokenExpiresAt: new Date(0) }).where(eq(gmailConnections.userId, sehar.id));
    // While the CRM fetches a fresh access token, someone marks the lead do not call.
    google.onRefresh = async () => {
      await db().update(leads).set({ doNotCall: true, status: "do_not_call" }).where(eq(leads.id, lead.id));
    };
    const sends = google.callsOf("sendMessage").length;
    await expect(sendLeadEmail(lead.id, draft)).rejects.toBeInstanceOf(DoNotCallError);
    expect(google.callsOf("sendMessage").length).toBe(sends);
    expect(await sentRows(lead.id)).toHaveLength(0);
  });

  it("without a connection: says connect, and Google is asked nothing", async () => {
    session.user = eman;
    await db().delete(gmailConnections).where(eq(gmailConnections.userId, eman.id));
    const { lead } = await makeLead({ repId: eman.id });
    const calls = google.calls.length;
    await expect(sendLeadEmail(lead.id, draft)).rejects.toBeInstanceOf(GmailNotConnectedError);
    expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, refusal: "connect" });
    expect(google.calls.length).toBe(calls);
    expect((await getEmailComposeInfo(lead.id)).connected).toBe(false);
  });

  it("refreshes an expired access token, and sends", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    await db().update(gmailConnections).set({ accessTokenExpiresAt: new Date(Date.now() + 30_000) }).where(eq(gmailConnections.userId, sehar.id));
    const refreshes = google.callsOf("refresh").length;
    await sendLeadEmail(lead.id, draft);
    expect(google.callsOf("refresh").length).toBe(refreshes + 1);
    expect(await emailRows(lead.id)).toHaveLength(1);
  });

  it("tries once more with a fresh token when Gmail refuses the stored one", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.failNextSend(new GoogleApiError("unauthorized", "no", 401));
    await sendLeadEmail(lead.id, draft);
    expect(await emailRows(lead.id)).toHaveLength(1);
  });

  it("when Google no longer accepts the permission: says connect again, forgets it, sends nothing", async () => {
    session.user = eman;
    await connect(eman);
    const { lead } = await makeLead({ repId: eman.id });
    google.revokeAll(eman.email);
    await db().update(gmailConnections).set({ accessTokenExpiresAt: new Date(0) }).where(eq(gmailConnections.userId, eman.id));
    const sends = google.callsOf("sendMessage").length;
    const result = await sendLeadEmailAction(lead.id, draft);
    expect(result).toMatchObject({ ok: false, refusal: "reconnect" });
    expect(google.callsOf("sendMessage").length).toBe(sends);
    expect(await connectionOf(eman.id)).toBeNull();
    expect(await sentRows(lead.id)).toHaveLength(0);
  });

  it("when Gmail refuses the token twice inside the send: connect again, nothing recorded", async () => {
    session.user = eman;
    await connect(eman);
    const { lead } = await makeLead({ repId: eman.id });
    google.failNextSend(new GoogleApiError("unauthorized", "no", 401));
    google.failNextSend(new GoogleApiError("unauthorized", "no", 401));
    await expect(sendLeadEmail(lead.id, draft)).rejects.toBeInstanceOf(GmailReconnectError);
    expect(await connectionOf(eman.id)).toBeNull();
    expect(await sentRows(lead.id)).toHaveLength(0);
    expect(await emailRows(lead.id)).toHaveLength(0);
  });

  it("when Gmail fails, nothing is recorded (the timeline row rolls back)", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const version = (await db().select().from(leads).where(eq(leads.id, lead.id)))[0].version;
    google.failNextSend(new GoogleApiError("server", "Gmail had a problem; the email wasn't sent. Try again in a moment.", 500));
    expect(await sendLeadEmailAction(lead.id, draft)).toEqual({
      ok: false,
      error: "Gmail had a problem; the email wasn't sent. Try again in a moment.",
      refusal: "error",
    });
    expect(await sentRows(lead.id)).toHaveLength(0);
    expect(await emailRows(lead.id)).toHaveLength(0);
    expect((await db().select().from(leads).where(eq(leads.id, lead.id)))[0].version).toBe(version);
    // A timeout may have sent: the person is told to check their Sent folder.
    google.failNextSend(new GoogleApiError("timeout", "slow"));
    expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, error: expect.stringContaining("Sent folder") });
  });

  it("refuses an empty draft before anything else", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const calls = google.calls.length;
    await expect(sendLeadEmail(lead.id, { subject: "", body: "x" })).rejects.toBeInstanceOf(InvalidInputError);
    expect(google.calls.length).toBe(calls);
  });

  it("the compose panel's info: fixed from and to, connected, and the refusal it would get", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    expect(await getEmailComposeInfo(lead.id)).toEqual({
      leadId: lead.id,
      organizationName: expect.any(String),
      toName: "Maria López",
      toEmail: lead.workingEmail,
      fromName: "Sehar",
      fromEmail: "sehar@properlypr.com",
      connected: true,
      blocked: null,
    });
    const { lead: dne } = await makeLead({ doNotEmail: true });
    expect((await getEmailComposeInfo(dne.id)).blocked).toBe(new DoNotEmailError().message);
  });
});

// --- Admin view and disconnect (rule 5) --------------------------------------------------

describe("who has connected, and disconnecting", () => {
  it("admins see on Settings → Users who has connected", async () => {
    session.user = admin;
    if (!(await connectionOf(sehar.id))) await connect(sehar);
    await db().delete(gmailConnections).where(eq(gmailConnections.userId, eman.id));
    const overview = await getUsersOverview();
    const row = (email: string) => overview.team.find((u) => u.email === email)!;
    expect(row("sehar@properlypr.com").gmailConnectedAt).toEqual(expect.any(String));
    expect(row("eman@properlypr.com").gmailConnectedAt).toBeNull();
  });

  it("a rep disconnects: the CRM forgets the token and revokes it at Google", async () => {
    session.user = sehar;
    const row = await connectionOf(sehar.id);
    const refreshToken = decryptToken(row!.refreshTokenEnc, sehar.id);
    expect((await getMyGmailConnection()).connected).toBe(true);
    expect(await disconnectGmail({ client: google })).toEqual({ wasConnected: true, revoked: true });
    expect(await connectionOf(sehar.id)).toBeNull();
    expect(google.callsOf("revoke").at(-1)!.args).toEqual([refreshToken]);
    expect(google.grants.find((g) => g.refreshToken === refreshToken)!.revoked).toBe(true);
    expect(await getMyGmailConnection()).toEqual({ connected: false, email: "sehar@properlypr.com", connectedAt: null, lastSentAt: null });
    // The next send asks to connect again.
    const { lead } = await makeLead({ repId: sehar.id });
    expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, refusal: "connect" });
  });

  it("a stored token is useless with the database alone (another server key can't read it)", async () => {
    await connect(sehar);
    const row = await connectionOf(sehar.id);
    expect(() => decryptToken(row!.refreshTokenEnc, sehar.id, { AUTH_SECRET: "another-servers-secret" })).toThrow(TokenDecryptError);
  });
});

// --- Rule 1: no mailto: anywhere ---------------------------------------------------------

describe("rule 1: no mailto: links", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? files(full) : /\.(tsx?|jsx?)$/.test(name) ? [full] : [];
    });
  }

  it("no source file has a mailto: address in its code (comments aside)", () => {
    const code = (file: string) =>
      readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
    const offenders = files(path.join(process.cwd(), "src")).filter((file) => /mailto:/i.test(code(file)));
    expect(offenders).toEqual([]);
  });

  it("the record and the slide-over use the in-app compose panel", () => {
    for (const file of ["src/components/leads/lead-slide-over.tsx", "src/components/organizations/organization-record.tsx"]) {
      expect(readFileSync(path.join(process.cwd(), file), "utf8")).toContain("<EmailButton lead={lead} />");
    }
  });
});

it("uses the test client id", () => {
  expect(google.clientId).toBe(FAKE_CLIENT_ID);
});
