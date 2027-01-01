import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadEmails, leadStatusHistory, leads, organizations, reviewItems, sharedMailbox } from "@/db/schema";
import type { Database } from "@/db/client";
import { seedDatabase } from "@/db/seed-data";
import {
  checkDraft,
  GMAIL_READ_SCOPE,
  GMAIL_SEND_SCOPE,
  parseEmailSentNote,
  readConnectResult,
  safeReturnPath,
  SUBJECT_MAX,
} from "@/lib/email";
import { isSharedSenderAccount, SHARED_SENDER_EMAIL, SHARED_SENDER_FROM, SHARED_SENDER_NAME } from "@/lib/shared-sender";
import type { LeadStatus } from "@/lib/status-values";
import { disconnectSharedMailboxAction, sendLeadEmailAction } from "@/app/actions/email";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { buildMessage, encodedWords, InvalidAddressError, isPlainAddress, rfc5322Date, toBase64Url } from "@/server/email-message";
import {
  AddressUnsubscribedError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotFoundError,
  OutreachPausedError,
} from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { decodeEnvelope, encodeEnvelope, toEnvelope } from "@/server/events-postgres";
import { rehydrateEvent } from "@/server/live-transport";
import {
  disconnectSharedMailbox,
  finishGmailConnect,
  forgetSharedMailbox,
  getSharedMailbox,
  GMAIL_CONNECT_SCOPES,
  GmailNotConnectedError,
  GmailReconnectError,
  isGmailConnectCallback,
  startGmailConnect,
  TOKEN_CONTEXT,
} from "@/server/gmail-connect";
import { createGoogleClient, decodeIdToken, googleConfig, GoogleApiError, setGoogleClientForTests } from "@/server/google-api";
import { decryptToken, encryptToken, TokenDecryptError } from "@/server/token-crypto";
import { getUsersOverview } from "@/server/user-admin";
import { createFakeGoogle, FAKE_CLIENT_ID, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Email from the CRM (unit 2.10, docs/done/email.md) as unit 2.15 changed it
 * (docs/done/shared-sender.md): every email goes out from the one shared
 * mailbox, `Hunza Khan <hunza.k@properlypr.com>` (unit 3.23), whoever writes it. The
 * real server functions against a seeded in-memory database, with an
 * in-memory Google (tests/helpers/fake-google.ts) that records every call.
 * Nothing reaches Google.
 *
 * - shared-sender 1: the From header is exactly the shared sender, for a rep
 *   and an admin, and no rep's address is anywhere in the message.
 * - shared-sender 2: one shared permission, connected only by someone signed
 *   in as hunza.k@properlypr.com, and only for that Google account (verified,
 *   in the properlypr.com Workspace); anything else stores nothing.
 * - shared-sender 3: not connected, or Google stopped accepting it → nobody
 *   can send, everyone is told "hunza.k@properlypr.com is not connected".
 * - shared-sender 4: the timeline and `lead_emails` name the rep who sent it.
 * - shared-sender 5 / email.md 3 with all-features 2: a do-not-call, paused,
 *   Trash, do-not-email or Email-allowed-No lead (and one whose address
 *   unsubscribed on another lead) is refused on the server, and Google is
 *   asked nothing at all; no `mailto:` anywhere.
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
let hunza: User;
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

async function mailboxRows() {
  return db().select().from(sharedMailbox);
}

/** The connect trip as the browser makes it: `user` starts it, Google's consent is given as `as` (default: the user). */
function connect(user: User, consent: Parameters<FakeGoogle["consent"]>[1] & { as?: string; database?: Database } = {}) {
  return connectSharedMailbox(db(), google, user, consent);
}

async function ensureConnected() {
  if (!(await mailboxRows()).length) expect((await connect(hunza)).result).toBe("connected");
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
  // In production hunza.k@properlypr.com is an approved admin.
  hunza = await sharedSenderUser(db(), "admin");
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

// --- The one address ---------------------------------------------------------------------

describe("the shared sender (rule 1)", () => {
  it("is one fixed address with a fixed company name", () => {
    expect(SHARED_SENDER_EMAIL).toBe("hunza.k@properlypr.com");
    // Unit 3.23 (sender-identity.md 1): the display name is Hunza Khan.
    expect(SHARED_SENDER_NAME).toBe("Hunza Khan");
    expect(SHARED_SENDER_FROM).toBe("Hunza Khan <hunza.k@properlypr.com>");
    expect(isPlainAddress(SHARED_SENDER_EMAIL)).toBe(true);
    expect(isSharedSenderAccount(" Hunza.K@ProperlyPR.com ")).toBe(true);
    for (const other of ["hunza@properlypr.com", "hunza.k@properlypr.com.evil.com", "hunza.k@gmail.com", "", null]) {
      expect(isSharedSenderAccount(other), String(other)).toBe(false);
    }
  });

  it("isn't read from the environment: no source file names another sending address", () => {
    const source = readFileSync(path.join(process.cwd(), "src/lib/shared-sender.ts"), "utf8");
    expect(source).not.toMatch(/process\.env/);
  });
});

// --- Token encryption ------------------------------------------------------------------

describe("token encryption at rest", () => {
  const env = { AUTH_SECRET: SECRET };

  it("round-trips, and the stored text contains no part of the token", () => {
    const stored = encryptToken("1//refresh-token-value", TOKEN_CONTEXT, env);
    expect(stored).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(stored).not.toContain("refresh-token-value");
    expect(decryptToken(stored, TOKEN_CONTEXT, env)).toBe("1//refresh-token-value");
    // A fresh IV each time.
    expect(encryptToken("1//refresh-token-value", TOKEN_CONTEXT, env)).not.toBe(stored);
  });

  it("refuses another context (a unit 2.10 per-user value), a changed secret and tampering", () => {
    const stored = encryptToken("secret-token", "user-1", env);
    expect(() => decryptToken(stored, TOKEN_CONTEXT, env)).toThrow(TokenDecryptError);
    expect(() => decryptToken(stored, "user-1", { AUTH_SECRET: `${SECRET}-rotated` })).toThrow(TokenDecryptError);
    const parts = stored.split(".");
    parts[2] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptToken(parts.join("."), "user-1", env)).toThrow(TokenDecryptError);
    expect(() => decryptToken("plain-token", "user-1", env)).toThrow(TokenDecryptError);
  });

  it("needs AUTH_SECRET", () => {
    expect(() => encryptToken("x", TOKEN_CONTEXT, {})).toThrow(/AUTH_SECRET/);
  });
});

// --- The message -----------------------------------------------------------------------

describe("the message handed to Gmail", () => {
  const at = new Date("2026-12-20T15:04:05Z");

  it("is a plain-text RFC 5322 message from the shared sender: From, To, Subject, Date, UTF-8 base64 body, CRLF", () => {
    const text = buildMessage({
      toName: "Maria Lopez",
      toEmail: "maria@example.org",
      subject: "Spring newsletter",
      body: "Hi Maria,\nThanks!\n",
      date: at,
    });
    const [head, body] = text.split("\r\n\r\n");
    expect(head.split("\r\n")).toEqual([
      "From: Hunza Khan <hunza.k@properlypr.com>",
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
    const text = buildMessage({ toName: "María López", toEmail: "maria@example.org", subject, body: "ü", date: at });
    const head = text.split("\r\n\r\n")[0];
    expect(head).toContain(`From: ${SHARED_SENDER_FROM}`);
    expect(head).toContain(`To: ${encodedWords("María López")} <maria@example.org>`);
    for (const word of head.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? []) expect(word.length).toBeLessThanOrEqual(75);
    const decoded = (head.match(/Subject: ([\s\S]*?)\r\nDate/)?.[1] ?? "")
      .split(/\r\n /)
      .map((w) => Buffer.from(w.replace(/^=\?UTF-8\?B\?|\?=$/g, ""), "base64").toString("utf8"))
      .join("");
    expect(decoded).toBe(subject);
  });

  it("can't be made to carry extra headers (no Reply-To, Cc or Bcc): line breaks in names and the subject become spaces", () => {
    const text = buildMessage({
      toName: "x\nCc: a@b.c",
      toEmail: "maria@example.org",
      subject: "Hello\r\nBcc: everyone@example.com\r\nReply-To: rep@properlypr.com",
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
    expect(head).toContain("Subject: Hello Bcc: everyone@example.com Reply-To: rep@properlypr.com");
  });

  it("refuses To addresses that aren't plain local@domain addresses", () => {
    for (const bad of ["maria@example.org, x@y.z", "Maria <maria@example.org>", "maria@example.org\r\nBcc: x@y.z", "maria", "a@b", "a..b@example.org"]) {
      expect(isPlainAddress(bad), bad).toBe(false);
      expect(() => buildMessage({ toName: null, toEmail: bad, subject: "s", body: "b" })).toThrow(InvalidAddressError);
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
    expect(readConnectResult("ppcrm.gmail-result=not_allowed")).toBe("not_allowed");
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

  it("asks for gmail.send and (unit 5.4) gmail.readonly, incrementally, offline, with PKCE, for the given address in the Workspace", () => {
    const client = createGoogleClient(config, async () => new Response("{}"));
    const url = new URL(
      client.authorizeUrl({
        state: "gmail.abc",
        codeChallenge: "challenge",
        redirectUri: `${BASE}/api/auth/callback/google`,
        loginHint: SHARED_SENDER_EMAIL,
        scopes: GMAIL_CONNECT_SCOPES,
        hostedDomain: "properlypr.com",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "cid",
      redirect_uri: `${BASE}/api/auth/callback/google`,
      response_type: "code",
      scope: `openid email ${GMAIL_SEND_SCOPE} ${GMAIL_READ_SCOPE}`,
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: "consent",
      login_hint: SHARED_SENDER_EMAIL,
      hd: "properlypr.com",
      state: "gmail.abc",
      code_challenge: "challenge",
      code_challenge_method: "S256",
    });
    // gmail.send and gmail.readonly, nothing else from Gmail (never modify, labels or full access): email-replies.md rule 1.
    expect(GMAIL_CONNECT_SCOPES.filter((s) => s.includes("gmail"))).toEqual([GMAIL_SEND_SCOPE, GMAIL_READ_SCOPE]);
    expect(GMAIL_READ_SCOPE).toBe("https://www.googleapis.com/auth/gmail.readonly");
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
    const token = `x.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "c", sub: "1", email: "Hunza.K@ProperlyPR.com", email_verified: true, hd: "properlypr.com" })).toString("base64url")}.y`;
    expect(decodeIdToken(token)).toEqual({ iss: "https://accounts.google.com", aud: "c", sub: "1", email: "hunza.k@properlypr.com", emailVerified: true, hd: "properlypr.com" });
    expect(decodeIdToken("garbage")).toBeNull();
  });
});

// --- Connecting (rule 2) -----------------------------------------------------------------

describe("connecting the shared mailbox", () => {
  it("recognises only its own return trips on the sign-in's callback", () => {
    expect(isGmailConnectCallback(new URL(`${BASE}/api/auth/callback/google?state=gmail.abc&code=1`))).toBe(true);
    expect(isGmailConnectCallback(new URL(`${BASE}/api/auth/callback/google?state=eyJhbGciOi&code=1`))).toBe(false);
    expect(isGmailConnectCallback(new URL(`${BASE}/api/auth/callback/credentials?state=gmail.abc`))).toBe(false);
  });

  it("nobody but hunza.k@properlypr.com may start it: other admins and reps get not_allowed, Google is never asked", () => {
    for (const user of [admin, sehar, eman]) {
      const calls = google.calls.length;
      expect(startGmailConnect(user, { returnTo: "/settings", baseUrl: BASE }, { client: google })).toEqual({
        ok: false,
        redirectTo: "/settings",
        result: "not_allowed",
      });
      expect(google.calls.length).toBe(calls);
    }
  });

  it("refuses an account other than hunza.k@properlypr.com, revokes its grant and stores nothing", async () => {
    await db().delete(sharedMailbox);
    const before = google.callsOf("revoke").length;
    for (const as of ["hunza@properlypr.com", "sehar@properlypr.com", "someone@gmail.com"]) {
      const outcome = await connect(hunza, { as });
      expect(outcome, as).toEqual({ redirectTo: "/organizations", result: "wrong_account" });
    }
    expect(google.callsOf("revoke").length - before).toBe(3);
    expect(google.grants.filter((g) => g.email !== SHARED_SENDER_EMAIL).every((g) => g.revoked)).toBe(true);
    expect(await mailboxRows()).toEqual([]);
  });

  it("refuses hunza.k's own address outside the Workspace, unverified, or for another OAuth client", async () => {
    await db().delete(sharedMailbox);
    expect((await connect(hunza, { hd: null })).result).toBe("wrong_account");
    expect((await connect(hunza, { hd: "gmail.com" })).result).toBe("wrong_account");
    expect((await connect(hunza, { verified: false })).result).toBe("wrong_account");
    expect((await connect(hunza, { aud: "someone-elses-client" })).result).toBe("failed");
    expect(await mailboxRows()).toEqual([]);
  });

  it("stores nothing without the send scope or a refresh token", async () => {
    await db().delete(sharedMailbox);
    expect((await connect(hunza, { dropScope: true })).result).toBe("no_send_scope");
    expect((await connect(hunza, { noRefresh: true })).result).toBe("no_refresh");
    expect(await mailboxRows()).toEqual([]);
  });

  it("stores one shared permission for hunza.k@properlypr.com, encrypted, says so live, and returns to the page", async () => {
    await db().delete(sharedMailbox);
    const { result: outcome, events } = await capture(() => connect(hunza));
    expect(outcome).toEqual({ redirectTo: "/organizations", result: "connected" });
    const rows = await mailboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ googleEmail: SHARED_SENDER_EMAIL, googleSub: `sub-${SHARED_SENDER_EMAIL}`, connectedById: hunza.id });
    expect(rows[0].scope.split(" ")).toContain(GMAIL_SEND_SCOPE);
    const grant = google.grants.at(-1)!;
    // Encrypted at rest: the refresh token isn't in the row, and decrypts only as the shared mailbox's.
    expect(JSON.stringify(rows[0])).not.toContain(grant.refreshToken);
    expect(decryptToken(rows[0].refreshTokenEnc, TOKEN_CONTEXT)).toBe(grant.refreshToken);
    expect(() => decryptToken(rows[0].refreshTokenEnc, hunza.id)).toThrow(TokenDecryptError);
    // The exchange used the sign-in's own redirect URI; Google was asked for hunza.k's account.
    expect(google.callsOf("exchangeCode").at(-1)!.args[0]).toEqual({ redirectUri: `${BASE}/api/auth/callback/google` });
    expect(events.filter((e) => e.type === "mailbox.changed")).toEqual([expect.objectContaining({ connected: true })]);
  });

  it("asks Google for hunza.k's own account, whoever's role it is (a rep account named hunza.k is accepted too)", async () => {
    const started = startGmailConnect(hunza, { returnTo: "/settings", baseUrl: BASE }, { client: google });
    if (!started.ok) throw new Error("didn't start");
    expect(new URL(started.url).searchParams.get("login_hint")).toBe(SHARED_SENDER_EMAIL);
    // The check is the address, never the role.
    expect((await connect({ ...hunza, role: "rep" })).result).toBe("connected");
  });

  it("connecting again replaces the one row (there is never a second), and the database refuses another address", async () => {
    await ensureConnected();
    expect((await connect(hunza)).result).toBe("connected");
    expect(await mailboxRows()).toHaveLength(1);
    const [row] = await mailboxRows();
    await expect(db().insert(sharedMailbox).values({ ...row, id: undefined })).rejects.toThrow();
    await expect(db().insert(sharedMailbox).values({ ...row, id: undefined, googleEmail: "sehar@properlypr.com" })).rejects.toThrow();
  });

  it("a refused attempt while connected leaves the working permission alone (hunza.k's own grant isn't revoked)", async () => {
    await ensureConnected();
    const [before] = await mailboxRows();
    const revokes = google.callsOf("revoke").length;
    expect((await connect(hunza, { hd: null })).result).toBe("wrong_account");
    expect(google.callsOf("revoke").length).toBe(revokes);
    expect(await mailboxRows()).toEqual([before]);
    expect((await connect(hunza, { as: "eman@properlypr.com" })).result).toBe("wrong_account");
    expect(await mailboxRows()).toEqual([before]);
  });

  it("says it failed, stores nothing and logs no parameters when saving the connection fails", async () => {
    await db().delete(sharedMailbox);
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
      const outcome = await connect(hunza, { database: broken });
      expect(outcome).toEqual({ redirectTo: "/organizations", result: "failed" });
      expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-ciphertext");
    } finally {
      logged.mockRestore();
    }
    expect(await mailboxRows()).toEqual([]);
  });

  it("refuses a trip it didn't start, another person's, a stale one, or one Google was refused", async () => {
    await db().delete(sharedMailbox);
    const started = startGmailConnect(hunza, { returnTo: "/today", baseUrl: BASE }, { client: google });
    if (!started.ok) throw new Error("didn't start");
    const state = new URL(started.url).searchParams.get("state")!;
    const code = () => google.consent(hunza.email);
    const finish = (input: { user?: User | null; sealed?: string; query: Record<string, string> }, now?: number) =>
      finishGmailConnect(
        { user: input.user === undefined ? hunza : input.user, sealed: input.sealed ?? started.cookie, query: new URLSearchParams(input.query) },
        { client: google, db: db(), ...(now ? { now: () => now } : {}) },
      );
    expect((await finish({ query: { state: "gmail.forged", code: code() } })).result).toBe("expired");
    expect((await finish({ sealed: "", query: { state, code: code() } })).result).toBe("expired");
    // Another CRM user (an admin) finishing hunza.k's trip in their own session.
    expect((await finish({ user: admin, query: { state, code: code() } })).result).toBe("expired");
    expect((await finish({ user: null, query: { state, code: code() } })).redirectTo).toBe("/sign-in");
    expect((await finish({ query: { state, code: code() } }, Date.now() + 11 * 60_000)).result).toBe("expired");
    expect((await finish({ query: { state, error: "access_denied" } })).result).toBe("denied");
    expect(await mailboxRows()).toEqual([]);
    // Defence in depth: a trip whose session's address is no longer hunza.k's.
    expect((await finish({ user: { ...hunza, email: "someone.else@properlypr.com" }, query: { state, code: code() } })).result).toBe("not_allowed");
    expect(await mailboxRows()).toEqual([]);
    // The real one still works.
    expect((await finish({ query: { state, code: code() } })).result).toBe("connected");
    expect(await mailboxRows()).toHaveLength(1);
  });

  it("says it isn't set up without the OAuth client or a public address", () => {
    expect(startGmailConnect(hunza, { returnTo: "/x", baseUrl: null }, { client: google })).toEqual({ ok: false, redirectTo: "/x", result: "not_configured" });
    expect(startGmailConnect(hunza, { returnTo: "/x", baseUrl: BASE }, { client: null })).toEqual({ ok: false, redirectTo: "/x", result: "not_configured" });
  });
});

// --- Sending (rules 1, 3, 4 and 5) -------------------------------------------------------

describe("sending an email", () => {
  beforeAll(ensureConnected);
  beforeEach(ensureConnected);

  it("a rep sends from Hunza Khan <hunza.k@properlypr.com> with the shared token, signed with Hunza's signature; the timeline names the rep, live", async () => {
    const { lead, name } = await makeLead({ repId: sehar.id, status: "email_requested" });
    const before = { ...(await db().select().from(leads).where(eq(leads.id, lead.id)))[0] };
    const { result, events } = await capture(() => sendLeadEmail(lead.id, draft));
    expect(result).toMatchObject({ subject: draft.subject, toEmail: lead.workingEmail, fromEmail: SHARED_SENDER_EMAIL });

    const message = google.sent.at(-1)!;
    // Sent with the shared mailbox's token (Gmail sends as the token's account).
    expect(message.account).toBe(SHARED_SENDER_EMAIL);
    expect(message.headers.from).toBe(SHARED_SENDER_FROM);
    // The rep's address and name are nowhere in the headers; no Reply-To.
    expect(message.headers["reply-to"]).toBeUndefined();
    expect(message.text).not.toContain(sehar.email);
    expect(Object.values(message.headers).join("\n")).not.toMatch(/sehar/i);
    // A non-ASCII name goes as an RFC 2047 word; decoded, it reads as typed.
    expect(message.headers.to).toBe(`Maria López <${lead.workingEmail}>`);
    expect(message.headers.subject).toBe(draft.subject);
    // Unit 3.23 (sender-identity.md 2): the email ends with Hunza's signature (no company phone set here).
    expect(message.body).toBe(`${draft.body}\n\nHunza Khan\nProperlyPR`);

    // Rule 4: the rep who sent it, when, the subject; Gmail's ids kept.
    const [row] = await sentRows(lead.id);
    expect(row).toMatchObject({ kind: "email_sent", changedById: sehar.id, source: "manual", fromStatus: "email_requested", toStatus: "email_requested" });
    expect(parseEmailSentNote(row.note)).toEqual({ subject: draft.subject, rest: `From ${SHARED_SENDER_EMAIL} to ${lead.workingEmail}` });
    const [stored] = await emailRows(lead.id);
    expect(stored).toMatchObject({ historyId: row.id, sentById: sehar.id, fromEmail: SHARED_SENDER_EMAIL, toEmail: lead.workingEmail, subject: draft.subject });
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
    expect((await mailboxRows())[0].lastSentAt).toBeInstanceOf(Date);
  });

  it("an admin and another rep send from the same shared mailbox, never their own; each is named on the timeline", async () => {
    for (const user of [admin, eman]) {
      session.user = user;
      const { lead } = await makeLead({ repId: user.role === "admin" ? sehar.id : eman.id });
      await sendLeadEmail(lead.id, draft);
      const message = google.sent.at(-1)!;
      expect(message.account).toBe(SHARED_SENDER_EMAIL);
      expect(message.headers.from).toBe(SHARED_SENDER_FROM);
      expect(message.text).not.toContain(user.email);
      expect((await sentRows(lead.id))[0].changedById).toBe(user.id);
      expect((await emailRows(lead.id))[0].sentById).toBe(user.id);
    }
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
    await db().update(sharedMailbox).set({ accessTokenExpiresAt: new Date(0) });
    // While the CRM fetches a fresh access token, someone marks the lead do not call.
    google.onRefresh = async () => {
      await db().update(leads).set({ doNotCall: true, status: "do_not_call" }).where(eq(leads.id, lead.id));
    };
    const sends = google.callsOf("sendMessage").length;
    await expect(sendLeadEmail(lead.id, draft)).rejects.toBeInstanceOf(DoNotCallError);
    expect(google.callsOf("sendMessage").length).toBe(sends);
    expect(await sentRows(lead.id)).toHaveLength(0);
  });

  it("while the shared mailbox isn't connected nobody can send (rule 3): the message says so, and Google is asked nothing", async () => {
    await db().delete(sharedMailbox);
    for (const user of [sehar, admin, hunza]) {
      session.user = user;
      const { lead } = await makeLead({ repId: user.id === sehar.id ? sehar.id : null });
      const calls = google.calls.length;
      const error = await sendLeadEmail(lead.id, draft).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(GmailNotConnectedError);
      expect(error?.message).toContain("hunza.k@properlypr.com is not connected");
      expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, refusal: "connect" });
      expect(google.calls.length).toBe(calls);
      const info = await getEmailComposeInfo(lead.id);
      expect(info).toMatchObject({ connected: false, canConnect: user.id === hunza.id, fromEmail: SHARED_SENDER_EMAIL });
    }
  });

  it("refreshes an expired access token, and sends", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    await db().update(sharedMailbox).set({ accessTokenExpiresAt: new Date(Date.now() + 30_000) });
    const refreshes = google.callsOf("refresh").length;
    await sendLeadEmail(lead.id, draft);
    expect(google.callsOf("refresh").length).toBe(refreshes + 1);
    expect(await emailRows(lead.id)).toHaveLength(1);
    expect(google.sent.at(-1)!.account).toBe(SHARED_SENDER_EMAIL);
  });

  it("tries once more with a fresh token when Gmail refuses the stored one", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.failNextSend(new GoogleApiError("unauthorized", "no", 401));
    await sendLeadEmail(lead.id, draft);
    expect(await emailRows(lead.id)).toHaveLength(1);
  });

  it("when Google no longer accepts the permission: it is forgotten, everyone is told it is not connected, nothing is sent", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.revokeAll(SHARED_SENDER_EMAIL);
    await db().update(sharedMailbox).set({ accessTokenExpiresAt: new Date(0) });
    const sends = google.callsOf("sendMessage").length;
    const { result, events } = await capture(() => sendLeadEmailAction(lead.id, draft));
    expect(result).toMatchObject({ ok: false, refusal: "reconnect", error: expect.stringContaining("hunza.k@properlypr.com is not connected") });
    expect(google.callsOf("sendMessage").length).toBe(sends);
    expect(await mailboxRows()).toEqual([]);
    expect(await sentRows(lead.id)).toHaveLength(0);
    expect(events.filter((e) => e.type === "mailbox.changed")).toEqual([expect.objectContaining({ connected: false })]);
    // Another rep (and an admin) now get "not connected" too, without Google being asked.
    for (const user of [eman, admin]) {
      session.user = user;
      const other = await makeLead({ repId: eman.id });
      const calls = google.calls.length;
      expect(await sendLeadEmailAction(other.lead.id, draft)).toMatchObject({ ok: false, refusal: "connect" });
      expect(google.calls.length).toBe(calls);
    }
  });

  it("when Gmail refuses the token twice inside the send: forgotten, nothing recorded", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    google.failNextSend(new GoogleApiError("unauthorized", "no", 401));
    google.failNextSend(new GoogleApiError("unauthorized", "no", 401));
    await expect(sendLeadEmail(lead.id, draft)).rejects.toBeInstanceOf(GmailReconnectError);
    expect(await mailboxRows()).toEqual([]);
    expect(await sentRows(lead.id)).toHaveLength(0);
    expect(await emailRows(lead.id)).toHaveLength(0);
  });

  it("forgetting without saying which permission failed deletes nothing", async () => {
    await ensureConnected();
    const rows = await mailboxRows();
    const { events } = await capture(() => forgetSharedMailbox(db(), null));
    expect(await mailboxRows()).toEqual(rows);
    expect(events.filter((e) => e.type === "mailbox.changed")).toEqual([]);
  });

  it("a send failing on the old permission while hunza.k connects again keeps the new connection, and the next send uses it", async () => {
    await ensureConnected();
    const [old] = await mailboxRows();
    const { lead } = await makeLead({ repId: sehar.id });
    // The old permission was removed at Google; while the send refreshes it, hunza.k connects again.
    google.revokeAll(SHARED_SENDER_EMAIL);
    await db().update(sharedMailbox).set({ accessTokenExpiresAt: new Date(0) });
    google.onRefresh = async () => {
      expect((await connect(hunza)).result).toBe("connected");
    };
    const { result, events } = await capture(() => sendLeadEmailAction(lead.id, draft));
    expect(result).toMatchObject({ ok: false, refusal: "reconnect" });
    const [renewed] = await mailboxRows();
    expect(renewed).toBeDefined();
    expect(renewed.id).not.toBe(old.id);
    // Nothing was forgotten, so nobody was told the mailbox is gone.
    expect(events.filter((e) => e.type === "mailbox.changed" && !e.connected)).toEqual([]);
    expect(await sentRows(lead.id)).toHaveLength(0);

    // The next send goes through the new connection and is marked on it.
    await sendLeadEmail(lead.id, draft);
    expect(await emailRows(lead.id)).toHaveLength(1);
    const [after] = await mailboxRows();
    expect(after.id).toBe(renewed.id);
    expect(after.lastSentAt).not.toBeNull();
  });

  it("a reconnect over the existing row gets a new id, so a send failing on the old permission can't forget it", async () => {
    await ensureConnected();
    const [old] = await mailboxRows();
    // hunza.k connects again while the old row is still there (the failing send hasn't deleted it yet).
    expect((await connect(hunza)).result).toBe("connected");
    const [renewed] = await mailboxRows();
    expect(renewed.id).not.toBe(old.id);
    expect(renewed.refreshTokenEnc).not.toBe(old.refreshTokenEnc);
    // The failed send now forgets the row it read: the new connection stays.
    await forgetSharedMailbox(db(), old.id);
    expect(await mailboxRows()).toEqual([renewed]);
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
    // A timeout may have sent: the person is told to check the shared mailbox's Sent folder.
    google.failNextSend(new GoogleApiError("timeout", "slow"));
    expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, error: expect.stringContaining(`Sent folder of ${SHARED_SENDER_EMAIL}`) });
  });

  it("refuses an empty draft before anything else", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const calls = google.calls.length;
    await expect(sendLeadEmail(lead.id, { subject: "", body: "x" })).rejects.toBeInstanceOf(InvalidInputError);
    expect(google.calls.length).toBe(calls);
  });

  it("the compose panel's info: From fixed to the shared sender, To fixed, connected, and the refusal it would get", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    expect(await getEmailComposeInfo(lead.id)).toEqual({
      leadId: lead.id,
      organizationName: expect.any(String),
      toName: "Maria López",
      toEmail: lead.workingEmail,
      // Unit 3.23 (sender-identity.md 1-2): From is Hunza Khan, and the panel shows the signature the email ends with.
      fromName: "Hunza Khan",
      fromEmail: "hunza.k@properlypr.com",
      signature: "Hunza Khan\nProperlyPR",
      connected: true,
      canConnect: false,
      blocked: null,
      // Unit 3.7a-2: no follow-up email step is open on this lead, so none is offered.
      stepOffer: null,
      // Unit 3.10 (several-contacts.md 3): Email picks a contact; this lead has none, so none is picked.
      contactId: null,
      contacts: [],
    });
    const { lead: dne } = await makeLead({ doNotEmail: true });
    expect((await getEmailComposeInfo(dne.id)).blocked).toBe(new DoNotEmailError().message);
  });
});

// --- Settings and disconnect (rules 2 and 3) ---------------------------------------------

describe("the shared mailbox on Settings, and disconnecting", () => {
  beforeEach(ensureConnected);

  it("everyone can read its state; only hunza.k may connect it; Settings → Users has no per-person Gmail state", async () => {
    for (const user of [sehar, admin]) {
      session.user = user;
      expect(await getSharedMailbox()).toMatchObject({ connected: true, email: SHARED_SENDER_EMAIL, from: SHARED_SENDER_FROM, canConnect: false });
    }
    session.user = hunza;
    expect((await getSharedMailbox()).canConnect).toBe(true);
    session.user = admin;
    const overview = await getUsersOverview();
    for (const row of overview.team) expect(Object.keys(row)).not.toContain("gmailConnectedAt");
  });

  it("nobody but hunza.k can disconnect it, admins included", async () => {
    for (const user of [admin, sehar]) {
      session.user = user;
      await expect(disconnectSharedMailbox({ client: google })).rejects.toBeInstanceOf(ForbiddenError);
      expect(await disconnectSharedMailboxAction()).toMatchObject({ ok: false, error: expect.stringContaining("Only hunza.k@properlypr.com") });
    }
    expect(await mailboxRows()).toHaveLength(1);
  });

  it("hunza.k disconnects: forgotten, revoked at Google, everyone told live, and every send then says not connected", async () => {
    session.user = hunza;
    const [row] = await mailboxRows();
    const refreshToken = decryptToken(row.refreshTokenEnc, TOKEN_CONTEXT);
    const { result, events } = await capture(() => disconnectSharedMailbox({ client: google }));
    expect(result).toEqual({ wasConnected: true, revoked: true });
    expect(await mailboxRows()).toEqual([]);
    expect(google.callsOf("revoke").at(-1)!.args).toEqual([refreshToken]);
    expect(google.grants.find((g) => g.refreshToken === refreshToken)!.revoked).toBe(true);
    expect(events.filter((e) => e.type === "mailbox.changed")).toEqual([expect.objectContaining({ connected: false })]);
    session.user = sehar;
    expect(await getSharedMailbox()).toMatchObject({ connected: false, connectedAt: null, lastSentAt: null });
    const { lead } = await makeLead({ repId: sehar.id });
    expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, refusal: "connect" });
  });

  it("a stored token is useless with the database alone (another server key can't read it)", async () => {
    const [row] = await mailboxRows();
    expect(() => decryptToken(row.refreshTokenEnc, TOKEN_CONTEXT, { AUTH_SECRET: "another-servers-secret" })).toThrow(TokenDecryptError);
  });

  it("a stored token this server can't read any more: forgotten, and nobody can send until hunza.k connects again", async () => {
    await db().update(sharedMailbox).set({ refreshTokenEnc: encryptToken("x", "another-context"), accessTokenExpiresAt: new Date(0) });
    const { lead } = await makeLead({ repId: sehar.id });
    expect(await sendLeadEmailAction(lead.id, draft)).toMatchObject({ ok: false, refusal: "reconnect", error: expect.stringContaining("is not connected") });
    expect(await mailboxRows()).toEqual([]);
  });
});

// --- The live event (rule 3: open compose panels learn at once) ---------------------------

describe("mailbox.changed", () => {
  it("reaches every viewer, rep or admin, and crosses server instances as it is", async () => {
    const event = { type: "mailbox.changed" as const, id: "m1", connected: false };
    for (const viewer of [{ id: sehar.id, role: "rep" as const }, { id: admin.id, role: "admin" as const }]) {
      expect(eventForViewer(event, viewer)).toEqual({ type: "mailbox.changed", id: "m1", connected: false });
    }
    const envelope = toEnvelope(event, "instance-a");
    const decoded = decodeEnvelope(encodeEnvelope(envelope));
    expect(decoded).toEqual({ v: 1, type: "mailbox.changed", id: "m1", origin: "instance-a", connected: false });
    expect(await rehydrateEvent(db(), decoded!)).toEqual(event);
    expect(decodeEnvelope(JSON.stringify({ ...envelope, connected: "yes" }))).toBeNull();
  });
});

// --- No mailto: anywhere -----------------------------------------------------------------

describe("rule 1 of email.md: no mailto: links", () => {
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
