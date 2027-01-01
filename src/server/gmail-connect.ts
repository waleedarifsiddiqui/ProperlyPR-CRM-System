import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { ALLOWED_EMAIL_DOMAIN, sharedMailbox } from "@/db/schema";
import {
  GMAIL_READ_SCOPE,
  GMAIL_SEND_SCOPE,
  hasScope,
  NOT_CONNECTED_MESSAGE,
  safeReturnPath,
  type GmailConnectResult,
  type SharedMailboxView,
} from "@/lib/email";
import { loadInboxReadView } from "./mailbox-sync";
import {
  isSharedSenderPerson,
  SHARED_SENDER_EMAIL,
  SHARED_SENDER_FROM,
  SHARED_SENDER_NOT_CONNECTED,
  SHARED_SENDER_WHO_CONNECTS,
} from "@/lib/shared-sender";
import { requireUser, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { ForbiddenError } from "./errors";
import { publishMailboxChanged } from "./events";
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
 * The CRM's one shared Gmail permission (unit 2.15; docs/done/shared-sender.md
 * rules 2 and 3), for hunza.k@properlypr.com only (`SHARED_SENDER_EMAIL`).
 * Every email the CRM sends, whoever writes it, goes out with it. It replaces
 * unit 2.10's per-rep connections (migration 0025 dropped them).
 *
 * The sign-in itself is unchanged (Auth.js, Google, `openid email profile`,
 * no stored tokens). Someone signed in to the CRM as hunza.k@properlypr.com
 * presses "Connect" on Settings (or in the compose panel), which sends the
 * browser to `/api/gmail/connect`; that asks Google for `gmail.send` and
 * (unit 5.4) `gmail.readonly`, with incremental authorization (`include_granted_scopes`),
 * `access_type=offline` (a refresh token) and PKCE; Google shows its consent
 * screen. Google returns to the sign-in's own redirect URI
 * (`/api/auth/callback/google`, so nothing new is registered in Google
 * Cloud); the `state` starts with `gmail.`, which Auth.js never uses, and the
 * route hands those return trips to `finishGmailConnect` here. The browser then
 * goes back to the page it left, with the result in a short-lived cookie
 * (`GMAIL_RESULT_COOKIE`).
 *
 * Who may connect: only a CRM user whose own address is
 * hunza.k@properlypr.com (checked when the trip starts and again when it
 * returns; anyone else gets `not_allowed` and nothing happens). The return
 * trip is checked against a short-lived, encrypted, httpOnly cookie set when
 * the trip started (state, PKCE verifier, who started it, where to return)
 * and against the session: the same person must still be signed in. Then the
 * code is exchanged and the ID token Google returns with it must name exactly
 * hunza.k@properlypr.com, verified, in the properlypr.com Workspace. Any other
 * Google account is refused (`wrong_account`), its grant revoked at once, and
 * nothing is stored. Without the `gmail.send` scope or a refresh token,
 * nothing is stored either. Without `gmail.readonly` (unticked on Google's
 * screen) the connection is stored and sends, but the inbox isn't read
 * (`connected_no_read`; Settings says reading needs a reconnect).
 *
 * The refresh token (and the current access token) are stored encrypted in
 * `shared_mailbox` (src/server/token-crypto.ts, bound to `TOKEN_CONTEXT`),
 * never in the session cookie, never logged, never sent to a browser. The
 * CRM never sees the password: Google asks for it, on Google's own page.
 *
 * When Google no longer accepts the permission (revoked, expired, the scope
 * removed) or the stored token can't be read, the row is deleted, and every
 * sender is told "hunza.k@properlypr.com is not connected" (rule 3) until
 * hunza.k connects again. Connecting, disconnecting and forgetting publish
 * `mailbox.changed`, so open compose panels and Settings update at once.
 *
 * Disconnect (hunza.k only) deletes the row, then revokes the permission at Google.
 */

export const GMAIL_CALLBACK_PATH = "/api/auth/callback/google";
/** The cookie that carries a connect trip from start to return (encrypted, httpOnly). */
export const GMAIL_CONNECT_COOKIE = "ppcrm.gmail-connect";
export const GMAIL_CONNECT_MAX_AGE_S = 600;
const STATE_PREFIX = "gmail.";
const SEALED_CONTEXT = "gmail-connect";
/**
 * The additional data the shared mailbox's tokens are encrypted with: a
 * token encrypted for anything else (unit 2.10's per-user rows, the trip
 * cookie) doesn't decrypt as the shared mailbox's.
 */
export const TOKEN_CONTEXT = `shared-mailbox:${SHARED_SENDER_EMAIL}`;
/** Refresh a little early, so a token doesn't expire on its way to Gmail. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * What the CRM asks Google for: who it is (to check the account), sending,
 * and (unit 5.4, docs/done/email-replies.md rule 1) reading, on the same one
 * connection. Read only: nothing in the mailbox can be changed with these.
 */
export const GMAIL_CONNECT_SCOPES = ["openid", "email", GMAIL_SEND_SCOPE, GMAIL_READ_SCOPE];

/** The shared mailbox isn't connected: nobody can send (rule 3). */
export class GmailNotConnectedError extends Error {
  constructor(message = NOT_CONNECTED_MESSAGE) {
    super(message);
    this.name = "GmailNotConnectedError";
  }
}

/**
 * The shared permission stopped working (revoked, expired, unreadable): it is
 * forgotten and nobody can send until hunza.k connects again. `mailboxId` is
 * the row whose token failed, so a row connected again meanwhile isn't the one deleted.
 */
export class GmailReconnectError extends Error {
  constructor(
    message = `Google no longer lets the CRM send from ${SHARED_SENDER_EMAIL} (the permission was removed or expired), so ${SHARED_SENDER_NOT_CONNECTED}. ${SHARED_SENDER_WHO_CONNECTS}`,
    readonly mailboxId: string | null = null,
  ) {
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
 * Starts the trip to Google for `user` (approved; the route checks). Only
 * the person who signs in with hunza.k@properlypr.com, as their primary or an
 * extra sign-in email (unit 3.31), may (`not_allowed` otherwise).
 * Returns Google's address and the sealed cookie value to set, or the page
 * to return to with a reason when it can't start.
 */
export function startGmailConnect(
  user: CurrentUser,
  options: { returnTo: unknown; baseUrl: string | null },
  deps: Deps = {},
): { ok: true; url: string; cookie: string } | { ok: false; redirectTo: string; result: GmailConnectResult } {
  const returnTo = safeReturnPath(options.returnTo);
  if (!isSharedSenderPerson(user)) return { ok: false, redirectTo: returnTo, result: "not_allowed" };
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
    loginHint: SHARED_SENDER_EMAIL,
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
  // Again on the way back: only someone signed in as the shared mailbox's own account.
  if (!isSharedSenderPerson(user)) return back("not_allowed");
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

  // Rule 2: exactly hunza.k@properlypr.com, verified, in the properlypr.com Workspace; nothing else is stored.
  const claims = decodeIdToken(grant.idToken);
  if (!claims || !isFromGoogleFor(claims, client.clientId)) {
    await revokeQuietly(client, grant.refreshToken ?? grant.accessToken);
    return back("failed");
  }
  if (claims.email !== SHARED_SENDER_EMAIL || !claims.emailVerified || claims.hd !== ALLOWED_EMAIL_DOMAIN || !claims.sub) {
    // Revoking ends that account's whole grant to the CRM. When it is the shared mailbox itself (the
    // address matched but another check failed) and it is connected, that would stop everyone sending.
    if (!(claims.email === SHARED_SENDER_EMAIL && (await isConnected(deps.db)))) {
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
    // A new id for every connect, also when it replaces the row: a send that failed on the old
    // permission forgets only the row it read (`forgetSharedMailbox`), never this new connection.
    id: randomUUID(),
    googleSub: claims.sub,
    scope: grant.scope,
    refreshTokenEnc: encryptToken(grant.refreshToken, TOKEN_CONTEXT),
    accessTokenEnc: encryptToken(grant.accessToken, TOKEN_CONTEXT),
    accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
    connectedAt: at,
    connectedById: user.id,
    lastSentAt: null,
    updatedAt: at,
  };
  try {
    await db.transaction(async (tx) => {
      await tx
        .insert(sharedMailbox)
        .values({ googleEmail: SHARED_SENDER_EMAIL, ...values })
        .onConflictDoUpdate({ target: sharedMailbox.googleEmail, set: values });
      // Unit 6.3: who connected it and with which permissions; never the tokens.
      await audit(tx, {
        actor: user,
        action: "settings.mailbox_connected",
        target: { type: "settings", id: "shared_mailbox", label: `Shared mailbox (${SHARED_SENDER_EMAIL})` },
        after: { googleEmail: SHARED_SENDER_EMAIL, scope: grant.scope, connectedAt: at },
      });
    });
  } catch (error) {
    // Only the error's name: a database error's message can carry the query's parameters.
    console.error("Gmail connect: saving the connection failed", error instanceof Error ? error.name : "error");
    return back("failed");
  }
  publishMailboxChanged({ connected: true });
  // Unit 5.4 (rule 1): without the read permission it still sends; Settings says reading needs a reconnect.
  return back(hasScope(grant.scope, GMAIL_READ_SCOPE) ? "connected" : "connected_no_read");
}

/** Whether the shared mailbox is connected. Can't tell: says it is (leave the grant alone rather than risk it). */
async function isConnected(database?: Database): Promise<boolean> {
  try {
    return await hasSharedMailbox(database ?? (await getDb()));
  } catch {
    return true;
  }
}

/** The shared mailbox as Settings shows it, to everyone; `canConnect` only for hunza.k. */
export async function getSharedMailbox(): Promise<SharedMailboxView> {
  const user = await requireUser();
  const db = await getDb();
  const [row] = await db
    .select({ connectedAt: sharedMailbox.connectedAt, lastSentAt: sharedMailbox.lastSentAt })
    .from(sharedMailbox)
    .limit(1);
  return {
    connected: Boolean(row),
    email: SHARED_SENDER_EMAIL,
    from: SHARED_SENDER_FROM,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    lastSentAt: row?.lastSentAt?.toISOString() ?? null,
    canConnect: isSharedSenderPerson(user),
    reading: await loadInboxReadView(db, { configured: currentGoogleClient() !== null }),
  };
}

/** Whether the shared mailbox is connected (a stored permission; no Google call). */
export async function hasSharedMailbox(db: Database | Tx): Promise<boolean> {
  const [row] = await db.select({ id: sharedMailbox.id }).from(sharedMailbox).limit(1);
  return Boolean(row);
}

/**
 * Disconnect (hunza.k only): deletes the stored permission, then revokes it
 * at Google (best effort: if Google can't be reached, the CRM has forgotten
 * the token anyway, and hunza.k can remove the CRM at
 * myaccount.google.com/permissions). Nobody can send afterwards.
 */
export async function disconnectSharedMailbox(deps: Deps = {}): Promise<{ wasConnected: boolean; revoked: boolean }> {
  const user = await requireUser();
  if (!isSharedSenderPerson(user)) throw new ForbiddenError(`Only ${SHARED_SENDER_EMAIL} can disconnect the CRM's mailbox.`);
  const db = await getDb();
  const row = await db.transaction(async (tx) => {
    const [gone] = await tx.delete(sharedMailbox).returning();
    // Unit 6.3: a permanent delete keeps the row as `before`, without its tokens (dropped by name).
    if (gone) {
      await audit(tx, {
        actor: user,
        action: "settings.mailbox_disconnected",
        target: { type: "settings", id: "shared_mailbox", label: `Shared mailbox (${SHARED_SENDER_EMAIL})` },
        before: { googleEmail: gone.googleEmail, scope: gone.scope, connectedAt: gone.connectedAt, connectedById: gone.connectedById, lastSentAt: gone.lastSentAt },
      });
    }
    return gone;
  });
  if (!row) return { wasConnected: false, revoked: true };
  publishMailboxChanged({ connected: false });
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return { wasConnected: true, revoked: false };
  try {
    await client.revoke(decryptToken(row.refreshTokenEnc, TOKEN_CONTEXT));
    return { wasConnected: true, revoked: true };
  } catch (error) {
    console.warn(
      "Gmail disconnect: the token was deleted but Google didn't confirm the revoke",
      error instanceof GoogleApiError ? error.kind : error instanceof TokenDecryptError ? "unreadable" : "error",
    );
    return { wasConnected: true, revoked: false };
  }
}

/** An access token for sending, and the shared mailbox's row it came from. */
export interface SharedAccess {
  token: string;
  mailboxId: string;
}

/**
 * An access token for sending from the shared mailbox: the stored one while
 * it is good for another minute, else a fresh one from the refresh token
 * (saved, encrypted). `force` skips the stored one (Gmail just refused it).
 * Throws GmailNotConnectedError when there is no permission, and
 * GmailReconnectError (naming the row; the caller forgets it, see
 * `forgetSharedMailbox`) when Google no longer accepts it, it lost the send
 * scope, or it can't be read with this server's key. Other Google failures
 * come through as GoogleApiError.
 */
export async function sharedAccessToken(
  db: Database | Tx,
  client: GoogleClient,
  { force = false, now = Date.now() }: { force?: boolean; now?: number } = {},
): Promise<SharedAccess> {
  const [row] = await db.select().from(sharedMailbox).limit(1);
  if (!row) throw new GmailNotConnectedError();
  if (!force && row.accessTokenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS > now) {
    try {
      return { token: decryptToken(row.accessTokenEnc, TOKEN_CONTEXT), mailboxId: row.id };
    } catch {
      // Unreadable: get a fresh one below.
    }
  }
  let refreshToken: string;
  try {
    refreshToken = decryptToken(row.refreshTokenEnc, TOKEN_CONTEXT);
  } catch {
    throw new GmailReconnectError(
      `The CRM can't read the stored permission for ${SHARED_SENDER_EMAIL} any more (the server's key changed), so ${SHARED_SENDER_NOT_CONNECTED}. ${SHARED_SENDER_WHO_CONNECTS}`,
      row.id,
    );
  }
  let grant;
  try {
    grant = await client.refresh(refreshToken);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "invalid_grant") throw new GmailReconnectError(undefined, row.id);
    throw error;
  }
  if (grant.scope && !grant.scope.split(/\s+/).includes(GMAIL_SEND_SCOPE)) {
    throw new GmailReconnectError(
      `The permission for ${SHARED_SENDER_EMAIL} no longer includes sending email, so ${SHARED_SENDER_NOT_CONNECTED}. ${SHARED_SENDER_WHO_CONNECTS}`,
      row.id,
    );
  }
  await db
    .update(sharedMailbox)
    .set({
      accessTokenEnc: encryptToken(grant.accessToken, TOKEN_CONTEXT),
      accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
      ...(grant.refreshToken ? { refreshTokenEnc: encryptToken(grant.refreshToken, TOKEN_CONTEXT) } : {}),
      ...(grant.scope ? { scope: grant.scope } : {}),
      updatedAt: new Date(now),
    })
    .where(eq(sharedMailbox.id, row.id));
  return { token: grant.accessToken, mailboxId: row.id };
}

/**
 * Deletes the shared permission Google refused for good (outside any
 * transaction, so it sticks), and tells every screen nobody can send. Only
 * the row named by `mailboxId`, the one the refused token came from: one
 * connected again meanwhile has a new id and stays. Without an id nothing is
 * deleted, so an error that doesn't say which permission failed can never
 * take away a newer connection.
 */
export async function forgetSharedMailbox(db: Database, mailboxId: string | null): Promise<void> {
  if (!mailboxId) return;
  const deleted = await db.transaction(async (tx) => {
    const gone = await tx
      .delete(sharedMailbox)
      .where(eq(sharedMailbox.id, mailboxId))
      .returning({ id: sharedMailbox.id, googleEmail: sharedMailbox.googleEmail, scope: sharedMailbox.scope, connectedAt: sharedMailbox.connectedAt });
    // Unit 6.3: the CRM forgot a permission Google refused (no person did it).
    for (const g of gone) {
      await audit(tx, {
        actor: { system: "mailbox" },
        action: "settings.mailbox_disconnected",
        target: { type: "settings", id: "shared_mailbox", label: `Shared mailbox (${SHARED_SENDER_EMAIL})` },
        before: { googleEmail: g.googleEmail, scope: g.scope, connectedAt: g.connectedAt },
        details: { reason: "Google no longer accepts the permission" },
      });
    }
    return gone;
  });
  if (deleted.length) publishMailboxChanged({ connected: false });
}

/** Records the time of the latest email sent through the shared mailbox (Settings shows it). */
export async function markSharedMailboxUsed(tx: Tx, mailboxId: string, at: Date): Promise<void> {
  await tx.update(sharedMailbox).set({ lastSentAt: at, updatedAt: at }).where(eq(sharedMailbox.id, mailboxId));
}
