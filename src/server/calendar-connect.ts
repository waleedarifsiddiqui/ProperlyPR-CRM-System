import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { ALLOWED_EMAIL_DOMAIN, calendarConnections } from "@/db/schema";
import { safeReturnPath } from "@/lib/email";
import {
  CALENDAR_SCOPES,
  hasCalendarScopes,
  type CalendarConnectionView,
  type CalendarConnectResult,
} from "@/lib/meetings";
import { isSharedSenderAccount } from "@/lib/shared-sender";
import { isOneOfTheirEmails } from "@/lib/user-emails";
import { requireUser, type CurrentUser } from "./auth";
import { NotConfiguredError } from "./errors";
import { GMAIL_CALLBACK_PATH } from "./gmail-connect";
import { currentGoogleClient, decodeIdToken, GoogleApiError, isFromGoogleFor, type GoogleClient } from "./google-api";
import { currentCalendarClient, type CalendarClient } from "./google-calendar";
import type { Tx } from "./leads";
import { decryptToken, encryptToken, TokenDecryptError } from "./token-crypto";

/**
 * Each person's own Google Calendar connection (unit 5.6; done rule
 * docs/done/meetings.md 1). Modelled on the shared mailbox's connect trip
 * (src/server/gmail-connect.ts), but per person and separate from it:
 *
 * - Settings → "Your Google Calendar" → Connect sends the browser to
 *   `/api/calendar/connect`, which asks Google for the Calendar scopes
 *   (`CALENDAR_SCOPES`: `calendar.events` to add, move and cancel events,
 *   `calendar.events.freebusy` for the free/busy times) with incremental
 *   authorization (`include_granted_scopes`), `access_type=offline` and PKCE,
 *   on top of the existing Google sign-in. Google returns to the sign-in's own
 *   redirect URI with a `calendar.` state; the auth route hands that here.
 * - Anyone approved may connect their own calendar, reps and admins. The ID
 *   token must name one of the person's own CRM sign-in emails (the primary
 *   or, since unit 3.31, an extra one; verified, in the properlypr.com
 *   Workspace), so nobody connects someone else's calendar.
 * - Stored nothing, and said so on Settings, when: Google was refused
 *   (`denied`), a Calendar scope wasn't given (`no_scope`), there's no
 *   refresh token, the account is someone else's, or the Calendar API
 *   answers that it isn't enabled for the CRM's Google Cloud project
 *   (`api_disabled`; checked with one free/busy request before saving).
 * - The tokens are encrypted (src/server/token-crypto.ts) with the person's
 *   own context (`calendar:<userId>`), in `calendar_connections`, one row per
 *   person; never logged, never sent to a browser.
 * - The shared mailbox's row and grant are never touched. A refused connect
 *   revokes nothing: with incremental authorization a token stands for the
 *   account's whole grant to the CRM, so revoking it could end
 *   hunza.k@properlypr.com's mailbox permission (or another person's
 *   calendar, if they picked that account by mistake). Disconnect revokes at
 *   Google, except for hunza.k@properlypr.com, whose grant the mailbox shares:
 *   there the CRM only forgets its copy.
 * - When Google stops accepting it (revoked, expired, a scope removed) the row
 *   is kept with `needsReconnect`, booking is refused, and Settings asks the
 *   person to connect again.
 */

export const CALENDAR_CONNECT_COOKIE = "ppcrm.calendar-connect";
export const CALENDAR_CONNECT_MAX_AGE_S = 600;
const STATE_PREFIX = "calendar.";
const SEALED_CONTEXT = "calendar-connect";
const EXPIRY_MARGIN_MS = 60_000;

/** What the CRM asks Google for: who it is (to check the account), and the person's own calendar. */
export const CALENDAR_CONNECT_SCOPES = ["openid", "email", ...CALENDAR_SCOPES];

export function calendarTokenContext(userId: string): string {
  return `calendar:${userId}`;
}

export const CALENDAR_NOT_CONNECTED_MESSAGE = "Connect your Google Calendar on Settings first, so the CRM can see your free times and add the meeting.";
export const CALENDAR_RECONNECT_MESSAGE =
  "Google no longer lets the CRM use your calendar (the permission was removed or expired). Connect it again on Settings.";

/** The person hasn't connected their calendar. */
export class CalendarNotConnectedError extends NotConfiguredError {
  constructor(message = CALENDAR_NOT_CONNECTED_MESSAGE) {
    super(message);
    this.name = "CalendarNotConnectedError";
  }
}

/** The stored permission stopped working; the row is marked `needsReconnect`. */
export class CalendarReconnectError extends NotConfiguredError {
  constructor(message = CALENDAR_RECONNECT_MESSAGE) {
    super(message);
    this.name = "CalendarReconnectError";
  }
}

interface PendingConnect {
  v: 1;
  state: string;
  verifier: string;
  userId: string;
  redirectUri: string;
  returnTo: string;
  at: number;
}

interface Deps {
  client?: GoogleClient | null;
  calendar?: CalendarClient | null;
  now?: () => number;
}

/** Whether a request to the sign-in's callback is this unit's return trip (its `state` is ours). */
export function isCalendarConnectCallback(url: URL): boolean {
  return url.pathname === GMAIL_CALLBACK_PATH && (url.searchParams.get("state") ?? "").startsWith(STATE_PREFIX);
}

/** Starts the trip to Google for the signed-in, approved person (the route checks). */
export function startCalendarConnect(
  user: CurrentUser,
  options: { returnTo: unknown; baseUrl: string | null },
  deps: Deps = {},
): { ok: true; url: string; cookie: string } | { ok: false; redirectTo: string; result: CalendarConnectResult } {
  const returnTo = safeReturnPath(options.returnTo === undefined || options.returnTo === null ? "/settings" : options.returnTo);
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client || !options.baseUrl) return { ok: false, redirectTo: returnTo, result: "not_configured" };
  const state = `${STATE_PREFIX}${randomBytes(24).toString("base64url")}`;
  const verifier = randomBytes(48).toString("base64url");
  const redirectUri = `${options.baseUrl.replace(/\/+$/, "")}${GMAIL_CALLBACK_PATH}`;
  const pending: PendingConnect = { v: 1, state, verifier, userId: user.id, redirectUri, returnTo, at: (deps.now ?? Date.now)() };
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
    scopes: CALENDAR_CONNECT_SCOPES,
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

/** Google's return trip. Returns where to send the browser and the result to tell it. */
export async function finishCalendarConnect(
  input: { user: CurrentUser | null; sealed: string | undefined; query: URLSearchParams },
  deps: Deps & { db?: Database } = {},
): Promise<{ redirectTo: string; result: CalendarConnectResult | "signed_out" }> {
  const { user, query } = input;
  const pending = unseal(input.sealed);
  const now = (deps.now ?? Date.now)();
  if (!user) return { redirectTo: "/sign-in", result: "signed_out" };
  const back = (result: CalendarConnectResult) => ({ redirectTo: pending?.returnTo ?? "/settings", result });
  if (
    !pending ||
    pending.userId !== user.id ||
    now - pending.at > CALENDAR_CONNECT_MAX_AGE_S * 1000 ||
    now < pending.at - 60_000 ||
    !sameText(query.get("state") ?? "", pending.state)
  ) {
    return back("expired");
  }
  if (query.get("error")) return back(query.get("error") === "access_denied" ? "denied" : "failed");
  const code = query.get("code");
  if (!code) return back("failed");
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  const calendar = deps.calendar === undefined ? currentCalendarClient() : deps.calendar;
  if (!client || !calendar) return back("not_configured");

  let grant;
  try {
    grant = await client.exchangeCode({ code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier });
  } catch (error) {
    console.warn("Calendar connect: the code exchange failed", error instanceof GoogleApiError ? error.kind : "error");
    return back("failed");
  }
  // Nothing is revoked on any refusal below (see the module comment): only nothing is stored.
  const claims = decodeIdToken(grant.idToken);
  if (!claims || !isFromGoogleFor(claims, client.clientId)) return back("failed");
  if (!claims.email || !isOneOfTheirEmails(user, claims.email) || !claims.emailVerified || claims.hd !== ALLOWED_EMAIL_DOMAIN || !claims.sub) {
    return back("wrong_account");
  }
  if (!hasCalendarScopes(grant.scope)) return back("no_scope");
  if (!grant.refreshToken) return back("no_refresh");

  // The Calendar API must answer for this project before anything is stored.
  try {
    await calendar.freeBusy(grant.accessToken, {
      timeMin: new Date(now).toISOString(),
      timeMax: new Date(now + 60 * 60_000).toISOString(),
    });
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "api_disabled") return back("api_disabled");
    if (error instanceof GoogleApiError && error.kind === "insufficient_scope") return back("no_scope");
    console.warn("Calendar connect: the first free/busy check failed", error instanceof GoogleApiError ? error.kind : "error");
    return back("failed");
  }

  const db = deps.db ?? (await getDb());
  const context = calendarTokenContext(user.id);
  const at = new Date(now);
  const values = {
    googleEmail: claims.email,
    googleSub: claims.sub,
    scope: grant.scope,
    refreshTokenEnc: encryptToken(grant.refreshToken, context),
    accessTokenEnc: encryptToken(grant.accessToken, context),
    accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
    connectedAt: at,
    needsReconnect: false,
    lastError: null,
    updatedAt: at,
  };
  try {
    await db
      .insert(calendarConnections)
      .values({ id: randomUUID(), userId: user.id, ...values })
      .onConflictDoUpdate({ target: calendarConnections.userId, set: values });
  } catch (error) {
    console.error("Calendar connect: saving the connection failed", error instanceof Error ? error.name : "error");
    return back("failed");
  }
  return back("connected");
}

/** Settings' card: the signed-in person's own calendar connection. */
export async function getMyCalendar(): Promise<CalendarConnectionView> {
  const user = await requireUser();
  const db = await getDb();
  return loadCalendarView(db, user);
}

export async function loadCalendarView(db: Database, user: Pick<CurrentUser, "id" | "email">): Promise<CalendarConnectionView> {
  const [row] = await db
    .select({
      googleEmail: calendarConnections.googleEmail,
      connectedAt: calendarConnections.connectedAt,
      needsReconnect: calendarConnections.needsReconnect,
      lastError: calendarConnections.lastError,
    })
    .from(calendarConnections)
    .where(eq(calendarConnections.userId, user.id))
    .limit(1);
  return {
    configured: currentGoogleClient() !== null,
    connected: Boolean(row),
    // The account connected, which may be one of the person's extra sign-in emails (unit 3.31).
    email: row?.googleEmail ?? user.email,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    needsReconnect: row?.needsReconnect ?? false,
    lastError: row?.lastError ?? null,
  };
}

/**
 * Disconnect: forgets the person's calendar permission, then revokes it at
 * Google (best effort), except for hunza.k@properlypr.com, whose Google grant
 * to the CRM also carries the shared mailbox's permission (`kept`: Google
 * still lists the CRM; the mailbox keeps working). Meetings already booked
 * stay on the calendar and in the CRM; they just can't be changed from the
 * CRM until it is connected again.
 */
export async function disconnectMyCalendar(deps: Deps = {}): Promise<{ wasConnected: boolean; revoked: boolean; kept: boolean }> {
  const user = await requireUser();
  const db = await getDb();
  const [row] = await db.delete(calendarConnections).where(eq(calendarConnections.userId, user.id)).returning();
  if (!row) return { wasConnected: false, revoked: true, kept: false };
  // The connected account, not the primary email: since unit 3.31 hunza.k may be an extra sign-in email.
  if (isSharedSenderAccount(row.googleEmail)) return { wasConnected: true, revoked: false, kept: true };
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return { wasConnected: true, revoked: false, kept: false };
  try {
    await client.revoke(decryptToken(row.refreshTokenEnc, calendarTokenContext(user.id)));
    return { wasConnected: true, revoked: true, kept: false };
  } catch (error) {
    console.warn(
      "Calendar disconnect: the token was deleted but Google didn't confirm the revoke",
      error instanceof GoogleApiError ? error.kind : error instanceof TokenDecryptError ? "unreadable" : "error",
    );
    return { wasConnected: true, revoked: false, kept: false };
  }
}

/** Marks a person's connection as no longer working, with a reason (outside any transaction). */
export async function markCalendarBroken(db: Database | Tx, userId: string, message: string): Promise<void> {
  await db
    .update(calendarConnections)
    .set({ needsReconnect: true, lastError: message.slice(0, 300), updatedAt: new Date() })
    .where(eq(calendarConnections.userId, userId));
}

/**
 * An access token for the person's calendar: the stored one while it is good
 * for another minute, else a fresh one from the refresh token (saved,
 * encrypted). `force` skips the stored one (Google just refused it).
 * Throws CalendarNotConnectedError without a connection, and
 * CalendarReconnectError (after marking the row) when Google no longer
 * accepts it, it lost a Calendar scope, or it can't be read with this server's key.
 */
export async function calendarAccessToken(
  db: Database,
  userId: string,
  client: GoogleClient,
  { force = false, now = Date.now() }: { force?: boolean; now?: number } = {},
): Promise<{ token: string; email: string }> {
  const [row] = await db.select().from(calendarConnections).where(eq(calendarConnections.userId, userId)).limit(1);
  if (!row) throw new CalendarNotConnectedError();
  if (row.needsReconnect) throw new CalendarReconnectError();
  const context = calendarTokenContext(userId);
  if (!force && row.accessTokenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS > now) {
    try {
      return { token: decryptToken(row.accessTokenEnc, context), email: row.googleEmail };
    } catch {
      // Unreadable: a fresh one below.
    }
  }
  let refreshToken: string;
  try {
    refreshToken = decryptToken(row.refreshTokenEnc, context);
  } catch {
    const message = "The CRM can't read your stored calendar permission any more (the server's key changed). Connect it again on Settings.";
    await markCalendarBroken(db, userId, message);
    throw new CalendarReconnectError(message);
  }
  let grant;
  try {
    grant = await client.refresh(refreshToken);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "invalid_grant") {
      await markCalendarBroken(db, userId, CALENDAR_RECONNECT_MESSAGE);
      throw new CalendarReconnectError();
    }
    throw error;
  }
  if (grant.scope && !hasCalendarScopes(grant.scope)) {
    const message = "The CRM's permission no longer covers your calendar. Connect it again on Settings and leave both calendar boxes ticked.";
    await markCalendarBroken(db, userId, message);
    throw new CalendarReconnectError(message);
  }
  await db
    .update(calendarConnections)
    .set({
      accessTokenEnc: encryptToken(grant.accessToken, context),
      accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
      ...(grant.refreshToken ? { refreshTokenEnc: encryptToken(grant.refreshToken, context) } : {}),
      ...(grant.scope ? { scope: grant.scope } : {}),
      updatedAt: new Date(now),
    })
    .where(eq(calendarConnections.id, row.id));
  return { token: grant.accessToken, email: row.googleEmail };
}

/**
 * Runs `work` with the person's calendar token; when Google refuses the token
 * (401) it tries once more with a fresh one. A permission that no longer
 * covers the calendar (403 scope) marks the connection for reconnecting.
 */
export async function withCalendar<T>(
  db: Database,
  userId: string,
  work: (token: string, calendar: CalendarClient, email: string) => Promise<T>,
  deps: Deps = {},
): Promise<T> {
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  const calendar = deps.calendar === undefined ? currentCalendarClient() : deps.calendar;
  if (!client || !calendar) throw new NotConfiguredError("Google isn't set up on this server: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are needed.");
  const now = (deps.now ?? Date.now)();
  let access = await calendarAccessToken(db, userId, client, { now });
  try {
    return await work(access.token, calendar, access.email);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "insufficient_scope") {
      await markCalendarBroken(db, userId, error.message);
      throw new CalendarReconnectError(error.message);
    }
    if (!(error instanceof GoogleApiError && error.kind === "unauthorized")) throw error;
  }
  access = await calendarAccessToken(db, userId, client, { now, force: true });
  try {
    return await work(access.token, calendar, access.email);
  } catch (error) {
    if (error instanceof GoogleApiError && (error.kind === "unauthorized" || error.kind === "insufficient_scope")) {
      await markCalendarBroken(db, userId, CALENDAR_RECONNECT_MESSAGE);
      throw new CalendarReconnectError();
    }
    throw error;
  }
}
