import { areTestRoutesEnabled } from "./test-routes";

/**
 * A small client for the Google endpoints unit 2.10 needs, and nothing else:
 * OAuth 2.0 for a web server app (authorization URL, code exchange, refresh,
 * revoke; https://developers.google.com/identity/protocols/oauth2/web-server)
 * and Gmail's `users.messages.send`
 * (https://developers.google.com/gmail/api/reference/rest/v1/users.messages/send).
 *
 * - The OAuth client is the sign-in's own (`GOOGLE_CLIENT_ID`,
 *   `GOOGLE_CLIENT_SECRET`); the redirect URI is the sign-in's too
 *   (`<AUTH_URL>/api/auth/callback/google`), where src/app/api/auth's route
 *   hands this unit's return trips to src/server/gmail-connect.ts.
 * - Tokens are never logged, put in an error message or returned to a
 *   browser. Google's own error text is passed on (it never echoes tokens),
 *   shortened.
 * - Every request times out after 15 seconds. Nothing is retried: a send
 *   that timed out may still have gone, and sending it again could email the
 *   lead twice.
 * - `GOOGLE_API_BASE_URL` points every endpoint at a fake Google of the
 *   end-to-end tests' own (src/app/api/test/google); it is honoured only where
 *   the test-only routes are (never in a production build).
 *
 * Nothing here knows about leads, reps or do-not-call.
 */

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GMAIL_API_URL = "https://gmail.googleapis.com/gmail/v1";
export const GOOGLE_TIMEOUT_MS = 15_000;

/** The issuers Google's ID tokens carry. */
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

type Env = Partial<Record<string, string | undefined>>;

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  gmailUrl: string;
}

export const GOOGLE_NOT_CONFIGURED_MESSAGE =
  "Sending from Gmail isn't set up on this server: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are needed.";

/** The client id and secret from the environment, or null when either is missing. */
export function googleConfig(env: Env = process.env): GoogleConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const override = env.GOOGLE_API_BASE_URL?.trim();
  if (override && areTestRoutesEnabled(env)) {
    const base = override.replace(/\/+$/, "");
    return {
      clientId,
      clientSecret,
      authorizeUrl: `${base}/o/oauth2/v2/auth`,
      tokenUrl: `${base}/token`,
      revokeUrl: `${base}/revoke`,
      gmailUrl: `${base}/gmail/v1`,
    };
  }
  return {
    clientId,
    clientSecret,
    authorizeUrl: GOOGLE_AUTHORIZE_URL,
    tokenUrl: GOOGLE_TOKEN_URL,
    revokeUrl: GOOGLE_REVOKE_URL,
    gmailUrl: GMAIL_API_URL,
  };
}

/**
 * - `invalid_grant`: the refresh token no longer works (revoked by the
 *   person or an admin, expired, password reset): connect again.
 * - `unauthorized`: Gmail refused the access token (401).
 * - `insufficient_scope`: the token can't send (the permission was narrowed).
 * - `client`: Google refused the CRM's client id or secret.
 * - `rejected`: Google refused the request itself (its message says why).
 * - `rate_limited`, `server`, `network`, `timeout`: try again later.
 */
export type GoogleErrorKind =
  | "invalid_grant"
  | "unauthorized"
  | "insufficient_scope"
  | "client"
  | "rejected"
  | "rate_limited"
  | "server"
  | "network"
  | "timeout";

/** A Google request failed. The message is safe to show to people. */
export class GoogleApiError extends Error {
  constructor(
    readonly kind: GoogleErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "GoogleApiError";
  }
}

/** What the token endpoint gave. */
export interface TokenGrant {
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  /** Only on the first exchange with `access_type=offline` (and `prompt=consent`). */
  refreshToken: string | null;
  /** The scopes granted, space-separated. */
  scope: string;
  /** The ID token (the code exchange with `openid`), else null. */
  idToken: string | null;
}

/** The parts of a Google ID token the CRM reads. */
export interface IdClaims {
  iss: string | null;
  aud: string | null;
  sub: string | null;
  email: string | null;
  emailVerified: boolean;
  /** The Workspace domain; absent for a personal Google account. */
  hd: string | null;
}

export interface AuthorizeParams {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  /** The address the person signed in with: Google preselects it. */
  loginHint: string;
  scopes: string[];
  /** The Workspace domain to offer accounts from. */
  hostedDomain: string;
}

export interface GoogleClient {
  readonly clientId: string;
  /** Where to send the browser to ask for the permission. */
  authorizeUrl(params: AuthorizeParams): string;
  exchangeCode(input: { code: string; redirectUri: string; codeVerifier: string }): Promise<TokenGrant>;
  refresh(refreshToken: string): Promise<TokenGrant>;
  /** Gmail `users.messages.send` for the token's own account; `raw` is base64url. */
  sendMessage(accessToken: string, raw: string): Promise<{ id: string; threadId: string | null }>;
  /** Revokes the grant behind a refresh or access token. */
  revoke(token: string): Promise<void>;
}

/** The ID token's claims, read without checking its signature (see `checkIdClaims`). Null when it isn't one. */
export function decodeIdToken(idToken: string | null): IdClaims | null {
  if (!idToken) return null;
  const parts = idToken.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    const aud = Array.isArray(payload.aud) ? str(payload.aud[0]) : str(payload.aud);
    return {
      iss: str(payload.iss),
      aud,
      sub: str(payload.sub),
      email: str(payload.email)?.toLowerCase() ?? null,
      emailVerified: payload.email_verified === true || payload.email_verified === "true",
      hd: str(payload.hd)?.toLowerCase() ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Whether the claims come from Google for this client. The ID token is taken
 * straight from Google's token endpoint over TLS, in exchange for the code
 * and the client secret, so its signature isn't checked again (OpenID
 * Connect Core 1.0, 3.1.3.7: TLS server validation may stand in for it);
 * issuer and audience are.
 */
export function isFromGoogleFor(claims: IdClaims, clientId: string): boolean {
  return claims.iss !== null && GOOGLE_ISSUERS.has(claims.iss) && claims.aud === clientId;
}

function short(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 240 ? `${one.slice(0, 240)}…` : one;
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export function createGoogleClient(config: GoogleConfig, fetchImpl: FetchLike = (input, init) => fetch(input, init)): GoogleClient {
  async function call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new GoogleApiError("timeout", `Google didn't answer within ${GOOGLE_TIMEOUT_MS / 1000} seconds.`);
      }
      throw new GoogleApiError("network", "Google couldn't be reached. Check the connection and try again.");
    }
  }

  async function token(form: Record<string, string>): Promise<TokenGrant> {
    const response = await call(config.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...form }).toString(),
    });
    const body = await readBody(response);
    if (!response.ok) {
      const code = typeof body.error === "string" ? body.error : "";
      const description = typeof body.error_description === "string" ? short(body.error_description) : "";
      if (code === "invalid_grant") {
        throw new GoogleApiError("invalid_grant", "Google no longer accepts the CRM's permission to send for you.", response.status);
      }
      if (code === "invalid_client" || code === "unauthorized_client") {
        throw new GoogleApiError("client", "Google refused the CRM's OAuth client. An admin needs to check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.", response.status);
      }
      if (response.status === 429) throw new GoogleApiError("rate_limited", "Google is busy. Try again in a minute.", 429);
      if (response.status >= 500) throw new GoogleApiError("server", "Google had a problem. Try again in a moment.", response.status);
      throw new GoogleApiError("rejected", `Google refused: ${description || code || `HTTP ${response.status}`}`, response.status);
    }
    const accessToken = typeof body.access_token === "string" ? body.access_token : "";
    if (!accessToken) throw new GoogleApiError("server", "Google's answer had no access token.", response.status);
    return {
      accessToken,
      expiresIn: typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600,
      refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
      scope: typeof body.scope === "string" ? body.scope : "",
      idToken: typeof body.id_token === "string" && body.id_token ? body.id_token : null,
    };
  }

  return {
    clientId: config.clientId,

    authorizeUrl({ state, codeChallenge, redirectUri, loginHint, scopes, hostedDomain }) {
      const url = new URL(config.authorizeUrl);
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: scopes.join(" "),
        // A refresh token, so the CRM can send later without asking again.
        access_type: "offline",
        // Incremental authorization: keep what the sign-in already granted.
        include_granted_scopes: "true",
        // Google returns a refresh token only when it shows the consent screen.
        prompt: "consent",
        login_hint: loginHint,
        hd: hostedDomain,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      }).toString();
      return url.toString();
    },

    exchangeCode({ code, redirectUri, codeVerifier }) {
      return token({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: codeVerifier });
    },

    refresh(refreshToken) {
      return token({ grant_type: "refresh_token", refresh_token: refreshToken });
    },

    async sendMessage(accessToken, raw) {
      const response = await call(`${config.gmailUrl}/users/me/messages/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ raw }),
      });
      const body = await readBody(response);
      if (!response.ok) {
        const error = (body.error && typeof body.error === "object" ? body.error : {}) as Record<string, unknown>;
        const message = typeof error.message === "string" ? short(error.message) : "";
        const details = JSON.stringify(body).toLowerCase();
        if (response.status === 401) throw new GoogleApiError("unauthorized", "Gmail didn't accept the CRM's permission.", 401);
        if (response.status === 403 && /insufficient|scope/.test(details)) {
          throw new GoogleApiError("insufficient_scope", "The CRM's permission doesn't cover sending email any more.", 403);
        }
        if (response.status === 429 || (response.status === 403 && /ratelimit|rate limit|quota|limit exceeded/.test(details))) {
          throw new GoogleApiError("rate_limited", "Gmail's sending limit was reached. Try again later.", response.status);
        }
        if (response.status >= 500) throw new GoogleApiError("server", "Gmail had a problem; the email wasn't sent. Try again in a moment.", response.status);
        throw new GoogleApiError("rejected", `Gmail refused the email: ${message || `HTTP ${response.status}`}`, response.status);
      }
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) throw new GoogleApiError("server", "Gmail's answer had no message id.", response.status);
      return { id, threadId: typeof body.threadId === "string" && body.threadId ? body.threadId : null };
    },

    async revoke(tokenValue) {
      const response = await call(config.revokeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokenValue }).toString(),
      });
      // 400 invalid_token: already revoked or expired, which is what was wanted.
      if (!response.ok && response.status !== 400) {
        throw new GoogleApiError(response.status >= 500 ? "server" : "rejected", `Google didn't confirm the revoke (HTTP ${response.status}).`, response.status);
      }
    },
  };
}

type ClientFactory = () => GoogleClient | null;

function clientFromEnv(): GoogleClient | null {
  const config = googleConfig();
  return config ? createGoogleClient(config) : null;
}

let clientFactory: ClientFactory = clientFromEnv;

/** For unit tests: the Google client to use (null puts the environment's back). */
export function setGoogleClientForTests(factory: ClientFactory | null): void {
  clientFactory = factory ?? clientFromEnv;
}

/** The Google client this server uses; null when the OAuth client isn't set up. */
export function currentGoogleClient(): GoogleClient | null {
  return clientFactory();
}
