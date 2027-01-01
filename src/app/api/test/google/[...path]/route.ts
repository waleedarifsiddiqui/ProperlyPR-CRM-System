import { createHash, randomBytes } from "node:crypto";
import { connection } from "next/server";
import {
  addFakeSent,
  createFakeMailbox,
  deliverFakeMail,
  expireFakeHistory,
  fakeHistoryPage,
  fakeMessage,
  fakeMessageList,
  fakeProfile,
  type FakeDelivery,
  type FakeMailbox,
} from "@/server/fake-gmail-mailbox";
import {
  createFakeCalendar,
  FAKE_API_DISABLED_BODY,
  fakeAddBusy,
  fakeCancelInGoogle,
  fakeDeleteEvent,
  fakeEventIdTaken,
  fakeFaults,
  fakeFreeBusy,
  fakeGetEvent,
  fakeInsertEvent,
  fakeMoveEvent,
  fakePatchEvent,
  fakeRespond,
  takeReadFault,
  takeWriteFault,
  type FakeCalendar,
} from "@/server/fake-google-calendar";
import {
  canOpen,
  createFakeSheets,
  fakeAddPermission,
  fakeBatchUpdate,
  fakeCreate,
  fakeGet,
  fakeListPermissions,
  fakeReadValues,
  fakeRemovePermission,
  fakeSeed,
  fakeWriteValues,
  type FakeSheets,
} from "@/server/fake-google-sheets";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * A fake Google (OAuth 2.0 and Gmail's send) for the end-to-end tests only
 * (unit 2.10; see src/server/test-routes.ts: a production build compiles
 * this to "not found"). The Playwright server points `GOOGLE_API_BASE_URL`
 * here (src/server/google-api.ts honours it only where the test routes are
 * on), so "Connect Gmail" and sending run end to end without ever reaching
 * accounts.google.com or gmail.googleapis.com.
 *
 * What Google does, as far as the CRM uses it:
 * - GET  /api/test/google/o/oauth2/v2/auth   the consent screen: answers at once with a redirect to
 *                                            `redirect_uri?code=…&state=…&scope=…` (as `login_hint`, granting
 *                                            what was asked), or as a test set up with `test/consent`
 * - POST /api/test/google/token              `authorization_code` (client secret, redirect URI and the PKCE
 *                                            verifier checked) → access, refresh and ID token; `refresh_token`
 *                                            → a new access token, or 400 `invalid_grant` once revoked
 * - POST /api/test/google/revoke             `token=` → the grant is revoked
 * - POST /api/test/google/gmail/v1/users/me/messages/send
 *                                            Bearer access token, `{ raw, threadId? }` → `{ id, threadId, labelIds }`;
 *                                            401 for an unknown, expired or revoked token
 * - Unit 5.4, reading (gmail.readonly; 403 without it), over a pretend inbox per account
 *   (src/server/fake-gmail-mailbox.ts; sends are filed there under SENT):
 *   GET .../gmail/v1/users/me/profile, .../history, .../messages (list), .../messages/{id}
 *
 * For the tests:
 * - POST /api/test/google/test/consent    `{ loginHint, as?, deny?, dropScope?, dropReadScope?, noRefresh? }`:
 *                                         how the next consent for that `login_hint` goes (once)
 * - POST /api/test/google/test/revoke     `{ email }`: the person removed the CRM at Google
 * - POST /api/test/google/test/expire     `{ email }`: their access tokens expire now
 * - POST /api/test/google/test/inbox      `{ account, from, subject, text, threadId?, inReplyTo?, ... }`: an
 *                                         email arrives in that account's inbox → `{ id, threadId, messageId }`
 * - POST /api/test/google/test/expire-history `{ email }`: that inbox's old history ids answer 404 from now on
 * - GET  /api/test/google/test/state      the messages sent (headers and body decoded), the grants, the
 *                                         requests (no secrets)
 *
 * Unit 5.6, each person's own primary calendar (src/server/fake-google-calendar.ts), with their own
 * token (calendar.events for events, calendar.events.freebusy for free/busy; 403 without):
 *   POST .../calendar/v3/freeBusy, POST .../calendar/v3/calendars/primary/events,
 *   GET | PATCH | DELETE .../calendar/v3/calendars/primary/events/{id}
 * and for the tests:
 * - POST /api/test/google/test/calendar-api   `{ disabled }`: the Calendar API answers 403 accessNotConfigured
 * - POST /api/test/google/test/calendar/busy  `{ email, start, end }`: something else on their calendar
 * - POST /api/test/google/test/calendar/move  `{ email, eventId, start, end }`: moved in Google Calendar
 * - POST /api/test/google/test/calendar/cancel `{ email, eventId }`: deleted in Google Calendar
 * - POST /api/test/google/test/calendar/respond `{ email, eventId, guest, response }`: a guest answered
 * - GET  /api/test/google/test/calendar/state?email=  that calendar's events and the emails Google sent
 * Consent takes `dropCalendarScope` too (Google's calendar boxes unticked).
 *
 * Unit 6.5, Google Sheets and Drive permissions (src/server/fake-google-sheets.ts), with the token owner's
 * scopes (`drive.file` covers only files made through the API; `spreadsheets[.readonly]` any file they can open):
 *   POST .../sheets/v4/spreadsheets, GET .../sheets/v4/spreadsheets/{id}, GET .../values/{range},
 *   POST .../spreadsheets/{id}/values:batchUpdate, POST .../spreadsheets/{id}:batchUpdate,
 *   GET | POST .../drive/v3/files/{id}/permissions, DELETE .../drive/v3/files/{id}/permissions/{pid}
 * and for the tests:
 * - POST /api/test/google/test/sheets/seed    `{ owner, title, tabs: [{ title, values }], shareWith? }` → `{ id, url }`
 * - POST /api/test/google/test/sheets/delete  `{ id }`: the file was deleted in Drive
 * - GET  /api/test/google/test/sheets/state   every spreadsheet (tabs, cells, permissions) and every write
 * Consent takes `dropSheetsScope` too (the Sheets boxes unticked).
 *
 * Everything is kept in memory for the life of the dev server.
 */

const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const CALENDAR_FREEBUSY_SCOPE = "https://www.googleapis.com/auth/calendar.events.freebusy";
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const SHEETS_READ_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";

interface FakeCode {
  email: string;
  scopes: string[];
  clientId: string;
  redirectUri: string;
  challenge: string;
  noRefresh: boolean;
  used: boolean;
}

interface FakeGrant {
  email: string;
  sub: string;
  scopes: string[];
  refreshToken: string;
  revoked: boolean;
}

interface FakeAccess {
  grant: FakeGrant;
  expiresAt: number;
}

interface FakeSent {
  id: string;
  threadId: string;
  /** The account whose token sent it. */
  account: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  headers: Record<string, string>;
  at: string;
  /** Unit 5.4: the thread the CRM asked to send into (a reply), or null. */
  askedThreadId: string | null;
}

interface FakeConsent {
  as?: string;
  deny?: boolean;
  dropScope?: boolean;
  dropReadScope?: boolean;
  dropCalendarScope?: boolean;
  dropSheetsScope?: boolean;
  noRefresh?: boolean;
}

interface FakeState {
  codes: Record<string, FakeCode>;
  grants: FakeGrant[];
  access: Record<string, FakeAccess>;
  consent: Record<string, FakeConsent>;
  sent: FakeSent[];
  requests: { method: string; path: string; params: Record<string, string> }[];
  boxes: Record<string, FakeMailbox>;
  calendars: Record<string, FakeCalendar>;
  calendarApiDisabled: boolean;
  sheets: FakeSheets;
}

const store = globalThis as unknown as { __fakeGoogle?: FakeState };
function state(): FakeState {
  store.__fakeGoogle ??= {
    codes: {},
    grants: [],
    access: {},
    consent: {},
    sent: [],
    requests: [],
    boxes: {},
    calendars: {},
    calendarApiDisabled: false,
    sheets: createFakeSheets(),
  };
  store.__fakeGoogle.boxes ??= {};
  store.__fakeGoogle.calendars ??= {};
  store.__fakeGoogle.calendarApiDisabled ??= false;
  store.__fakeGoogle.sheets ??= createFakeSheets();
  return store.__fakeGoogle;
}

function calendarOf(s: FakeState, account: string): FakeCalendar {
  const key = account.toLowerCase();
  s.calendars[key] ??= createFakeCalendar(key);
  return s.calendars[key];
}

function boxOf(s: FakeState, account: string): FakeMailbox {
  const key = account.toLowerCase();
  s.boxes[key] ??= createFakeMailbox(key);
  return s.boxes[key];
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const token = () => randomBytes(24).toString("base64url");
const subFor = (email: string) => createHash("sha256").update(email).digest("hex").slice(0, 21);

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function readForm(request: Request): Promise<URLSearchParams> {
  try {
    return new URLSearchParams(await request.text());
  } catch {
    return new URLSearchParams();
  }
}

/** Unsigned, like nothing Google would send, but the CRM reads only the payload of a token it got over TLS. */
function idToken(email: string, clientId: string, sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const domain = email.split("@")[1] ?? "";
  const payload: Record<string, unknown> = {
    iss: "https://accounts.google.com",
    aud: clientId,
    sub,
    email,
    email_verified: true,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  if (domain !== "gmail.com") payload.hd = domain;
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(payload)}.fake-signature`;
}

function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (_, b64: string) => Buffer.from(b64, "base64").toString("utf8"));
}

function parseMessage(raw: string): { headers: Record<string, string>; body: string } {
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const split = text.indexOf("\r\n\r\n");
  const head = split === -1 ? text : text.slice(0, split);
  const rest = split === -1 ? "" : text.slice(split + 4);
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r\n[ \t]/g, " ").split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = decodeWords(line.slice(colon + 1).trim());
  }
  const body = /base64/i.test(headers["content-transfer-encoding"] ?? "")
    ? Buffer.from(rest.replace(/\s+/g, ""), "base64").toString("utf8")
    : rest;
  return { headers, body: body.replace(/\r\n/g, "\n") };
}

function grantForToken(s: FakeState, value: string): FakeGrant | null {
  return s.grants.find((g) => g.refreshToken === value) ?? s.access[value]?.grant ?? null;
}

async function handle(request: Request, path: string[]): Promise<Response> {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const route = path.join("/");
  const s = state();
  const method = request.method;
  const clientId = process.env.GOOGLE_CLIENT_ID ?? "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET ?? "";

  // --- For the tests -------------------------------------------------------------
  if (route === "test/state" && method === "GET") {
    return json({
      sent: s.sent,
      grants: s.grants.map((g) => ({ email: g.email, scopes: g.scopes, revoked: g.revoked })),
      requests: s.requests,
    });
  }
  if (route === "test/consent" && method === "POST") {
    const body = await readJson(request);
    const hint = typeof body.loginHint === "string" ? body.loginHint.toLowerCase() : "";
    if (!hint) return json({ error: "loginHint is required" }, 400);
    s.consent[hint] = {
      as: typeof body.as === "string" ? body.as.toLowerCase() : undefined,
      deny: body.deny === true,
      dropScope: body.dropScope === true,
      dropReadScope: body.dropReadScope === true,
      dropCalendarScope: body.dropCalendarScope === true,
      dropSheetsScope: body.dropSheetsScope === true,
      noRefresh: body.noRefresh === true,
    };
    return json({ ok: true });
  }
  // Unit 6.5: the Sheets side for the tests.
  if (route === "test/sheets/seed" && method === "POST") {
    const body = await readJson(request);
    const owner = str(body.owner);
    if (!owner) return json({ error: "owner is required" }, 400);
    const tabs = (Array.isArray(body.tabs) ? body.tabs : []).map((t: unknown, i: number) => {
      const r = (t && typeof t === "object" ? t : {}) as Record<string, unknown>;
      const values = (Array.isArray(r.values) ? r.values : []).map((row: unknown) => (Array.isArray(row) ? row.map((c) => String(c ?? "")) : []));
      return { title: str(r.title) ?? `Sheet${i + 1}`, values };
    });
    const shareWith = (Array.isArray(body.shareWith) ? body.shareWith : []).filter((e): e is string => typeof e === "string");
    return json(fakeSeed(s.sheets, { owner, title: str(body.title) ?? "Untitled spreadsheet", tabs: tabs.length ? tabs : [{ title: "Sheet1", values: [] }], shareWith }));
  }
  if (route === "test/sheets/delete" && method === "POST") {
    const body = await readJson(request);
    const fileId = str(body.id) ?? "";
    const existed = Boolean(s.sheets.files[fileId]);
    delete s.sheets.files[fileId];
    return json({ ok: existed });
  }
  if (route === "test/sheets/state" && method === "GET") {
    return json({ files: Object.values(s.sheets.files), writes: s.sheets.writes });
  }
  // Unit 5.6: the calendar side for the tests.
  if (route === "test/calendar-api" && method === "POST") {
    const body = await readJson(request);
    s.calendarApiDisabled = body.disabled === true;
    return json({ ok: true });
  }
  if (route.startsWith("test/calendar/") && method === "POST") {
    const body = await readJson(request);
    const email = str(body.email);
    if (!email) return json({ error: "email is required" }, 400);
    const cal = calendarOf(s, email);
    const eventId = str(body.eventId) ?? "";
    const what = route.slice("test/calendar/".length);
    if (what === "busy" && str(body.start) && str(body.end)) {
      fakeAddBusy(cal, String(body.start), String(body.end));
      return json({ ok: true });
    }
    if (what === "move" && str(body.start) && str(body.end)) return json({ ok: fakeMoveEvent(cal, eventId, String(body.start), String(body.end)) });
    if (what === "cancel") return json({ ok: fakeCancelInGoogle(cal, eventId) });
    if (what === "respond") return json({ ok: fakeRespond(cal, eventId, str(body.guest) ?? "", str(body.response) ?? "accepted") });
    // Unit 8.4: the next insert makes its event and then answers `status` (default 504, Google's answer lost);
    // `reads`: that many following event reads fail with 503.
    if (what === "faults") {
      const faults = fakeFaults(cal);
      if (typeof body.afterWrite === "number") faults.afterWrite.push(body.afterWrite);
      if (typeof body.reads === "number") faults.reads = body.reads;
      if (body.clear === true) {
        faults.afterWrite = [];
        faults.reads = 0;
      }
      return json({ ok: true, faults });
    }
    return json({ error: "unknown calendar test action" }, 400);
  }
  if (route === "test/calendar/state" && method === "GET") {
    const email = new URL(request.url).searchParams.get("email") ?? "";
    const cal = calendarOf(s, email);
    return json({ events: cal.events, notices: cal.notices });
  }
  if (route === "test/inbox" && method === "POST") {
    const body = await readJson(request);
    const account = str(body.account);
    const from = str(body.from);
    if (!account || !from) return json({ error: "account and from are required" }, 400);
    const mail: FakeDelivery = {
      from,
      to: str(body.to),
      subject: typeof body.subject === "string" ? body.subject : "",
      text: typeof body.text === "string" ? body.text : "",
      html: str(body.html),
      replyTo: str(body.replyTo),
      threadId: str(body.threadId) ?? null,
      inReplyTo: str(body.inReplyTo) ?? null,
      references: str(body.references) ?? null,
      headers: body.headers && typeof body.headers === "object" ? (body.headers as Record<string, string>) : undefined,
      labels: Array.isArray(body.labels) ? body.labels.filter((l): l is string => typeof l === "string") : undefined,
      attachments: Array.isArray(body.attachments) ? body.attachments.filter((a): a is string => typeof a === "string") : undefined,
    };
    return json(deliverFakeMail(boxOf(s, account), mail));
  }
  if (route === "test/expire-history" && method === "POST") {
    const body = await readJson(request);
    const email = str(body.email);
    if (!email) return json({ error: "email is required" }, 400);
    expireFakeHistory(boxOf(s, email));
    return json({ ok: true });
  }
  if ((route === "test/revoke" || route === "test/expire") && method === "POST") {
    const body = await readJson(request);
    const email = typeof body.email === "string" ? body.email.toLowerCase() : "";
    for (const grant of s.grants) if (grant.email === email && route === "test/revoke") grant.revoked = true;
    for (const access of Object.values(s.access)) if (access.grant.email === email) access.expiresAt = 0;
    return json({ ok: true });
  }

  // --- Google ----------------------------------------------------------------------
  if (route === "o/oauth2/v2/auth" && method === "GET") {
    const params = new URL(request.url).searchParams;
    s.requests.push({ method, path: route, params: Object.fromEntries(params) });
    const redirectUri = params.get("redirect_uri") ?? "";
    const stateParam = params.get("state") ?? "";
    if (params.get("client_id") !== clientId || !redirectUri) return json({ error: "invalid_request" }, 400);
    const back = new URL(redirectUri);
    const hint = (params.get("login_hint") ?? "").toLowerCase();
    const consent = s.consent[hint] ?? {};
    delete s.consent[hint];
    if (consent.deny) {
      back.searchParams.set("error", "access_denied");
      back.searchParams.set("state", stateParam);
      return Response.redirect(back.toString(), 302);
    }
    const requested = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
    const scopes = requested.filter(
      (x) =>
        !(consent.dropScope && x === SEND_SCOPE) &&
        !(consent.dropReadScope && x === READ_SCOPE) &&
        !(consent.dropCalendarScope && (x === CALENDAR_EVENTS_SCOPE || x === CALENDAR_FREEBUSY_SCOPE)) &&
        !(consent.dropSheetsScope && (x === SHEETS_SCOPE || x === SHEETS_READ_SCOPE)),
    );
    const code = token();
    s.codes[code] = {
      email: consent.as ?? hint,
      scopes,
      clientId,
      redirectUri,
      challenge: params.get("code_challenge") ?? "",
      noRefresh: consent.noRefresh === true,
      used: false,
    };
    back.searchParams.set("code", code);
    back.searchParams.set("state", stateParam);
    back.searchParams.set("scope", scopes.join(" "));
    return Response.redirect(back.toString(), 302);
  }

  if (route === "token" && method === "POST") {
    const form = await readForm(request);
    s.requests.push({ method, path: route, params: { grant_type: form.get("grant_type") ?? "" } });
    if (form.get("client_id") !== clientId || form.get("client_secret") !== clientSecret) {
      return json({ error: "invalid_client", error_description: "The OAuth client was not found." }, 401);
    }
    if (form.get("grant_type") === "authorization_code") {
      const code = s.codes[form.get("code") ?? ""];
      const verifier = form.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!code || code.used || code.redirectUri !== form.get("redirect_uri") || code.challenge !== challenge) {
        return json({ error: "invalid_grant", error_description: "Bad Request" }, 400);
      }
      code.used = true;
      const grant: FakeGrant = { email: code.email, sub: subFor(code.email), scopes: code.scopes, refreshToken: token(), revoked: false };
      s.grants.push(grant);
      const access = token();
      s.access[access] = { grant, expiresAt: Date.now() + 3599_000 };
      return json({
        access_token: access,
        expires_in: 3599,
        ...(code.noRefresh ? {} : { refresh_token: grant.refreshToken }),
        scope: code.scopes.join(" "),
        token_type: "Bearer",
        id_token: idToken(code.email, clientId, grant.sub),
      });
    }
    if (form.get("grant_type") === "refresh_token") {
      const grant = s.grants.find((g) => g.refreshToken === form.get("refresh_token"));
      if (!grant || grant.revoked) return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
      const access = token();
      s.access[access] = { grant, expiresAt: Date.now() + 3599_000 };
      return json({ access_token: access, expires_in: 3599, scope: grant.scopes.join(" "), token_type: "Bearer" });
    }
    return json({ error: "unsupported_grant_type" }, 400);
  }

  if (route === "revoke" && method === "POST") {
    const form = await readForm(request);
    s.requests.push({ method, path: route, params: {} });
    const grant = grantForToken(s, form.get("token") ?? "");
    if (!grant) return json({ error: "invalid_token" }, 400);
    grant.revoked = true;
    return json({});
  }

  if (route === "gmail/v1/users/me/messages/send" && method === "POST") {
    s.requests.push({ method, path: route, params: {} });
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const access = s.access[bearer];
    if (!access || access.expiresAt < Date.now() || access.grant.revoked) {
      return json({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }, 401);
    }
    if (!access.grant.scopes.includes(SEND_SCOPE)) {
      return json(
        { error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
        403,
      );
    }
    const body = await readJson(request);
    if (typeof body.raw !== "string" || !body.raw) return json({ error: { code: 400, message: "Invalid raw" } }, 400);
    const { headers, body: text } = parseMessage(body.raw);
    const askedThreadId = str(body.threadId) ?? null;
    const filed = addFakeSent(boxOf(s, access.grant.email), { headers, body: text, threadId: askedThreadId });
    const sent: FakeSent = {
      id: filed.id,
      threadId: filed.threadId,
      account: access.grant.email,
      from: headers.from ?? "",
      to: headers.to ?? "",
      subject: headers.subject ?? "",
      body: text,
      headers: { ...headers, "message-id": filed.messageId },
      at: new Date().toISOString(),
      askedThreadId,
    };
    s.sent.push(sent);
    return json({ id: filed.id, threadId: filed.threadId, labelIds: ["SENT"] });
  }

  // Unit 5.4: reading the inbox (gmail.readonly).
  if (route.startsWith("gmail/v1/users/me/") && method === "GET") {
    const url = new URL(request.url);
    s.requests.push({ method, path: route.replace(/messages\/[^/]+$/, "messages/{id}"), params: {} });
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const access = s.access[bearer];
    if (!access || access.expiresAt < Date.now() || access.grant.revoked) {
      return json({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }, 401);
    }
    if (!access.grant.scopes.includes(READ_SCOPE)) {
      return json(
        { error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
        403,
      );
    }
    const box = boxOf(s, access.grant.email);
    const rest = route.slice("gmail/v1/users/me/".length);
    const q = url.searchParams;
    const max = Number(q.get("maxResults") ?? 100);
    if (rest === "profile") return json(fakeProfile(box));
    if (rest === "history") {
      const page = fakeHistoryPage(box, { startHistoryId: q.get("startHistoryId") ?? "", pageToken: q.get("pageToken"), maxResults: max });
      return page ? json(page) : json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, 404);
    }
    if (rest === "messages") return json(fakeMessageList(box, { q: q.get("q"), maxResults: max, pageToken: q.get("pageToken") }));
    const one = /^messages\/([^/]+)$/.exec(rest);
    if (one) {
      const message = fakeMessage(box, decodeURIComponent(one[1]), { format: q.get("format") ?? "full", metadataHeaders: q.getAll("metadataHeaders") });
      return message ? json(message) : json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, 404);
    }
  }

  // Unit 5.6: Google Calendar, on the token owner's own primary calendar.
  if (route.startsWith("calendar/v3/")) {
    const url = new URL(request.url);
    s.requests.push({ method, path: route.replace(/events\/[^/]+$/, "events/{id}"), params: {} });
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const access = s.access[bearer];
    if (!access || access.expiresAt < Date.now() || access.grant.revoked) {
      return json({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }, 401);
    }
    if (s.calendarApiDisabled) return json(FAKE_API_DISABLED_BODY, 403);
    const rest = route.slice("calendar/v3/".length);
    const needed = rest === "freeBusy" ? CALENDAR_FREEBUSY_SCOPE : CALENDAR_EVENTS_SCOPE;
    if (!access.grant.scopes.includes(needed)) {
      return json(
        { error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
        403,
      );
    }
    const cal = calendarOf(s, access.grant.email);
    const q = url.searchParams;
    const notFound = () => json({ error: { code: 404, message: "Not Found" } }, 404);
    if (rest === "freeBusy" && method === "POST") {
      const body = await readJson(request);
      return json(fakeFreeBusy(cal, { timeMin: String(body.timeMin ?? ""), timeMax: String(body.timeMax ?? "") }));
    }
    if (rest === "calendars/primary/events" && method === "POST") {
      const body = await readJson(request);
      // Unit 8.4: an id the client chose that is taken already: Google's 409.
      if (fakeEventIdTaken(cal, body.id)) return json({ error: { code: 409, message: "The requested identifier already exists.", status: "ALREADY_EXISTS" } }, 409);
      const event = fakeInsertEvent(cal, body, { sendUpdates: q.get("sendUpdates"), conferenceDataVersion: q.get("conferenceDataVersion") });
      if (!event) return json({ error: { code: 400, message: "Bad Request" } }, 400);
      // Unit 8.4: the event is made, but the answer is lost (a 5xx in place of it).
      const fault = takeWriteFault(cal);
      if (fault !== null) return json({ error: { code: typeof fault === "number" ? fault : 504, message: "Backend Error" } }, typeof fault === "number" ? fault : 504);
      return json(event);
    }
    const one = /^calendars\/primary\/events\/([^/]+)$/.exec(rest);
    if (one) {
      const eventId = decodeURIComponent(one[1]);
      if (method === "GET") {
        // Unit 8.4: a read the test made fail.
        if (takeReadFault(cal)) return json({ error: { code: 503, message: "Backend Error" } }, 503);
        const event = fakeGetEvent(cal, eventId);
        return event ? json(event) : notFound();
      }
      if (method === "PATCH") {
        const event = fakePatchEvent(cal, eventId, await readJson(request), q.get("sendUpdates"));
        return event ? json(event) : notFound();
      }
      if (method === "DELETE") {
        return fakeDeleteEvent(cal, eventId, q.get("sendUpdates")) === "deleted"
          ? new Response(null, { status: 204 })
          : json({ error: { code: 410, message: "Resource has been deleted" } }, 410);
      }
    }
  }

  // Unit 6.5: Google Sheets v4 and Drive v3 permissions, as the token's owner.
  if (route.startsWith("sheets/v4/") || route.startsWith("drive/v3/")) {
    const url = new URL(request.url);
    s.requests.push({
      method,
      path: route.replace(/spreadsheets\/[^/:]+/, "spreadsheets/{id}").replace(/files\/[^/]+/, "files/{id}").replace(/permissions\/[^/]+$/, "permissions/{pid}").replace(/values\/.+$/, "values/{range}"),
      params: {},
    });
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const access = s.access[bearer];
    if (!access || access.expiresAt < Date.now() || access.grant.revoked) {
      return json({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }, 401);
    }
    const account = access.grant.email;
    const scopes = access.grant.scopes;
    const insufficient = () =>
      json(
        { error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
        403,
      );
    const denied = () => json({ error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }, 403);
    const missing = () => json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, 404);
    const bad = (message: string) => json({ error: { code: 400, message, status: "INVALID_ARGUMENT" } }, 400);
    const viaDriveFile = (appCreated: boolean) => scopes.includes(DRIVE_FILE_SCOPE) && appCreated;
    const mayRead = (appCreated: boolean) => scopes.includes(SHEETS_SCOPE) || scopes.includes(SHEETS_READ_SCOPE) || viaDriveFile(appCreated);
    const mayWrite = (appCreated: boolean) => scopes.includes(SHEETS_SCOPE) || viaDriveFile(appCreated);

    if (route === "sheets/v4/spreadsheets" && method === "POST") {
      if (!scopes.includes(DRIVE_FILE_SCOPE) && !scopes.includes(SHEETS_SCOPE)) return insufficient();
      return json(fakeCreate(s.sheets, account, await readJson(request)));
    }
    const sheetMatch = /^sheets\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(route);
    if (sheetMatch) {
      const file = s.sheets.files[decodeURIComponent(sheetMatch[1])];
      const rest = sheetMatch[2];
      if (!file) return missing();
      if (!canOpen(file, account)) return denied();
      if (rest === "" && method === "GET") return mayRead(file.appCreated) ? json(fakeGet(file)) : insufficient();
      const values = /^\/values\/(.+)$/.exec(rest);
      if (values && method === "GET") {
        if (!mayRead(file.appCreated)) return insufficient();
        const read = fakeReadValues(file, decodeURIComponent(values[1]));
        return read ? json(read) : bad(`Unable to parse range: ${decodeURIComponent(values[1])}`);
      }
      if (rest === "/values:batchUpdate" && method === "POST") {
        if (!mayWrite(file.appCreated)) return insufficient();
        const done = fakeWriteValues(s.sheets, file, account, await readJson(request));
        return "error" in done ? bad(done.error) : json({ spreadsheetId: file.id });
      }
      if (rest === ":batchUpdate" && method === "POST") {
        if (!mayWrite(file.appCreated)) return insufficient();
        const done = fakeBatchUpdate(file, await readJson(request));
        return "error" in done ? bad(done.error) : json({ spreadsheetId: file.id, replies: done.replies });
      }
    }
    const permMatch = /^drive\/v3\/files\/([^/]+)\/permissions(?:\/([^/]+))?$/.exec(route);
    if (permMatch) {
      const file = s.sheets.files[decodeURIComponent(permMatch[1])];
      if (!file) return missing();
      if (!scopes.includes(DRIVE_FILE_SCOPE) || !file.appCreated) return insufficient();
      if (file.owner !== account) return denied();
      if (!permMatch[2] && method === "GET") return json(fakeListPermissions(file));
      if (!permMatch[2] && method === "POST") {
        const added = fakeAddPermission(file, await readJson(request), url.searchParams.get("sendNotificationEmail") !== "false");
        return added ? json(added) : bad("Bad Request");
      }
      if (permMatch[2] && method === "DELETE") {
        return fakeRemovePermission(file, decodeURIComponent(permMatch[2])) ? new Response(null, { status: 204 }) : missing();
      }
    }
  }

  return json({ error: { code: 404, message: `No fake for ${method} ${route}` } }, 404);
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: Request, context: Context) {
  return handle(request, (await context.params).path);
}

export async function POST(request: Request, context: Context) {
  return handle(request, (await context.params).path);
}

/** Unit 5.6: Google Calendar's `events.patch`. */
export async function PATCH(request: Request, context: Context) {
  return handle(request, (await context.params).path);
}

/** Unit 5.6: Google Calendar's `events.delete`. */
export async function DELETE(request: Request, context: Context) {
  return handle(request, (await context.params).path);
}
