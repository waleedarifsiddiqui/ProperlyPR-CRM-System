import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { ALLOWED_EMAIL_DOMAIN, gmailConnections } from "@/db/schema";
import {
  GMAIL_SEND_SCOPE,
  safeReturnPath,
  type GmailConnectionView,
  type GmailConnectResult,
} from "@/lib/email";
import { requireUser, type CurrentUser } from "./auth";
import {
  currentGoogleClient,
  decodeIdToken,
  GoogleApiError,
  isFromGoogleFor,
  type GoogleClient,
} from "./google-api";
import type { Tx } from "./leads";
import { decryptToken, encryptToken, TokenDecryptError } from "./token-crypto";

/**
 * A rep's permission for the CRM to send email from their own Google
 * Workspace mailbox (unit 2.10; docs/done/email.md rules 2 and 5).
 *
 * The sign-in itself is unchanged (Auth.js, Google, `openid email profile`,
 * no stored tokens). The first time someone sends, the compose panel sends
 * the browser to `/api/gmail/connect`, which asks Google for one more scope,
 * `gmail.send`, with incremental authorization (`include_granted_scopes`),
 * `access_type=offline` (a refresh token) and PKCE; Google shows its consent
 * screen once. Google returns to the sign-in's own redirect URI
 * (`/api/auth/callback/google`, so nothing new is registered in Google
 * Cloud); the `state` starts with `gmail.`, which Auth.js never uses, and the
 * route hands those return trips to `finishGmailConnect` here. The browser then
 * goes back to the page it left, with the result in a short-lived cookie
 * (`GMAIL_RESULT_COOKIE`) for the compose panel to show.
 *
 * The return trip is checked against a short-lived, encrypted, httpOnly
 * cookie set when the trip started (state, PKCE verifier, who started it,
 * where to return), and against the session: the same person must still be
 * signed in. Then the code is exchanged and the ID token Google returns with
 * it must name the very address the person signs in with, verified, in the
 * properlypr.com Workspace (rule 2: "the sending account is always the one
 * the rep signed in with"). Another account's tokens are revoked at once and
 * nothing is stored. Without the `gmail.send` scope or a refresh token,
 * nothing is stored either.
 *
 * The refresh token (and the current access token) are stored encrypted in
 * `gmail_connections` (src/server/token-crypto.ts), never in the session
 * cookie, never logged, never sent to a browser. The CRM never sees the
 * person's password: Google asks for it, on Google's own page.
 *
 * Disconnect deletes the row, then revokes the permission at Google.
 */

export const GMAIL_CALLBACK_PATH = "/api/auth/callback/google";
/** The cookie that carries a connect trip from start to return (encrypted, httpOnly). */
export const GMAIL_CONNECT_COOKIE = "ppcrm.gmail-connect";
export const GMAIL_CONNECT_MAX_AGE_S = 600;
const STATE_PREFIX = "gmail.";
const SEALED_CONTEXT = "gmail-connect";
/** Refresh a little early, so a token doesn't expire on its way to Gmail. */
const EXPIRY_MARGIN_MS = 60_000;

/** What the CRM asks Google for: who it is (to check the account) and sending. Nothing else. */
export const GMAIL_CONNECT_SCOPES = ["openid", "email", GMAIL_SEND_SCOPE];

/** No permission yet: the person connects first. */
export class GmailNotConnectedError extends Error {
  constructor(message = "Connect your Google Workspace mailbox to send. Google asks you once.") {
    super(message);
    this.name = "GmailNotConnectedError";
  }
}

/** The stored permission stopped working (revoked, expired, unreadable): connect again. */
export class GmailReconnectError extends Error {
  constructor(message = "Google no longer lets the CRM send from your Gmail (the permission was removed or expired). Connect again to send.") {
    super(message);
    this.name = "GmailReconnectError";
  }
}

interface PendingConnect {
  v: 1;
  state: string;
  verifier: string;
  userId: string;
  redirectUri: string;
  returnTo: string;
  /** Milliseconds since the epoch. */
  at: number;
}

interface Deps {
  client?: GoogleClient | null;
  now?: () => number;
}

/** Whether a request to the sign-in's callback is this unit's return trip (its `state` is ours). */
export function isGmailConnectCallback(url: URL): boolean {
  return url.pathname === GMAIL_CALLBACK_PATH && (url.searchParams.get("state") ?? "").startsWith(STATE_PREFIX);
}

/**
 * Starts the trip to Google for `user` (approved; the route checks). Returns
 * Google's address and the sealed cookie value to set, or the page to return
 * to with a reason when it can't start.
 */
export function startGmailConnect(
  user: CurrentUser,
  options: { returnTo: unknown; baseUrl: string | null },
  deps: Deps = {},
): { ok: true; url: string; cookie: string } | { ok: false; redirectTo: string; result: GmailConnectResult } {
  const returnTo = safeReturnPath(options.returnTo);
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client || !options.baseUrl) return { ok: false, redirectTo: returnTo, result: "not_configured" };
  const state = `${STATE_PREFIX}${randomBytes(24).toString("base64url")}`;
  const verifier = randomBytes(48).toString("base64url");
  const redirectUri = `${options.baseUrl.replace(/\/+$/, "")}${GMAIL_CALLBACK_PATH}`;
  const pending: PendingConnect = {
    v: 1,
    state,
    verifier,
    userId: user.id,
    redirectUri,
    returnTo,
    at: (deps.now ?? Date.now)(),
  };
  let cookie: string;
  try {
    cookie = encryptToken(JSON.stringify(pending), SEALED_CONTEXT);
  } catch {
    return { ok: false, redirectTo: returnTo, result: "not_configured" };
  }
  const url = client.authorizeUrl({
    state,
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    redirectUri,
    loginHint: user.email,
    scopes: GMAIL_CONNECT_SCOPES,
    hostedDomain: ALLOWED_EMAIL_DOMAIN,
  });
  return { ok: true, url, cookie };
}

function unseal(sealed: string | undefined): PendingConnect | null {
  if (!sealed) return null;
  try {
    const value = JSON.parse(decryptToken(sealed, SEALED_CONTEXT)) as PendingConnect;
    if (value?.v !== 1 || typeof value.state !== "string" || typeof value.verifier !== "string") return null;
    return value;
  } catch {
    return null;
  }
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function revokeQuietly(client: GoogleClient, token: string | null) {
  if (!token) return;
  try {
    await client.revoke(token);
  } catch (error) {
    console.warn("Gmail connect: revoking a refused grant failed", error instanceof GoogleApiError ? error.kind : "error");
  }
}

/**
 * Google's return trip (see the module comment). `user` is the session's
 * approved user, or null. Returns where to send the browser (the page the
 * trip started from, or /sign-in) and the result to tell it.
 */
export async function finishGmailConnect(
  input: { user: CurrentUser | null; sealed: string | undefined; query: URLSearchParams },
  deps: Deps & { db?: Database } = {},
): Promise<{ redirectTo: string; result: GmailConnectResult | "signed_out" }> {
  const { user, query } = input;
  const pending = unseal(input.sealed);
  const now = (deps.now ?? Date.now)();
  if (!user) return { redirectTo: "/sign-in", result: "signed_out" };
  const back = (result: GmailConnectResult) => ({
    redirectTo: pending?.returnTo ?? "/today",
    result,
  });
  if (
    !pending ||
    pending.userId !== user.id ||
    now - pending.at > GMAIL_CONNECT_MAX_AGE_S * 1000 ||
    now < pending.at - 60_000 ||
    !sameText(query.get("state") ?? "", pending.state)
  ) {
    return back("expired");
  }
  if (query.get("error")) return back(query.get("error") === "access_denied" ? "denied" : "failed");
  const code = query.get("code");
  if (!code) return back("failed");
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return back("not_configured");

  let grant;
  try {
    grant = await client.exchangeCode({ code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier });
  } catch (error) {
    console.warn("Gmail connect: the code exchange failed", error instanceof GoogleApiError ? error.kind : "error");
    return back("failed");
  }

  // Rule 2: only the account the person signed in with, verified, in the properlypr.com Workspace.
  const claims = decodeIdToken(grant.idToken);
  if (!claims || !isFromGoogleFor(claims, client.clientId)) {
    await revokeQuietly(client, grant.refreshToken ?? grant.accessToken);
    return back("failed");
  }
  if (claims.email !== user.email.toLowerCase() || !claims.emailVerified || claims.hd !== ALLOWED_EMAIL_DOMAIN || !claims.sub) {
    // Revoking ends that account's whole grant to the CRM. When it is a colleague who has
    // connected their own Gmail, that would break their sending too; nothing is stored either way.
    if (!(await isConnectedAccount(claims.email, deps.db))) {
      await revokeQuietly(client, grant.refreshToken ?? grant.accessToken);
    }
    return back("wrong_account");
  }
  const scopes = grant.scope.split(/\s+/);
  if (!scopes.includes(GMAIL_SEND_SCOPE)) return back("no_send_scope");
  if (!grant.refreshToken) return back("no_refresh");

  const db = deps.db ?? (await getDb());
  const at = new Date(now);
  const values = {
    googleEmail: claims.email,
    googleSub: claims.sub,
    scope: grant.scope,
    refreshTokenEnc: encryptToken(grant.refreshToken, user.id),
    accessTokenEnc: encryptToken(grant.accessToken, user.id),
    accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
    connectedAt: at,
    updatedAt: at,
  };
  try {
    await db
      .insert(gmailConnections)
      .values({ userId: user.id, ...values })
      .onConflictDoUpdate({ target: gmailConnections.userId, set: values });
  } catch (error) {
    // Only the error's name: a database error's message can carry the query's parameters.
    console.error("Gmail connect: saving the connection failed", error instanceof Error ? error.name : "error");
    return back("failed");
  }
  return back("connected");
}

/** Whether a CRM user has connected this Google address (lowercase) for sending. */
async function isConnectedAccount(email: string | null | undefined, database?: Database): Promise<boolean> {
  if (!email) return false;
  try {
    const db = database ?? (await getDb());
    const [row] = await db
      .select({ id: gmailConnections.id })
      .from(gmailConnections)
      .where(eq(gmailConnections.googleEmail, email.toLowerCase()))
      .limit(1);
    return Boolean(row);
  } catch {
    // Can't tell: leave the grant alone rather than risk a colleague's.
    return true;
  }
}

/** The person's own connection, for Settings and the compose panel. */
export async function getMyGmailConnection(): Promise<GmailConnectionView> {
  const user = await requireUser();
  const db = await getDb();
  const [row] = await db
    .select({ connectedAt: gmailConnections.connectedAt, lastSentAt: gmailConnections.lastSentAt })
    .from(gmailConnections)
    .where(eq(gmailConnections.userId, user.id))
    .limit(1);
  return {
    connected: Boolean(row),
    email: user.email,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    lastSentAt: row?.lastSentAt?.toISOString() ?? null,
  };
}

/** Whether `userId` has a stored permission (no Google call). */
export async function hasGmailConnection(db: Database, userId: string): Promise<boolean> {
  const [row] = await db.select({ id: gmailConnections.id }).from(gmailConnections).where(eq(gmailConnections.userId, userId)).limit(1);
  return Boolean(row);
}

/**
 * Disconnect: deletes the stored permission, then revokes it at Google
 * (best effort: if Google can't be reached, the CRM has forgotten the token
 * anyway, and the person can remove the CRM at myaccount.google.com/permissions).
 */
export async function disconnectGmail(deps: Deps = {}): Promise<{ wasConnected: boolean; revoked: boolean }> {
  const user = await requireUser();
  const db = await getDb();
  const [row] = await db.delete(gmailConnections).where(eq(gmailConnections.userId, user.id)).returning();
  if (!row) return { wasConnected: false, revoked: true };
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return { wasConnected: true, revoked: false };
  try {
    await client.revoke(decryptToken(row.refreshTokenEnc, user.id));
    return { wasConnected: true, revoked: true };
  } catch (error) {
    console.warn(
      "Gmail disconnect: the token was deleted but Google didn't confirm the revoke",
      error instanceof GoogleApiError ? error.kind : error instanceof TokenDecryptError ? "unreadable" : "error",
    );
    return { wasConnected: true, revoked: false };
  }
}

/**
 * An access token for sending as `userId`: the stored one while it is good
 * for another minute, else a fresh one from the refresh token (saved,
 * encrypted). `force` skips the stored one (Gmail just refused it).
 * Throws GmailNotConnectedError when there is no permission, and
 * GmailReconnectError (after deleting the row) when Google no longer accepts
 * it, it lost the send scope, or it can't be read with this server's key.
 * Other Google failures come through as GoogleApiError.
 */
export async function gmailAccessToken(
  db: Database | Tx,
  userId: string,
  client: GoogleClient,
  { force = false, now = Date.now() }: { force?: boolean; now?: number } = {},
): Promise<string> {
  const [row] = await db.select().from(gmailConnections).where(eq(gmailConnections.userId, userId)).limit(1);
  if (!row) throw new GmailNotConnectedError();
  if (!force && row.accessTokenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS > now) {
    try {
      return decryptToken(row.accessTokenEnc, userId);
    } catch {
      // Unreadable: get a fresh one below.
    }
  }
  const forget = async () => {
    await db.delete(gmailConnections).where(eq(gmailConnections.id, row.id));
  };
  let refreshToken: string;
  try {
    refreshToken = decryptToken(row.refreshTokenEnc, userId);
  } catch {
    await forget();
    throw new GmailReconnectError("The CRM can't read your stored Google permission any more (the server's key changed). Connect again to send.");
  }
  let grant;
  try {
    grant = await client.refresh(refreshToken);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "invalid_grant") {
      await forget();
      throw new GmailReconnectError();
    }
    throw error;
  }
  if (grant.scope && !grant.scope.split(/\s+/).includes(GMAIL_SEND_SCOPE)) {
    await forget();
    throw new GmailReconnectError("Your Google permission no longer includes sending email. Connect again to send.");
  }
  await db
    .update(gmailConnections)
    .set({
      accessTokenEnc: encryptToken(grant.accessToken, userId),
      accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
      ...(grant.refreshToken ? { refreshTokenEnc: encryptToken(grant.refreshToken, userId) } : {}),
      ...(grant.scope ? { scope: grant.scope } : {}),
      updatedAt: new Date(now),
    })
    .where(eq(gmailConnections.id, row.id));
  return grant.accessToken;
}

/** Deletes `userId`'s stored permission (Gmail refused it for good). */
export async function forgetGmailConnection(db: Database, userId: string): Promise<void> {
  await db.delete(gmailConnections).where(eq(gmailConnections.userId, userId));
}

/** Who has connected, for Settings → Users (admins): user id → when connected and last sent. */
export async function gmailConnectionsByUser(db: Database): Promise<Map<string, { connectedAt: Date; lastSentAt: Date | null }>> {
  const rows = await db
    .select({ userId: gmailConnections.userId, connectedAt: gmailConnections.connectedAt, lastSentAt: gmailConnections.lastSentAt })
    .from(gmailConnections);
  return new Map(rows.map((r) => [r.userId, { connectedAt: r.connectedAt, lastSentAt: r.lastSentAt }]));
}
