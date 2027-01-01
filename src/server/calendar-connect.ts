import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, count, eq, gt } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { ALLOWED_EMAIL_DOMAIN, companyCalendar, meetings, users } from "@/db/schema";
import { safeReturnPath } from "@/lib/email";
import {
  CALENDAR_SCOPES,
  COMPANY_CALENDAR_HINT,
  hasCalendarScopes,
  type CalendarConnectResult,
  type CompanyCalendarView,
} from "@/lib/meetings";
import { isSharedSenderAccount } from "@/lib/shared-sender";
import { requireAdmin, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { NotConfiguredError } from "./errors";
import { GMAIL_CALLBACK_PATH } from "./gmail-connect";
import { currentGoogleClient, decodeIdToken, GoogleApiError, isFromGoogleFor, type GoogleClient } from "./google-api";
import { currentCalendarClient, type CalendarClient } from "./google-calendar";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";
import { decryptToken, encryptToken, TokenDecryptError } from "./token-crypto";

/**
 * The company meetings calendar (unit 3.19a; done rules
 * docs/done/company-calendar.md 1 and 4): one Google Calendar, Hunza's, that
 * an admin connects on Settings. Every meeting the CRM books, from any rep's
 * lead, is created on it with its account as organizer; reps connect nothing.
 * It replaces unit 5.6's per-person connection (migration 0044 dropped
 * `calendar_connections`). The shape is the shared mailbox's (unit 2.15,
 * src/server/gmail-connect.ts): one stored grant, admin-only connect and
 * disconnect.
 *
 * - Settings → "Company meetings calendar" → Connect sends the browser to
 *   `/api/calendar/connect`, which asks Google for the Calendar scopes
 *   (`CALENDAR_SCOPES`: `calendar.events` to add, move and cancel events,
 *   `calendar.events.freebusy` for the free/busy times) with incremental
 *   authorization (`include_granted_scopes`), `access_type=offline` and PKCE,
 *   with Google's account chooser opened on Hunza's address
 *   (`COMPANY_CALENDAR_HINT`). Google returns to the sign-in's own redirect
 *   URI with a `calendar.` state; the auth route hands that here.
 * - Only an approved admin may connect or disconnect (checked when the trip
 *   starts and again when it returns; `not_allowed` otherwise). The account
 *   given must be a verified properlypr.com Workspace account (the ID token's
 *   email, `email_verified` and `hd`); it needn't be the admin's own, since
 *   the calendar is Hunza's whoever presses Connect.
 * - Stored nothing, and said so on Settings, when: Google was refused
 *   (`denied`), a Calendar scope wasn't given (`no_scope`), there's no
 *   refresh token, the account isn't a properlypr.com one, or the Calendar API
 *   answers that it isn't enabled for the CRM's Google Cloud project
 *   (`api_disabled`; checked with one free/busy request before saving).
 * - The tokens are encrypted (src/server/token-crypto.ts) with the company
 *   calendar's own context (`TOKEN_CONTEXT`), in `company_calendar` (at most
 *   one row); never logged, never sent to a browser. Each connect gives the
 *   row a new id, so a failure on the old permission never marks the new one.
 * - The shared mailbox's row and grant are never touched. A refused connect
 *   revokes nothing: with incremental authorization a token stands for the
 *   account's whole grant to the CRM, so revoking it could end
 *   hunza.k@properlypr.com's mailbox permission. Disconnect revokes at
 *   Google, except for hunza.k@properlypr.com, whose grant the mailbox
 *   shares: there the CRM only forgets its copy.
 * - When Google stops accepting it (revoked, expired, a scope removed) the row
 *   is kept with `needsReconnect`, booking is refused, the meetings job
 *   pauses, and Settings asks an admin to connect again.
 */

export const CALENDAR_CONNECT_COOKIE = "ppcrm.calendar-connect";
export const CALENDAR_CONNECT_MAX_AGE_S = 600;
const STATE_PREFIX = "calendar.";
const SEALED_CONTEXT = "calendar-connect";
const EXPIRY_MARGIN_MS = 60_000;
/** The additional data the company calendar's tokens are encrypted with (nothing else decrypts as them). */
export const TOKEN_CONTEXT = "company-calendar";
const SLOT = "company";

/** What the CRM asks Google for: who it is (to check the account), and the calendar. */
export const CALENDAR_CONNECT_SCOPES = ["openid", "email", ...CALENDAR_SCOPES];

export const CALENDAR_NOT_CONNECTED_MESSAGE =
  "The company meetings calendar isn't connected, so meetings can't be booked or changed from the CRM yet. An admin connects it on Settings.";
export const CALENDAR_RECONNECT_MESSAGE =
  "Google no longer lets the CRM use the company meetings calendar (the permission was removed or expired). An admin connects it again on Settings.";

/** Nobody has connected the company calendar. */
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

/** Starts the trip to Google for the signed-in, approved person (the route checks); admins only. */
export function startCalendarConnect(
  user: CurrentUser,
  options: { returnTo: unknown; baseUrl: string | null },
  deps: Deps = {},
): { ok: true; url: string; cookie: string } | { ok: false; redirectTo: string; result: CalendarConnectResult } {
  const returnTo = safeReturnPath(options.returnTo === undefined || options.returnTo === null ? "/settings" : options.returnTo);
  if (user.role !== "admin") return { ok: false, redirectTo: returnTo, result: "not_allowed" };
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
    loginHint: COMPANY_CALENDAR_HINT,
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
  // Again on the way back: the person may have stopped being an admin meanwhile.
  if (user.role !== "admin") return back("not_allowed");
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
  const email = claims.email;
  const sub = claims.sub;
  if (!email || email.split("@")[1] !== ALLOWED_EMAIL_DOMAIN || !claims.emailVerified || claims.hd !== ALLOWED_EMAIL_DOMAIN || !sub) {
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
  const at = new Date(now);
  const values = {
    // A new id for every connect, also when it replaces the row: a failure on the old permission
    // marks only the row it read (`markCalendarBroken`), never this new connection.
    id: randomUUID(),
    googleEmail: email,
    googleSub: sub,
    scope: grant.scope,
    refreshTokenEnc: encryptToken(grant.refreshToken, TOKEN_CONTEXT),
    accessTokenEnc: encryptToken(grant.accessToken, TOKEN_CONTEXT),
    accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
    connectedAt: at,
    connectedById: user.id,
    needsReconnect: false,
    lastError: null,
    lastSyncedAt: null,
    updatedAt: at,
  };
  try {
    await db.transaction(async (tx) => {
      await tx
        .insert(companyCalendar)
        .values({ slot: SLOT, ...values })
        .onConflictDoUpdate({ target: companyCalendar.slot, set: values });
      // Unit 6.3: who connected which account; never the tokens.
      await audit(tx, {
        actor: user,
        action: "settings.calendar_connected",
        target: { type: "settings", id: "company_calendar", label: "Company meetings calendar" },
        after: { googleEmail: email, scope: grant.scope, connectedAt: at },
      });
    });
  } catch (error) {
    console.error("Calendar connect: saving the connection failed", error instanceof Error ? error.name : "error");
    return back("failed");
  }
  return back("connected");
}

/** Settings' card (admins): the company calendar, and the meetings left on reps' own calendars. */
export async function getCompanyCalendar(): Promise<CompanyCalendarView> {
  await requireAdmin();
  const db = await getDb();
  return loadCompanyCalendarView(db);
}

export async function loadCompanyCalendarView(db: Database, now = new Date()): Promise<CompanyCalendarView> {
  const [row] = await db
    .select({
      email: companyCalendar.googleEmail,
      connectedAt: companyCalendar.connectedAt,
      needsReconnect: companyCalendar.needsReconnect,
      lastError: companyCalendar.lastError,
      lastSyncedAt: companyCalendar.lastSyncedAt,
      byName: users.name,
      byEmail: users.email,
    })
    .from(companyCalendar)
    .leftJoin(users, eq(companyCalendar.connectedById, users.id))
    .limit(1);
  const [total] = await db.select({ n: count() }).from(meetings).where(eq(meetings.calendar, "rep"));
  const [upcoming] = await db
    .select({ n: count() })
    .from(meetings)
    .where(and(eq(meetings.calendar, "rep"), eq(meetings.status, "scheduled"), gt(meetings.endsAt, now)));
  return {
    configured: currentGoogleClient() !== null,
    connected: Boolean(row),
    email: row?.email ?? null,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    connectedByName: row?.byEmail ? displayName({ name: row.byName, email: row.byEmail }) : null,
    needsReconnect: row?.needsReconnect ?? false,
    lastError: row?.lastError ?? null,
    lastSyncedAt: row?.lastSyncedAt?.toISOString() ?? null,
    repCalendarMeetings: { total: Number(total?.n ?? 0), upcoming: Number(upcoming?.n ?? 0) },
  };
}

/** The company calendar's account, or null while none is connected (no Google call). */
export async function companyCalendarEmail(db: Database | Tx): Promise<string | null> {
  const [row] = await db.select({ email: companyCalendar.googleEmail }).from(companyCalendar).limit(1);
  return row?.email ?? null;
}

/** The company calendar as the booking button needs it. */
export async function companyCalendarState(db: Database | Tx): Promise<"connected" | "not_connected" | "reconnect" | "not_configured"> {
  if (!currentGoogleClient()) return "not_configured";
  const [row] = await db.select({ needsReconnect: companyCalendar.needsReconnect }).from(companyCalendar).limit(1);
  if (!row) return "not_connected";
  return row.needsReconnect ? "reconnect" : "connected";
}

/**
 * Disconnect (admins): forgets the company calendar's permission, then
 * revokes it at Google (best effort), except for hunza.k@properlypr.com,
 * whose Google grant to the CRM also carries the shared mailbox's permission
 * (`kept`: Google still lists the CRM; the mailbox keeps working). Meetings
 * already booked stay on the calendar and in the CRM; they can't be booked,
 * moved or cancelled from the CRM, nor read back, until it is connected again.
 */
export async function disconnectCompanyCalendar(deps: Deps = {}): Promise<{ wasConnected: boolean; revoked: boolean; kept: boolean }> {
  const admin = await requireAdmin();
  const db = await getDb();
  const row = await db.transaction(async (tx) => {
    const [gone] = await tx.delete(companyCalendar).returning();
    // Unit 6.3: a permanent delete keeps the row as `before`, without its tokens.
    if (gone) {
      await audit(tx, {
        actor: admin,
        action: "settings.calendar_disconnected",
        target: { type: "settings", id: "company_calendar", label: "Company meetings calendar" },
        before: { googleEmail: gone.googleEmail, scope: gone.scope, connectedAt: gone.connectedAt, connectedById: gone.connectedById },
      });
    }
    return gone;
  });
  if (!row) return { wasConnected: false, revoked: true, kept: false };
  if (isSharedSenderAccount(row.googleEmail)) return { wasConnected: true, revoked: false, kept: true };
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return { wasConnected: true, revoked: false, kept: false };
  try {
    await client.revoke(decryptToken(row.refreshTokenEnc, TOKEN_CONTEXT));
    return { wasConnected: true, revoked: true, kept: false };
  } catch (error) {
    console.warn(
      "Calendar disconnect: the token was deleted but Google didn't confirm the revoke",
      error instanceof GoogleApiError ? error.kind : error instanceof TokenDecryptError ? "unreadable" : "error",
    );
    return { wasConnected: true, revoked: false, kept: false };
  }
}

/** Marks the company calendar's connection (row `rowId`) as no longer working, with a reason (outside any transaction). */
export async function markCalendarBroken(db: Database | Tx, rowId: string, message: string): Promise<void> {
  await db
    .update(companyCalendar)
    .set({ needsReconnect: true, lastError: message.slice(0, 300), updatedAt: new Date() })
    .where(eq(companyCalendar.id, rowId));
}

/** Records the meetings job's last read (`error` null: it worked). Only on the row it read. */
export async function markCalendarSynced(db: Database, rowId: string, at: Date, error: string | null): Promise<void> {
  await db
    .update(companyCalendar)
    .set(error === null ? { lastSyncedAt: at, lastError: null, updatedAt: at } : { lastError: error.slice(0, 300), updatedAt: at })
    .where(eq(companyCalendar.id, rowId));
}

export interface CalendarAccess {
  token: string;
  /** The company calendar's Google account (the organizer). */
  email: string;
  /** The `company_calendar` row the token came from. */
  rowId: string;
}

/**
 * An access token for the company calendar: the stored one while it is good
 * for another minute, else a fresh one from the refresh token (saved,
 * encrypted). `force` skips the stored one (Google just refused it).
 * Throws CalendarNotConnectedError without a connection, and
 * CalendarReconnectError (after marking the row) when Google no longer
 * accepts it, it lost a Calendar scope, or it can't be read with this server's key.
 */
export async function calendarAccessToken(
  db: Database,
  client: GoogleClient,
  { force = false, now = Date.now() }: { force?: boolean; now?: number } = {},
): Promise<CalendarAccess> {
  const [row] = await db.select().from(companyCalendar).limit(1);
  if (!row) throw new CalendarNotConnectedError();
  if (row.needsReconnect) throw new CalendarReconnectError();
  const base = { email: row.googleEmail.toLowerCase(), rowId: row.id };
  if (!force && row.accessTokenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS > now) {
    try {
      return { token: decryptToken(row.accessTokenEnc, TOKEN_CONTEXT), ...base };
    } catch {
      // Unreadable: a fresh one below.
    }
  }
  let refreshToken: string;
  try {
    refreshToken = decryptToken(row.refreshTokenEnc, TOKEN_CONTEXT);
  } catch {
    const message =
      "The CRM can't read the stored permission for the company meetings calendar any more (the server's key changed). An admin connects it again on Settings.";
    await markCalendarBroken(db, row.id, message);
    throw new CalendarReconnectError(message);
  }
  let grant;
  try {
    grant = await client.refresh(refreshToken);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "invalid_grant") {
      await markCalendarBroken(db, row.id, CALENDAR_RECONNECT_MESSAGE);
      throw new CalendarReconnectError();
    }
    throw error;
  }
  if (grant.scope && !hasCalendarScopes(grant.scope)) {
    const message =
      "The CRM's permission no longer covers the company meetings calendar. An admin connects it again on Settings, leaving both calendar boxes ticked.";
    await markCalendarBroken(db, row.id, message);
    throw new CalendarReconnectError(message);
  }
  await db
    .update(companyCalendar)
    .set({
      accessTokenEnc: encryptToken(grant.accessToken, TOKEN_CONTEXT),
      accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
      ...(grant.refreshToken ? { refreshTokenEnc: encryptToken(grant.refreshToken, TOKEN_CONTEXT) } : {}),
      ...(grant.scope ? { scope: grant.scope } : {}),
      updatedAt: new Date(now),
    })
    .where(eq(companyCalendar.id, row.id));
  return { token: grant.accessToken, ...base };
}

/**
 * Runs `work` with the company calendar's token; when Google refuses the
 * token (401) it tries once more with a fresh one. A permission that no
 * longer covers the calendar (403 scope) marks the connection for reconnecting.
 * `work` gets the calendar's account (`email`) so a caller can check a
 * meeting is on this calendar before asking Google about it.
 */
export async function withCalendar<T>(
  db: Database,
  work: (token: string, calendar: CalendarClient, email: string) => Promise<T>,
  deps: Deps = {},
): Promise<T> {
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  const calendar = deps.calendar === undefined ? currentCalendarClient() : deps.calendar;
  if (!client || !calendar) throw new NotConfiguredError("Google isn't set up on this server: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are needed.");
  const now = (deps.now ?? Date.now)();
  let access = await calendarAccessToken(db, client, { now });
  try {
    return await work(access.token, calendar, access.email);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "insufficient_scope") {
      await markCalendarBroken(db, access.rowId, error.message);
      throw new CalendarReconnectError(error.message);
    }
    if (!(error instanceof GoogleApiError && error.kind === "unauthorized")) throw error;
  }
  access = await calendarAccessToken(db, client, { now, force: true });
  try {
    return await work(access.token, calendar, access.email);
  } catch (error) {
    if (error instanceof GoogleApiError && (error.kind === "unauthorized" || error.kind === "insufficient_scope")) {
      await markCalendarBroken(db, access.rowId, CALENDAR_RECONNECT_MESSAGE);
      throw new CalendarReconnectError();
    }
    throw error;
  }
}
