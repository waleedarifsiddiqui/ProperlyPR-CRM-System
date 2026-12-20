import { randomBytes } from "node:crypto";
import { GoogleApiError, type GoogleClient, type TokenGrant } from "@/server/google-api";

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
 */

const SEND = "https://www.googleapis.com/auth/gmail.send";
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
}

export interface FakeGoogle extends GoogleClient {
  calls: { method: string; args: unknown[] }[];
  sent: FakeSentMessage[];
  grants: Grant[];
  consent(email: string, options?: { dropScope?: boolean; noRefresh?: boolean; hd?: string | null; aud?: string; verified?: boolean }): string;
  revokeAll(email: string): void;
  expireAccessTokens(): void;
  failNextSend(error: GoogleApiError): void;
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
  const token = () => randomBytes(18).toString("base64url");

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
        scopes: ["openid", "https://www.googleapis.com/auth/userinfo.email", ...(options.dropScope ? [] : [SEND])],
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

    async sendMessage(accessToken, raw) {
      fake.calls.push({ method: "sendMessage", args: [raw] });
      const failure = sendFailures.shift();
      if (failure) throw failure;
      const entry = access.get(accessToken);
      if (!entry || entry.expired || entry.grant.revoked) throw new GoogleApiError("unauthorized", "Gmail didn't accept the CRM's permission.", 401);
      if (!entry.grant.scopes.includes(SEND)) throw new GoogleApiError("insufficient_scope", "no scope", 403);
      const parsed = parseRaw(raw);
      fake.sent.push({ account: entry.grant.email, raw, ...parsed });
      const id = `msg-${fake.sent.length}-${token().slice(0, 6)}`;
      return { id, threadId: `thread-${id}` };
    },

    async revoke(value) {
      fake.calls.push({ method: "revoke", args: [value] });
      const grant = fake.grants.find((g) => g.refreshToken === value) ?? access.get(value)?.grant;
      if (grant) grant.revoked = true;
    },
  };
  return fake;
}
