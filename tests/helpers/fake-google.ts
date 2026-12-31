import { randomBytes } from "node:crypto";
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
import { GoogleApiError, readGmailMessage, type GoogleClient, type TokenGrant } from "@/server/google-api";

/**
 * An in-memory Google for unit tests (unit 2.10): the `GoogleClient`
 * interface (consent, code exchange, refresh, revoke, Gmail send) over
 * arrays, recording every call. Nothing reaches Google.
 *
 * - `consent(email, options)` is what Google's consent screen would do:
 *   it returns a code for that account (with the scopes asked for, or
 *   without `gmail.send`, or without a refresh token).
 * - `revokeAll(email)` is the person removing the CRM at Google;
 *   `expireAccessTokens()` makes every access token expire.
 * - `failNextSend(error)` makes the next send throw `error`;
 *   `onRefresh` runs (once) when a token is refreshed.
 * - Unit 5.4: consent grants gmail.readonly too (`dropReadScope` leaves it
 *   out). Each account has a pretend inbox (src/server/fake-gmail-mailbox.ts):
 *   `deliver(account, mail)` puts an email in it, sends are filed there under
 *   SENT, `expireHistory(account)` makes old history ids answer 404, and
 *   `failNextRead(error)` makes the next read call throw.
 */

const SEND = "https://www.googleapis.com/auth/gmail.send";
const READ = "https://www.googleapis.com/auth/gmail.readonly";
export const FAKE_CLIENT_ID = "unit-test-client.apps.googleusercontent.com";

interface Grant {
  email: string;
  sub: string;
  scopes: string[];
  refreshToken: string;
  revoked: boolean;
}

export interface FakeSentMessage {
  account: string;
  raw: string;
  text: string;
  headers: Record<string, string>;
  body: string;
  /** Unit 5.4: the thread asked for, and the one Gmail filed it in. */
  askedThreadId: string | null;
  threadId: string;
  id: string;
}

export interface FakeGoogle extends GoogleClient {
  calls: { method: string; args: unknown[] }[];
  sent: FakeSentMessage[];
  grants: Grant[];
  consent(
    email: string,
    options?: {
      dropScope?: boolean;
      dropReadScope?: boolean;
      noRefresh?: boolean;
      hd?: string | null;
      aud?: string;
      verified?: boolean;
      /** Unit 5.6: more scopes granted (the Calendar ones). */
      extraScopes?: string[];
    },
  ): string;
  /** Unit 5.6: the account and scopes behind a live access token, or null (unknown, expired, revoked). */
  accountOf(accessToken: string): { email: string; scopes: string[] } | null;
  /** Unit 5.6: takes these scopes away from every grant of the account. */
  dropScopes(account: string, scopes: string[]): void;
  revokeAll(email: string): void;
  expireAccessTokens(): void;
  failNextSend(error: GoogleApiError): void;
  /** Unit 5.4: the next read call (profile, history, list, get) throws this. */
  failNextRead(error: GoogleApiError): void;
  /** Unit 5.4: every `getMessage` of this Gmail id throws this, until called again with null. */
  failMessage(id: string, error: GoogleApiError | null): void;
  /** Unit 5.4: an account's pretend inbox. */
  mailbox(account: string): FakeMailbox;
  deliver(account: string, mail: FakeDelivery): { id: string; threadId: string; messageId: string };
  expireHistory(account: string): void;
  /** Takes gmail.readonly away from every grant of the account (a narrowed permission). */
  dropRead(account: string): void;
  onRefresh: (() => Promise<void> | void) | null;
  /** The recorded calls of one method. */
  callsOf(method: string): { method: string; args: unknown[] }[];
}

function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (_, b64: string) => Buffer.from(b64, "base64").toString("utf8"));
}

export function parseRaw(raw: string): { text: string; headers: Record<string, string>; body: string } {
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const split = text.indexOf("\r\n\r\n");
  const headers: Record<string, string> = {};
  for (const line of text.slice(0, split).replace(/\r\n[ \t]/g, " ").split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = decodeWords(line.slice(colon + 1).trim());
  }
  const body = Buffer.from(text.slice(split + 4).replace(/\s+/g, ""), "base64").toString("utf8").replace(/\r\n/g, "\n");
  return { text, headers, body };
}

export function createFakeGoogle(clientId = FAKE_CLIENT_ID): FakeGoogle {
  const codes = new Map<string, { email: string; scopes: string[]; noRefresh: boolean; hd: string | null; aud: string; verified: boolean }>();
  const access = new Map<string, { grant: Grant; expired: boolean }>();
  const sendFailures: GoogleApiError[] = [];
  const readFailures: GoogleApiError[] = [];
  const messageFailures = new Map<string, GoogleApiError>();
  const boxes = new Map<string, FakeMailbox>();
  const token = () => randomBytes(18).toString("base64url");
  const boxOf = (account: string) => {
    const key = account.toLowerCase();
    let box = boxes.get(key);
    if (!box) {
      box = createFakeMailbox(key);
      boxes.set(key, box);
    }
    return box;
  };
  /** The mailbox a read token may read, or the error Gmail would answer with. */
  const reader = (method: string, accessToken: string, args: unknown[]): FakeMailbox => {
    fake.calls.push({ method, args });
    const failure = readFailures.shift();
    if (failure) throw failure;
    const entry = access.get(accessToken);
    if (!entry || entry.expired || entry.grant.revoked) throw new GoogleApiError("unauthorized", "Gmail didn't accept the CRM's permission.", 401);
    if (!entry.grant.scopes.includes(READ)) {
      throw new GoogleApiError("insufficient_scope", "The CRM's permission doesn't cover reading the mailbox.", 403);
    }
    return boxOf(entry.grant.email);
  };

  const fake: FakeGoogle = {
    clientId,
    calls: [],
    sent: [],
    grants: [],
    onRefresh: null,
    callsOf(method) {
      return fake.calls.filter((c) => c.method === method);
    },
    consent(email, options = {}) {
      const code = token();
      const domain = email.split("@")[1] ?? "";
      codes.set(code, {
        email: email.toLowerCase(),
        scopes: [
          "openid",
          "https://www.googleapis.com/auth/userinfo.email",
          ...(options.dropScope ? [] : [SEND]),
          ...(options.dropReadScope ? [] : [READ]),
          ...(options.extraScopes ?? []),
        ],
        noRefresh: options.noRefresh === true,
        hd: options.hd === undefined ? (domain === "gmail.com" ? null : domain) : options.hd,
        aud: options.aud ?? clientId,
        verified: options.verified ?? true,
      });
      return code;
    },
    revokeAll(email) {
      for (const grant of fake.grants) if (grant.email === email.toLowerCase()) grant.revoked = true;
    },
    expireAccessTokens() {
      for (const entry of access.values()) entry.expired = true;
    },
    failNextSend(error) {
      sendFailures.push(error);
    },
    failNextRead(error) {
      readFailures.push(error);
    },
    failMessage(id, error) {
      if (error) messageFailures.set(id, error);
      else messageFailures.delete(id);
    },
    mailbox(account) {
      return boxOf(account);
    },
    deliver(account, mail) {
      return deliverFakeMail(boxOf(account), mail);
    },
    expireHistory(account) {
      expireFakeHistory(boxOf(account));
    },
    dropRead(account) {
      for (const grant of fake.grants) if (grant.email === account.toLowerCase()) grant.scopes = grant.scopes.filter((s) => s !== READ);
    },
    accountOf(accessToken) {
      const entry = access.get(accessToken);
      if (!entry || entry.expired || entry.grant.revoked) return null;
      return { email: entry.grant.email, scopes: entry.grant.scopes };
    },
    dropScopes(account, scopes) {
      for (const grant of fake.grants) if (grant.email === account.toLowerCase()) grant.scopes = grant.scopes.filter((s) => !scopes.includes(s));
    },

    authorizeUrl(params) {
      const url = new URL("https://accounts.example.test/o/oauth2/v2/auth");
      for (const [key, value] of Object.entries({
        client_id: clientId,
        redirect_uri: params.redirectUri,
        scope: params.scopes.join(" "),
        state: params.state,
        login_hint: params.loginHint,
        hd: params.hostedDomain,
        code_challenge: params.codeChallenge,
        access_type: "offline",
        include_granted_scopes: "true",
        prompt: "consent",
      })) {
        url.searchParams.set(key, value);
      }
      return url.toString();
    },

    async exchangeCode(input) {
      fake.calls.push({ method: "exchangeCode", args: [{ redirectUri: input.redirectUri }] });
      const entry = codes.get(input.code);
      if (!entry) throw new GoogleApiError("invalid_grant", "bad code", 400);
      codes.delete(input.code);
      const grant: Grant = { email: entry.email, sub: `sub-${entry.email}`, scopes: entry.scopes, refreshToken: `rt-${token()}`, revoked: false };
      fake.grants.push(grant);
      const accessToken = `at-${token()}`;
      access.set(accessToken, { grant, expired: false });
      const payload: Record<string, unknown> = {
        iss: "https://accounts.google.com",
        aud: entry.aud,
        sub: grant.sub,
        email: entry.email,
        email_verified: entry.verified,
      };
      if (entry.hd) payload.hd = entry.hd;
      const idToken = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
      const result: TokenGrant = {
        accessToken,
        expiresIn: 3599,
        refreshToken: entry.noRefresh ? null : grant.refreshToken,
        scope: entry.scopes.join(" "),
        idToken,
      };
      return result;
    },

    async refresh(refreshToken) {
      fake.calls.push({ method: "refresh", args: [] });
      const hook = fake.onRefresh;
      fake.onRefresh = null;
      if (hook) await hook();
      const grant = fake.grants.find((g) => g.refreshToken === refreshToken);
      if (!grant || grant.revoked) throw new GoogleApiError("invalid_grant", "Token has been expired or revoked.", 400);
      const accessToken = `at-${token()}`;
      access.set(accessToken, { grant, expired: false });
      return { accessToken, expiresIn: 3599, refreshToken: null, scope: grant.scopes.join(" "), idToken: null };
    },

    async sendMessage(accessToken, raw, threadId = null) {
      fake.calls.push({ method: "sendMessage", args: [raw, threadId] });
      const failure = sendFailures.shift();
      if (failure) throw failure;
      const entry = access.get(accessToken);
      if (!entry || entry.expired || entry.grant.revoked) throw new GoogleApiError("unauthorized", "Gmail didn't accept the CRM's permission.", 401);
      if (!entry.grant.scopes.includes(SEND)) throw new GoogleApiError("insufficient_scope", "no scope", 403);
      const parsed = parseRaw(raw);
      const id = `msg-${fake.sent.length + 1}-${token().slice(0, 6)}`;
      const filed = addFakeSent(boxOf(entry.grant.email), {
        headers: parsed.headers,
        body: parsed.body,
        threadId,
        id,
        newThreadId: `thread-${id}`,
      });
      fake.sent.push({ account: entry.grant.email, raw, ...parsed, askedThreadId: threadId, threadId: filed.threadId, id: filed.id });
      return { id: filed.id, threadId: filed.threadId };
    },

    async getProfile(accessToken) {
      const box = reader("getProfile", accessToken, []);
      const p = fakeProfile(box);
      return { emailAddress: p.emailAddress, historyId: p.historyId };
    },

    async listHistory(accessToken, input) {
      const box = reader("listHistory", accessToken, [input]);
      const page = fakeHistoryPage(box, input);
      if (!page) throw new GoogleApiError("not_found", "Gmail no longer has that.", 404);
      const history = (Array.isArray(page.history) ? page.history : []) as { id: string; messages: { id: string; threadId: string }[] }[];
      return {
        records: history.map((h) => ({ id: h.id, messages: h.messages })),
        nextPageToken: typeof page.nextPageToken === "string" ? page.nextPageToken : null,
        historyId: String(page.historyId),
      };
    },

    async listMessages(accessToken, input) {
      const box = reader("listMessages", accessToken, [input]);
      const page = fakeMessageList(box, input);
      return {
        messages: (Array.isArray(page.messages) ? page.messages : []) as { id: string; threadId: string }[],
        nextPageToken: typeof page.nextPageToken === "string" ? page.nextPageToken : null,
      };
    },

    async getMessage(accessToken, id, input) {
      const box = reader("getMessage", accessToken, [id, input.format]);
      const stuck = messageFailures.get(id);
      if (stuck) throw stuck;
      const message = fakeMessage(box, id, input);
      if (!message) throw new GoogleApiError("not_found", "Gmail no longer has that.", 404);
      return readGmailMessage(message as unknown as Record<string, unknown>, id);
    },

    async revoke(value) {
      fake.calls.push({ method: "revoke", args: [value] });
      const grant = fake.grants.find((g) => g.refreshToken === value) ?? access.get(value)?.grant;
      if (grant) grant.revoked = true;
    },
  };
  return fake;
}
