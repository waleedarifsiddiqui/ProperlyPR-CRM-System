import { getDb, type Database } from "@/db/client";
import { apiRequests } from "@/db/schema";
import { TokenBuckets } from "@/lib/token-bucket";
import { authenticateApiKey, touchApiKey } from "./api-keys";
import { API_RESOURCES, ApiError, getApiResource, isApiResource, listApiResource } from "./public-api";

/**
 * One request to `/api/v1/...` (unit 6.2, done rule platform.md 5; docs/api.md).
 * No session: `Authorization: Bearer <key>` with a key an admin made on
 * Settings → API keys. In order:
 *
 *  1. No valid key (missing, unknown or revoked), from an address that sent
 *     more than 30 such requests in the last minute → 429, not logged.
 *  2. Anything but GET → 405, logged (no writes; N8N's endpoint is the write path).
 *  3. No key, an unknown or a revoked key → 401, logged (unknown: no key id).
 *  4. The key's rate: 600 a minute, a token bucket per key in this process → 429 with Retry-After.
 *  5. The resource: a page of a list, or one record → 200; 400 for a bad
 *     parameter, 404 for an unknown resource or id.
 *
 * Every answer is JSON; errors are `{ error, status }`. Every request with a
 * key (and every refused one the address throttle lets through) is a row in
 * `api_requests`: key, method, path, status, milliseconds.
 */

export const API_REQUESTS_PER_MINUTE = 600;
/** Requests without a valid key, per address, before they are refused unlogged for a while. */
export const API_BAD_KEY_PER_MINUTE = 30;
const PATH_MAX = 500;

const globalForLimits = globalThis as typeof globalThis & {
  __properlyprApiBuckets?: { keys: TokenBuckets; badKeys: TokenBuckets };
};

function buckets() {
  globalForLimits.__properlyprApiBuckets ??= {
    keys: new TokenBuckets(API_REQUESTS_PER_MINUTE, 60_000),
    badKeys: new TokenBuckets(API_BAD_KEY_PER_MINUTE, 60_000),
  };
  return globalForLimits.__properlyprApiBuckets;
}

/** Query parameters whose values are never logged, whatever they hold. */
const SENSITIVE_PARAM = /key|token|secret|auth|password|signature/i;

/**
 * The path and query string as logged in `api_requests` (and so in the full
 * export): a key sent by mistake in the URL (`ppr_…` anywhere, or any
 * parameter named like key, token or secret) is replaced by "[redacted]", so
 * a misconfigured client doesn't leave its key in the log.
 */
export function loggedPath(url: URL): string {
  // The query as the client wrote it, pair by pair, so the log reads like the request.
  const pairs = url.search.replace(/^\?/, "").split("&").filter(Boolean);
  const params = pairs.map((pair) => {
    const [rawName, ...rest] = pair.split("=");
    let name = rawName;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, " "));
    } catch {
      // A malformed escape: judge the name as written.
    }
    return SENSITIVE_PARAM.test(name) ? `${rawName}=[redacted]` : rest.length ? `${rawName}=${rest.join("=")}` : rawName;
  });
  const text = `${url.pathname}${params.length ? `?${params.join("&")}` : ""}`;
  // `%5F` too: a key whose underscore was percent-encoded.
  return text.replace(/ppr(?:_|%5F)[A-Za-z0-9_%-]*/gi, "ppr_[redacted]");
}

export interface PublicApiRequest {
  method: string;
  url: URL;
  headers: Headers;
  /** The segments after /api/v1/. */
  path: string[];
  ip: string | null;
}

export interface PublicApiLog {
  error(message: string, error?: unknown): void;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function error(status: number, message: string, headers: Record<string, string> = {}): Response {
  return json({ error: message, status }, status, headers);
}

export async function handlePublicApi(
  request: PublicApiRequest,
  { db: database, now = () => new Date(), log = console }: { db?: Database; now?: () => Date; log?: PublicApiLog } = {},
): Promise<Response> {
  const started = performance.now();
  const at = now();
  const db = database ?? (await getDb());
  const limits = buckets();
  const ipKey = request.ip ?? "unknown";
  const path = loggedPath(request.url).slice(0, PATH_MAX);

  const record = async (keyId: string | null, status: number) => {
    try {
      await db.insert(apiRequests).values({
        keyId,
        method: request.method.slice(0, 10),
        path,
        status,
        ms: Math.max(0, Math.round(performance.now() - started)),
        createdAt: at,
      });
    } catch (e) {
      log.error(`Public API: couldn't log ${request.method} ${path} (${status}).`, e);
    }
  };

  // 1–3. The key. Looked up before the address's throttle, so a valid key is never held back by it.
  const authorization = request.headers.get("authorization") ?? "";
  const presented = /^Bearer\s+(\S+)\s*$/i.exec(authorization)?.[1] ?? null;
  const key = presented ? await authenticateApiKey(db, presented) : null;
  const valid = key && !key.revoked ? key : null;
  if (!valid) {
    // Missing, unknown and revoked keys alike: past 30 a minute from one address, refused without a log row.
    const bad = limits.badKeys.take(ipKey, at.getTime());
    if (!bad.ok) {
      return error(429, "Too many requests without a valid key from this address. Wait and check the key.", {
        "Retry-After": String(bad.retryAfterSeconds),
      });
    }
  }
  // Read only, whatever the key: anything but GET is 405 (a valid key's after its rate, below).
  const readOnly = (headers: Record<string, string> = {}) =>
    error(405, "This API is read only: GET requests only.", { ...headers, Allow: "GET" });
  if (!valid && request.method !== "GET") {
    await record(key?.id ?? null, 405);
    return readOnly();
  }
  if (!valid) {
    const message = !presented
      ? 'Send a key as "Authorization: Bearer <key>". An admin makes keys on Settings → API keys.'
      : key?.revoked
        ? "That key was revoked. An admin can make a new one on Settings → API keys."
        : "That key isn't one of the CRM's API keys.";
    await record(key?.id ?? null, 401);
    return error(401, message, { "WWW-Authenticate": 'Bearer realm="ProperlyPR CRM API"' });
  }

  // 4. The key's rate.
  const take = limits.keys.take(valid.id, at.getTime());
  const rateHeaders = { "X-RateLimit-Limit": String(API_REQUESTS_PER_MINUTE), "X-RateLimit-Remaining": String(take.remaining) };
  const finish = async (response: Response) => {
    await record(valid.id, response.status);
    try {
      await touchApiKey(db, valid.id, at);
    } catch (e) {
      log.error("Public API: couldn't update the key's last-used time.", e);
    }
    return response;
  };
  if (!take.ok) {
    return finish(
      error(429, `At most ${API_REQUESTS_PER_MINUTE} requests a minute per key. Try again in ${take.retryAfterSeconds} s.`, {
        ...rateHeaders,
        "Retry-After": String(take.retryAfterSeconds),
      }),
    );
  }

  if (request.method !== "GET") {
    return finish(readOnly(rateHeaders));
  }

  // 5. The resource.
  try {
    const [resource, id, ...rest] = request.path;
    if (resource === undefined) {
      return finish(json({ data: { resources: API_RESOURCES } }, 200, rateHeaders));
    }
    if (!isApiResource(resource) || rest.length) {
      throw new ApiError(404, `No such resource. The API has: ${API_RESOURCES.join(", ")}.`);
    }
    const body =
      id === undefined
        ? await listApiResource(db, resource, request.url.searchParams)
        : await getApiResource(db, resource, id, request.url.searchParams);
    return finish(json(body, 200, rateHeaders));
  } catch (e) {
    if (e instanceof ApiError) return finish(error(e.status, e.message, rateHeaders));
    log.error(`Public API: ${request.method} ${path} failed.`, e);
    return finish(error(500, "Something went wrong on the CRM's side. Try again.", rateHeaders));
  }
}
