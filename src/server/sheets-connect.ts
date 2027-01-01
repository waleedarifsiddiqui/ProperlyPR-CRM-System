import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { ALLOWED_EMAIL_DOMAIN, googleSheetsConnections, liveSheet, users } from "@/db/schema";
import { safeReturnPath } from "@/lib/email";
import {
  hasScopes,
  isLiveSheetPerson,
  LIVE_SHEET_ACCOUNT,
  LIVE_SHEET_SCOPES,
  PERSON_SHEETS_SCOPES,
  type LiveSheetLink,
  type LiveSheetView,
  type SheetsConnectionKind,
  type SheetsConnectionView,
  type SheetsConnectResult,
} from "@/lib/google-sheets";
import { isOneOfTheirEmails, signInEmailsOf } from "@/lib/user-emails";
import { audit } from "./audit";
import { requireUser, type CurrentUser } from "./auth";
import { ForbiddenError, NotConfiguredError } from "./errors";
import { GMAIL_CALLBACK_PATH } from "./gmail-connect";
import { currentGoogleClient, decodeIdToken, GoogleApiError, isFromGoogleFor, type GoogleClient } from "./google-api";
import { currentSheetsClient, type SheetsClient } from "./google-sheets";
import { displayName } from "./lead-summary";
import { decryptToken, encryptToken } from "./token-crypto";

/**
 * Google Sheets connections (unit 6.5; done rules docs/done/google-sheets.md
 * 1, 2, 3 and 5). Two kinds, one trip (the shape of the company calendar's,
 * src/server/calendar-connect.ts, and the shared mailbox's,
 * src/server/gmail-connect.ts):
 *
 * - `person`: every approved person connects their own Google account on
 *   Settings → "Google Sheets" (`PERSON_SHEETS_SCOPES`: `drive.file` to
 *   create the export's spreadsheet in their Drive, `spreadsheets.readonly`
 *   to read a Sheet they paste for the import). The account must be one of
 *   their own sign-in addresses (primary or extra), verified, in the
 *   properlypr.com Workspace. One row per person in `google_sheets_connections`.
 * - `live`: the live reporting Sheet's account, social@properlypr.com
 *   (`LIVE_SHEET_SCOPES`: `drive.file` to create and share the Sheet,
 *   `spreadsheets` to rewrite it). Only a person who signs in with that
 *   address (primary or extra) may connect it, and the ID token must name
 *   exactly that address, as only hunza.k connects the shared mailbox.
 *
 * `GET /api/sheets/connect?kind=person|live` starts the trip (incremental
 * authorization, `access_type=offline`, PKCE, Google's account chooser opened
 * on the right address). Google returns to the sign-in's own redirect URI with
 * a `sheets.` state (src/app/api/auth/[...nextauth]/route.ts hands it here), so
 * nothing new is registered with Google.
 *
 * **Nothing here ever calls Google's revoke endpoint.** With incremental
 * authorization a token stands for the account's whole grant to the CRM:
 * revoking a Sheets token would also end hunza.k's mailbox and calendar
 * permissions, or anything else social@ granted. A refused connect stores
 * nothing; Disconnect only deletes the CRM's copy of the token. To remove the
 * CRM at Google, the person does it at myaccount.google.com/permissions.
 *
 * Tokens are encrypted (src/server/token-crypto.ts) with a context naming the
 * person (`google-sheets:<user id>`) or the live Sheet's account; never
 * logged, never sent to a browser. When Google stops accepting one the row is
 * kept with `needsReconnect` and the card asks to connect again.
 */

export const SHEETS_CONNECT_COOKIE = "ppcrm.sheets-connect";
export const SHEETS_CONNECT_MAX_AGE_S = 600;
const STATE_PREFIX = "sheets.";
const SEALED_CONTEXT = "sheets-connect";
const EXPIRY_MARGIN_MS = 60_000;
const LIVE_SLOT = "live";

/** The context each person's Sheets tokens are encrypted with. */
export function personTokenContext(userId: string): string {
  return `google-sheets:${userId}`;
}
/** The live Sheet's tokens' context. */
export const LIVE_TOKEN_CONTEXT = `live-sheet:${LIVE_SHEET_ACCOUNT}`;

export const SHEETS_NOT_CONNECTED_MESSAGE = "Connect Google Sheets on Settings first: the CRM needs your permission to make a Sheet in your Drive.";
export const SHEETS_RECONNECT_MESSAGE =
  "Google no longer lets the CRM use Google Sheets for you (the permission was removed or expired). Connect Google Sheets again on Settings.";
export const LIVE_SHEET_RECONNECT_MESSAGE = `Google no longer lets the CRM write the live Sheet (the permission was removed or expired). ${LIVE_SHEET_ACCOUNT} connects it again on Settings.`;

/** The person hasn't connected Google Sheets. */
export class SheetsNotConnectedError extends NotConfiguredError {
  readonly code = "not_connected" as const;
  constructor(message = SHEETS_NOT_CONNECTED_MESSAGE) {
    super(message);
    this.name = "SheetsNotConnectedError";
  }
}

/** The stored permission stopped working; the row is marked `needsReconnect`. */
export class SheetsReconnectError extends NotConfiguredError {
  readonly code = "reconnect" as const;
  constructor(message = SHEETS_RECONNECT_MESSAGE) {
    super(message);
    this.name = "SheetsReconnectError";
  }
}

interface PendingConnect {
  v: 1;
  kind: SheetsConnectionKind;
  state: string;
  verifier: string;
  userId: string;
  redirectUri: string;
  returnTo: string;
  at: number;
}

interface Deps {
  client?: GoogleClient | null;
  sheets?: SheetsClient | null;
  now?: () => number;
}

export function isSheetsConnectKind(value: unknown): value is SheetsConnectionKind {
  return value === "person" || value === "live";
}

/** Whether a request to the sign-in's callback is this unit's return trip (its `state` is ours). */
export function isSheetsConnectCallback(url: URL): boolean {
  return url.pathname === GMAIL_CALLBACK_PATH && (url.searchParams.get("state") ?? "").startsWith(STATE_PREFIX);
}

function mayConnect(user: CurrentUser, kind: SheetsConnectionKind): boolean {
  return kind === "person" ? true : isLiveSheetPerson(user);
}

/** Starts the trip to Google for the signed-in, approved person (the route checks approval). */
export function startSheetsConnect(
  user: CurrentUser,
  options: { kind: SheetsConnectionKind; returnTo: unknown; baseUrl: string | null },
  deps: Deps = {},
): { ok: true; url: string; cookie: string } | { ok: false; redirectTo: string; result: SheetsConnectResult } {
  const kind = options.kind;
  const returnTo = safeReturnPath(options.returnTo === undefined || options.returnTo === null ? "/settings" : options.returnTo);
  if (!mayConnect(user, kind)) return { ok: false, redirectTo: returnTo, result: "not_allowed" };
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client || !options.baseUrl) return { ok: false, redirectTo: returnTo, result: "not_configured" };
  const state = `${STATE_PREFIX}${randomBytes(24).toString("base64url")}`;
  const verifier = randomBytes(48).toString("base64url");
  const redirectUri = `${options.baseUrl.replace(/\/+$/, "")}${GMAIL_CALLBACK_PATH}`;
  const pending: PendingConnect = { v: 1, kind, state, verifier, userId: user.id, redirectUri, returnTo, at: (deps.now ?? Date.now)() };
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
    loginHint: kind === "live" ? LIVE_SHEET_ACCOUNT : user.email,
    scopes: ["openid", "email", ...(kind === "live" ? LIVE_SHEET_SCOPES : PERSON_SHEETS_SCOPES)],
    hostedDomain: ALLOWED_EMAIL_DOMAIN,
  });
  return { ok: true, url, cookie };
}

function unseal(sealed: string | undefined): PendingConnect | null {
  if (!sealed) return null;
  try {
    const value = JSON.parse(decryptToken(sealed, SEALED_CONTEXT)) as PendingConnect;
    if (value?.v !== 1 || !isSheetsConnectKind(value.kind) || typeof value.state !== "string" || typeof value.verifier !== "string") return null;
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

/** Google's return trip. Returns where to send the browser, which card it was for, and the result. */
export async function finishSheetsConnect(
  input: { user: CurrentUser | null; sealed: string | undefined; query: URLSearchParams },
  deps: Deps & { db?: Database } = {},
): Promise<{ redirectTo: string; kind: SheetsConnectionKind; result: SheetsConnectResult | "signed_out" }> {
  const { user, query } = input;
  const pending = unseal(input.sealed);
  const kind: SheetsConnectionKind = pending?.kind ?? "person";
  const now = (deps.now ?? Date.now)();
  if (!user) return { redirectTo: "/sign-in", kind, result: "signed_out" };
  const back = (result: SheetsConnectResult) => ({ redirectTo: pending?.returnTo ?? "/settings", kind, result });
  if (
    !pending ||
    pending.userId !== user.id ||
    now - pending.at > SHEETS_CONNECT_MAX_AGE_S * 1000 ||
    now < pending.at - 60_000 ||
    !sameText(query.get("state") ?? "", pending.state)
  ) {
    return back("expired");
  }
  // Again on the way back: the person's addresses may have changed meanwhile.
  if (!mayConnect(user, kind)) return back("not_allowed");
  if (query.get("error")) return back(query.get("error") === "access_denied" ? "denied" : "failed");
  const code = query.get("code");
  if (!code) return back("failed");
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) return back("not_configured");

  let grant;
  try {
    grant = await client.exchangeCode({ code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier });
  } catch (error) {
    console.warn("Sheets connect: the code exchange failed", error instanceof GoogleApiError ? error.kind : "error");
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
  if (kind === "live" ? email !== LIVE_SHEET_ACCOUNT : !isOneOfTheirEmails(user, email)) return back("wrong_account");
  if (!hasScopes(grant.scope, kind === "live" ? LIVE_SHEET_SCOPES : PERSON_SHEETS_SCOPES)) return back("no_scope");
  if (!grant.refreshToken) return back("no_refresh");

  const db = deps.db ?? (await getDb());
  const at = new Date(now);
  try {
    if (kind === "person") {
      const context = personTokenContext(user.id);
      const values = {
        // A new id for every connect: a failure on the old permission marks only the row it read.
        id: randomUUID(),
        googleEmail: email,
        googleSub: sub,
        scope: grant.scope,
        refreshTokenEnc: encryptToken(grant.refreshToken, context),
        accessTokenEnc: encryptToken(grant.accessToken, context),
        accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
        needsReconnect: false,
        lastError: null,
        connectedAt: at,
        updatedAt: at,
      };
      await db.transaction(async (tx) => {
        await tx
          .insert(googleSheetsConnections)
          .values({ userId: user.id, ...values })
          .onConflictDoUpdate({ target: googleSheetsConnections.userId, set: values });
        // Batch 8 merge (6.3, platform.md 7): who connected which Google account; never the tokens.
        await audit(tx, {
          actor: user,
          action: "settings.sheets_connected",
          target: { type: "settings", id: "google_sheets", label: `Google Sheets (${user.email})` },
          after: { googleEmail: email, scope: grant.scope, connectedAt: at },
        });
      });
    } else {
      const values = {
        id: randomUUID(),
        googleEmail: LIVE_SHEET_ACCOUNT,
        googleSub: sub,
        scope: grant.scope,
        refreshTokenEnc: encryptToken(grant.refreshToken, LIVE_TOKEN_CONTEXT),
        accessTokenEnc: encryptToken(grant.accessToken, LIVE_TOKEN_CONTEXT),
        accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
        needsReconnect: false,
        lastError: null,
        connectedAt: at,
        connectedById: user.id,
        updatedAt: at,
      };
      // The Sheet's id, link and the editor permissions stay: connecting again goes on writing the same Sheet.
      await db.transaction(async (tx) => {
        await tx
          .insert(liveSheet)
          .values({ slot: LIVE_SLOT, ...values })
          .onConflictDoUpdate({ target: liveSheet.slot, set: values });
        // Batch 8 merge (6.3, platform.md 7): who connected the live Sheet; never the tokens.
        await audit(tx, {
          actor: user,
          action: "settings.live_sheet_connected",
          target: { type: "settings", id: "live_sheet", label: "Live reporting Sheet" },
          after: { googleEmail: LIVE_SHEET_ACCOUNT, scope: grant.scope, connectedAt: at },
        });
      });
    }
  } catch (error) {
    console.error("Sheets connect: saving the connection failed", error instanceof Error ? error.name : "error");
    return back("failed");
  }
  return back("connected");
}

// --- Views -----------------------------------------------------------------------------------

/** The live Sheet's link, for everyone signed in (Settings and the Help page), or null before it exists. */
export async function loadLiveSheetLink(db: Database): Promise<LiveSheetLink | null> {
  const [row] = await db.select({ url: liveSheet.spreadsheetUrl, lastRefreshAt: liveSheet.lastRefreshAt }).from(liveSheet).limit(1);
  if (!row?.url) return null;
  return { url: row.url, lastRefreshAt: row.lastRefreshAt?.toISOString() ?? null };
}

/** The live Sheet's link for the signed-in person (every approved admin and rep: "One Sheet, everyone sees all"). */
export async function getLiveSheetLink(): Promise<LiveSheetLink | null> {
  await requireUser();
  return loadLiveSheetLink(await getDb());
}

/** Settings → "Google Sheets": the person's own connection. */
export async function getMySheetsConnection(): Promise<SheetsConnectionView> {
  const user = await requireUser();
  const db = await getDb();
  const [row] = await db
    .select({
      email: googleSheetsConnections.googleEmail,
      connectedAt: googleSheetsConnections.connectedAt,
      needsReconnect: googleSheetsConnections.needsReconnect,
      lastError: googleSheetsConnections.lastError,
    })
    .from(googleSheetsConnections)
    .where(eq(googleSheetsConnections.userId, user.id))
    .limit(1);
  return {
    configured: currentGoogleClient() !== null,
    connected: Boolean(row),
    email: row?.email ?? null,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    needsReconnect: row?.needsReconnect ?? false,
    lastError: row?.lastError ?? null,
    hint: user.email,
    liveSheet: await loadLiveSheetLink(db),
  };
}

/** Settings → "Live reporting Sheet" (admins, and the person who signs in as social@). */
export async function getLiveSheetCard(): Promise<LiveSheetView> {
  const user = await requireUser();
  const canConnect = isLiveSheetPerson(user);
  if (user.role !== "admin" && !canConnect) throw new ForbiddenError();
  const db = await getDb();
  const [row] = await db
    .select({ sheet: liveSheet, byName: users.name, byEmail: users.email })
    .from(liveSheet)
    .leftJoin(users, eq(liveSheet.connectedById, users.id))
    .limit(1);
  const sheet = row?.sheet;
  return {
    configured: currentGoogleClient() !== null,
    connected: Boolean(sheet?.refreshTokenEnc),
    email: LIVE_SHEET_ACCOUNT,
    connectedAt: sheet?.refreshTokenEnc ? (sheet.connectedAt?.toISOString() ?? null) : null,
    connectedByName: sheet?.refreshTokenEnc && row?.byEmail ? displayName({ name: row.byName, email: row.byEmail }) : null,
    needsReconnect: sheet?.needsReconnect ?? false,
    lastError: sheet?.lastError ?? null,
    url: sheet?.spreadsheetUrl ?? null,
    lastRefreshAt: sheet?.lastRefreshAt?.toISOString() ?? null,
    editors: Object.keys(sheet?.permissionIds ?? {}).length,
    canConnect,
    canDisconnect: canConnect || user.role === "admin",
  };
}

// --- Disconnect (never revokes) -----------------------------------------------------------------

/**
 * The person's own connection: deletes the stored token. Google's revoke
 * endpoint is never called (module comment), so the account's other
 * permissions to the CRM keep working. Sheets already made stay in their Drive.
 */
export async function disconnectMySheets(): Promise<{ wasConnected: boolean }> {
  const user = await requireUser();
  const db = await getDb();
  const deleted = await db.transaction(async (tx) => {
    const rows = await tx
      .delete(googleSheetsConnections)
      .where(eq(googleSheetsConnections.userId, user.id))
      .returning({ id: googleSheetsConnections.id, googleEmail: googleSheetsConnections.googleEmail });
    // Batch 8 merge (6.3): only a disconnect that removed something is a row.
    for (const r of rows) {
      await audit(tx, {
        actor: user,
        action: "settings.sheets_disconnected",
        target: { type: "settings", id: "google_sheets", label: `Google Sheets (${user.email})` },
        before: { googleEmail: r.googleEmail },
      });
    }
    return rows;
  });
  return { wasConnected: deleted.length > 0 };
}

/**
 * The live Sheet (admins, or the person who signs in as social@): forgets the
 * tokens and stops the refresh; keeps the Sheet's id, link and the editors,
 * so connecting again goes on with the same Sheet. Never revokes.
 */
export async function disconnectLiveSheet(): Promise<{ wasConnected: boolean }> {
  const user = await requireUser();
  if (user.role !== "admin" && !isLiveSheetPerson(user)) throw new ForbiddenError();
  const db = await getDb();
  const updated = await db.transaction(async (tx) => {
    const rows = await tx
      .update(liveSheet)
      .set({ refreshTokenEnc: null, accessTokenEnc: null, accessTokenExpiresAt: null, scope: null, needsReconnect: false, lastError: null, updatedAt: new Date() })
      .where(and(eq(liveSheet.slot, LIVE_SLOT), isNotNull(liveSheet.refreshTokenEnc)))
      .returning({ id: liveSheet.id, googleEmail: liveSheet.googleEmail });
    // Batch 8 merge (6.3): only a disconnect that removed something is a row (the Sheet and its editors stay).
    for (const r of rows) {
      await audit(tx, {
        actor: user,
        action: "settings.live_sheet_disconnected",
        target: { type: "settings", id: "live_sheet", label: "Live reporting Sheet" },
        before: { googleEmail: r.googleEmail },
      });
    }
    return rows;
  });
  return { wasConnected: updated.length > 0 };
}

// --- Access tokens ---------------------------------------------------------------------------

interface StoredGrant {
  id: string;
  refreshTokenEnc: string | null;
  accessTokenEnc: string | null;
  accessTokenExpiresAt: Date | null;
  needsReconnect: boolean;
}

interface Store {
  context: string;
  load(db: Database): Promise<StoredGrant | null>;
  markBroken(db: Database, rowId: string, message: string): Promise<void>;
  save(db: Database, rowId: string, values: { accessTokenEnc: string; accessTokenExpiresAt: Date; refreshTokenEnc?: string; scope?: string }): Promise<void>;
  scopes: readonly string[];
  notConnected: () => Error;
  reconnect: (message?: string) => Error;
  reconnectMessage: string;
}

function personStore(userId: string): Store {
  const mine = (rowId: string) => and(eq(googleSheetsConnections.id, rowId), eq(googleSheetsConnections.userId, userId));
  return {
    context: personTokenContext(userId),
    async load(db) {
      const [row] = await db.select().from(googleSheetsConnections).where(eq(googleSheetsConnections.userId, userId)).limit(1);
      return row ?? null;
    },
    async markBroken(db, rowId, message) {
      await db.update(googleSheetsConnections).set({ needsReconnect: true, lastError: message.slice(0, 300), updatedAt: new Date() }).where(mine(rowId));
    },
    async save(db, rowId, values) {
      await db.update(googleSheetsConnections).set({ ...values, updatedAt: new Date() }).where(mine(rowId));
    },
    scopes: PERSON_SHEETS_SCOPES,
    notConnected: () => new SheetsNotConnectedError(),
    reconnect: (message) => new SheetsReconnectError(message),
    reconnectMessage: SHEETS_RECONNECT_MESSAGE,
  };
}

/** The live Sheet isn't connected (or needs connecting again); the job says so and stops. */
export class LiveSheetNotConnectedError extends NotConfiguredError {
  constructor(message = `The live Sheet isn't connected. ${LIVE_SHEET_ACCOUNT} connects it on Settings.`) {
    super(message);
    this.name = "LiveSheetNotConnectedError";
  }
}

const liveStore: Store = {
  context: LIVE_TOKEN_CONTEXT,
  async load(db) {
    const [row] = await db.select().from(liveSheet).limit(1);
    return row ?? null;
  },
  async markBroken(db, rowId, message) {
    await db.update(liveSheet).set({ needsReconnect: true, lastError: message.slice(0, 300), updatedAt: new Date() }).where(eq(liveSheet.id, rowId));
  },
  async save(db, rowId, values) {
    await db.update(liveSheet).set({ ...values, updatedAt: new Date() }).where(eq(liveSheet.id, rowId));
  },
  scopes: LIVE_SHEET_SCOPES,
  notConnected: () => new LiveSheetNotConnectedError(),
  reconnect: (message) => new LiveSheetNotConnectedError(message ?? LIVE_SHEET_RECONNECT_MESSAGE),
  reconnectMessage: LIVE_SHEET_RECONNECT_MESSAGE,
};

async function accessToken(
  db: Database,
  client: GoogleClient,
  store: Store,
  { force = false, now = Date.now() }: { force?: boolean; now?: number },
): Promise<{ token: string; rowId: string }> {
  const row = await store.load(db);
  if (!row || !row.refreshTokenEnc) throw store.notConnected();
  if (row.needsReconnect) throw store.reconnect();
  if (!force && row.accessTokenEnc && row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS > now) {
    try {
      return { token: decryptToken(row.accessTokenEnc, store.context), rowId: row.id };
    } catch {
      // Unreadable: a fresh one below.
    }
  }
  let refreshToken: string;
  try {
    refreshToken = decryptToken(row.refreshTokenEnc, store.context);
  } catch {
    const message = "The CRM can't read the stored Google Sheets permission any more (the server's key changed). Connect again on Settings.";
    await store.markBroken(db, row.id, message);
    throw store.reconnect(message);
  }
  let grant;
  try {
    grant = await client.refresh(refreshToken);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "invalid_grant") {
      await store.markBroken(db, row.id, store.reconnectMessage);
      throw store.reconnect();
    }
    throw error;
  }
  if (grant.scope && !hasScopes(grant.scope, store.scopes)) {
    const message = "The CRM's permission no longer covers Google Sheets. Connect again on Settings, leaving every box on Google's page ticked.";
    await store.markBroken(db, row.id, message);
    throw store.reconnect(message);
  }
  await store.save(db, row.id, {
    accessTokenEnc: encryptToken(grant.accessToken, store.context),
    accessTokenExpiresAt: new Date(now + grant.expiresIn * 1000),
    ...(grant.refreshToken ? { refreshTokenEnc: encryptToken(grant.refreshToken, store.context) } : {}),
    ...(grant.scope ? { scope: grant.scope } : {}),
  });
  return { token: grant.accessToken, rowId: row.id };
}

async function withStore<T>(db: Database, store: Store, work: (token: string, sheets: SheetsClient) => Promise<T>, deps: Deps): Promise<T> {
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  const sheets = deps.sheets === undefined ? currentSheetsClient() : deps.sheets;
  if (!client || !sheets) throw new NotConfiguredError("Google isn't set up on this server: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are needed.");
  const now = (deps.now ?? Date.now)();
  let access = await accessToken(db, client, store, { now });
  try {
    return await work(access.token, sheets);
  } catch (error) {
    if (error instanceof GoogleApiError && error.kind === "insufficient_scope") {
      await store.markBroken(db, access.rowId, error.message);
      throw store.reconnect(error.message);
    }
    if (!(error instanceof GoogleApiError && error.kind === "unauthorized")) throw error;
  }
  access = await accessToken(db, client, store, { now, force: true });
  try {
    return await work(access.token, sheets);
  } catch (error) {
    if (error instanceof GoogleApiError && (error.kind === "unauthorized" || error.kind === "insufficient_scope")) {
      await store.markBroken(db, access.rowId, store.reconnectMessage);
      throw store.reconnect();
    }
    throw error;
  }
}

/**
 * Runs `work` with the person's own Sheets token; a 401 is tried once more
 * with a fresh token. Throws SheetsNotConnectedError / SheetsReconnectError.
 * `work` may run twice (after a 401), so it must be safe to repeat: the
 * export's first request creates the spreadsheet and a 401 there created nothing.
 */
export async function withPersonSheets<T>(
  db: Database,
  user: CurrentUser,
  work: (token: string, sheets: SheetsClient, googleEmail: string) => Promise<T>,
  deps: Deps = {},
): Promise<T> {
  const [row] = await db
    .select({ email: googleSheetsConnections.googleEmail })
    .from(googleSheetsConnections)
    .where(eq(googleSheetsConnections.userId, user.id))
    .limit(1);
  if (!row) throw new SheetsNotConnectedError();
  // An address removed from the person since they connected: that Google account isn't theirs any more.
  if (!signInEmailsOf(user).includes(row.email.toLowerCase())) {
    throw new SheetsReconnectError("The Google account you connected for Google Sheets isn't one of your sign-in addresses any more. Connect again on Settings.");
  }
  return withStore(db, personStore(user.id), (token, sheets) => work(token, sheets, row.email), deps);
}

/** Runs `work` with the live Sheet's token (the job). Throws LiveSheetNotConnectedError when there is none or it needs reconnecting. */
export async function withLiveSheet<T>(db: Database, work: (token: string, sheets: SheetsClient) => Promise<T>, deps: Deps = {}): Promise<T> {
  return withStore(db, liveStore, work, deps);
}
