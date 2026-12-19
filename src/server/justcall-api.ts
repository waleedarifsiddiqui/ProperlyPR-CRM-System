import { areTestRoutesEnabled } from "./test-routes";

/**
 * A small client for JustCall's REST API v2.1 (unit 2.4), contacts only:
 * https://developer.justcall.io/reference (Contacts: list, create, update).
 *
 * - Authentication: `Authorization: <api key>:<api secret>` (JustCall's
 *   "Authentication" page), from `JUSTCALL_API_KEY` and `JUSTCALL_API_SECRET`.
 *   The key and secret are never logged, never put in an error message and
 *   never returned; any text JustCall sends back is scrubbed of them too.
 * - Every request times out after 15 seconds.
 * - Rate limits (JustCall's "Rate limits" page): an hourly limit and a
 *   per-minute burst limit, reported in `X-Rate-Limit-Remaining` /
 *   `X-Rate-Limit-Reset` and `X-Rate-Limit-Burst-Remaining` /
 *   `X-Rate-Limit-Burst-Reset`. The docs call the reset values epoch seconds;
 *   the live API (checked 2026-12-20) sends seconds from now, so both are
 *   read. When the burst allowance is used up the client waits for it before
 *   the next request; on 429 it waits and retries a bounded number of times,
 *   then stops with `JustCallApiError` kind `rate_limited`. An hourly limit
 *   that is used up is not waited for.
 * - 401/403 → kind `auth`; 5xx → `server` (a read or an update is tried once
 *   more first; a create is not, so a contact is never added twice); network
 *   failures → `network` / `timeout` (same retry rule); other 4xx → `rejected`
 *   with JustCall's own message.
 *
 * Nothing here knows about leads or do-not-call: src/server/justcall-export.ts
 * decides what may be sent (the outreach guard) before calling this.
 */

export const JUSTCALL_API_ORIGIN = "https://api.justcall.io";
export const JUSTCALL_TIMEOUT_MS = 15_000;
/** How long one wait for JustCall's rate limit may be. */
export const JUSTCALL_MAX_WAIT_MS = 65_000;
/** How many times a request that got 429 is tried again. */
export const JUSTCALL_RATE_LIMIT_RETRIES = 2;

export type JustCallErrorKind = "not_configured" | "auth" | "rate_limited" | "server" | "network" | "timeout" | "rejected";

/** A JustCall request failed. The message is safe to show to people. */
export class JustCallApiError extends Error {
  constructor(
    readonly kind: JustCallErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "JustCallApiError";
  }

  /** Nothing else in the same export can succeed (a bad key, the rate limit). */
  get stopsBatch(): boolean {
    return this.kind === "auth" || this.kind === "rate_limited" || this.kind === "not_configured";
  }
}

export const NOT_CONFIGURED_MESSAGE =
  "JustCall export is not set up on this server. An admin needs to set JUSTCALL_API_KEY and JUSTCALL_API_SECRET.";

type Env = Partial<Record<string, string | undefined>>;

export interface JustCallConfig {
  apiKey: string;
  apiSecret: string;
  /** `https://api.justcall.io`; only the end-to-end tests point it elsewhere. */
  baseUrl: string;
}

/**
 * The API key and secret from the environment, or null when either is
 * missing. `JUSTCALL_API_BASE_URL` is honoured only where the test-only routes
 * are (never in a production build): the Playwright server points it at a
 * fake JustCall of its own (src/app/api/test/justcall).
 */
export function justCallConfig(env: Env = process.env): JustCallConfig | null {
  const apiKey = env.JUSTCALL_API_KEY?.trim();
  const apiSecret = env.JUSTCALL_API_SECRET?.trim();
  if (!apiKey || !apiSecret) return null;
  const override = env.JUSTCALL_API_BASE_URL?.trim();
  const baseUrl = override && areTestRoutesEnabled(env) ? override.replace(/\/+$/, "") : JUSTCALL_API_ORIGIN;
  return { apiKey, apiSecret, baseUrl };
}

/** A JustCall contact, as much of it as the CRM uses. */
export interface JustCallContact {
  /** JustCall's id (a number there), as text. */
  id: string;
  contactNumber: string | null;
  /** Set when the contact is one of the "other numbers" of another contact. */
  parentContactId: string | null;
}

/** What the CRM sends for one lead (see `justCallContactFor` in justcall-export.ts). */
export interface JustCallContactInput {
  firstName: string;
  lastName: string;
  /** `+1` and ten digits. */
  phone: string;
  /** Empty when the lead may not be emailed or has no working email. */
  email: string;
  company: string;
  notes: string;
}

export interface JustCallClientOptions extends JustCallConfig {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch (tests). */
  now?: () => number;
  timeoutMs?: number;
  maxWaitMs?: number;
  rateLimitRetries?: number;
}

interface RateState {
  burstRemaining: number | null;
  burstResetAt: number | null;
  hourRemaining: number | null;
  hourResetAt: number | null;
}

type Json = Record<string, unknown>;

export interface JustCallClient {
  /**
   * Waits until the next request is within JustCall's per-minute limit (or
   * throws when the hour's limit is used up). The export calls it before it
   * locks a lead, so most rate-limit waits happen with no lead locked.
   */
  ready(): Promise<void>;
  /** Contacts whose number is `phone` (any agent's: `across_team=true`). */
  findContactsByNumber(phone: string): Promise<JustCallContact[]>;
  /** Adds a contact for every agent (`across_team: true`) and returns it. */
  createContact(input: JustCallContactInput): Promise<JustCallContact>;
  /** Updates the contact with this id; null when JustCall has no such contact. */
  updateContact(id: string, input: JustCallContactInput): Promise<JustCallContact | null>;
}

export function createJustCallClient(options: JustCallClientOptions): JustCallClient {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? JUSTCALL_TIMEOUT_MS;
  const maxWaitMs = options.maxWaitMs ?? JUSTCALL_MAX_WAIT_MS;
  const rateLimitRetries = options.rateLimitRetries ?? JUSTCALL_RATE_LIMIT_RETRIES;
  const authorization = `${options.apiKey}:${options.apiSecret}`;
  const rate: RateState = { burstRemaining: null, burstResetAt: null, hourRemaining: null, hourResetAt: null };

  /** JustCall's text, without the key or secret should it ever echo them, and short. */
  function scrub(text: string): string {
    let out = text;
    for (const secret of [authorization, options.apiKey, options.apiSecret]) {
      if (secret) out = out.split(secret).join("[hidden]");
    }
    out = out.replace(/\s+/g, " ").trim();
    return out.length > 200 ? `${out.slice(0, 197)}...` : out;
  }

  /** A reset header: epoch seconds (as documented) or seconds from now (as sent). */
  function resetAt(value: string | null): number | null {
    if (value === null || value.trim() === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n > 1_000_000_000 ? n * 1000 : now() + n * 1000;
  }

  function count(value: string | null): number | null {
    if (value === null || value.trim() === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function readRate(headers: Headers) {
    const burst = count(headers.get("x-rate-limit-burst-remaining"));
    const hour = count(headers.get("x-rate-limit-remaining"));
    if (burst !== null) {
      rate.burstRemaining = burst;
      rate.burstResetAt = resetAt(headers.get("x-rate-limit-burst-reset"));
    }
    if (hour !== null) {
      rate.hourRemaining = hour;
      rate.hourResetAt = resetAt(headers.get("x-rate-limit-reset"));
    }
  }

  function hourlyLimitError(): JustCallApiError {
    const at = rate.hourResetAt ? ` It resets ${formatResetTime(rate.hourResetAt, now())}.` : "";
    return new JustCallApiError(
      "rate_limited",
      `JustCall's hourly API limit for this account is used up, so the export stopped.${at} Export the rest after that.`,
      429,
    );
  }

  const minuteLimitError = () =>
    new JustCallApiError(
      "rate_limited",
      "JustCall's API rate limit was reached, so the export stopped. Wait a minute, then export the rest again.",
      429,
    );

  /** Waits for the burst allowance if it is used up; refuses when the hour's is. */
  async function throttle() {
    const t = now();
    if (rate.hourRemaining !== null && rate.hourRemaining <= 0 && rate.hourResetAt !== null && rate.hourResetAt > t) {
      throw hourlyLimitError();
    }
    if (rate.burstRemaining !== null && rate.burstRemaining <= 0 && rate.burstResetAt !== null && rate.burstResetAt > t) {
      const wait = rate.burstResetAt - t + 250;
      if (wait > maxWaitMs) throw minuteLimitError();
      await sleep(wait);
      rate.burstRemaining = null;
    }
  }

  /** How long to wait after a 429, or null when it is too long to wait for. */
  function waitAfter429(headers: Headers): number | null {
    const t = now();
    if (rate.hourRemaining !== null && rate.hourRemaining <= 0 && rate.hourResetAt !== null && rate.hourResetAt > t) {
      return null;
    }
    let wait: number | null = null;
    if (rate.burstResetAt !== null && rate.burstResetAt > t) wait = rate.burstResetAt - t + 250;
    const retryAfter = count(headers.get("retry-after"));
    if (wait === null && retryAfter !== null) wait = retryAfter * 1000;
    if (wait === null) wait = 5_000;
    return wait > maxWaitMs ? null : wait;
  }

  async function request(
    method: "GET" | "POST" | "PUT",
    path: string,
    { query, body }: { query?: Record<string, string>; body?: Json } = {},
  ): Promise<{ status: number; json: Json | null; text: string }> {
    const url = new URL(`${options.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    // A create is never sent twice: if the first attempt reached JustCall, a
    // second would add a duplicate contact.
    const mayRepeat = method !== "POST";
    let rateLimited = 0;
    let repeated = 0;

    for (;;) {
      await throttle();
      let response: Response;
      try {
        response = await doFetch(url, {
          method,
          headers: {
            Accept: "application/json",
            Authorization: authorization,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
          cache: "no-store",
        });
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        if (mayRepeat && repeated < 1) {
          repeated++;
          await sleep(1_000);
          continue;
        }
        throw timedOut
          ? new JustCallApiError("timeout", `JustCall didn't answer within ${Math.round(timeoutMs / 1000)} seconds. Try again later.`)
          : new JustCallApiError("network", "Couldn't reach JustCall. Check the server's connection and try again.");
      }
      readRate(response.headers);
      const text = await response.text().catch(() => "");
      let json: Json | null = null;
      try {
        const parsed: unknown = text ? JSON.parse(text) : null;
        json = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : null;
      } catch {
        json = null;
      }

      if (response.status === 429) {
        const wait = waitAfter429(response.headers);
        if (wait === null) {
          throw rate.hourRemaining !== null && rate.hourRemaining <= 0 ? hourlyLimitError() : minuteLimitError();
        }
        if (rateLimited >= rateLimitRetries) throw minuteLimitError();
        rateLimited++;
        await sleep(wait);
        rate.burstRemaining = null;
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        // 403 is also JustCall's answer to some validation errors; its message says which.
        const said = messageOf(json, text);
        if (response.status === 403 && said && !/unauthori[sz]ed|forbidden|access|permission|api key|credential/i.test(said)) {
          throw new JustCallApiError("rejected", `JustCall refused it: ${scrub(said)}`, 403);
        }
        throw new JustCallApiError(
          "auth",
          `JustCall refused the CRM's API key (HTTP ${response.status}). An admin needs to check JUSTCALL_API_KEY and JUSTCALL_API_SECRET on the server.`,
          response.status,
        );
      }
      if (response.status >= 500) {
        if (mayRepeat && repeated < 1) {
          repeated++;
          await sleep(1_000);
          continue;
        }
        throw new JustCallApiError("server", `JustCall had a problem (HTTP ${response.status}). Try again in a few minutes.`, response.status);
      }
      return { status: response.status, json, text: scrub(text) };
    }
  }

  function rejected(status: number, json: Json | null, text: string): JustCallApiError {
    const said = messageOf(json, text);
    return new JustCallApiError(
      "rejected",
      said ? `JustCall refused it (HTTP ${status}): ${scrub(said)}` : `JustCall refused it (HTTP ${status}).`,
      status,
    );
  }

  function payload(input: JustCallContactInput) {
    return {
      first_name: input.firstName,
      last_name: input.lastName,
      contact_number: input.phone,
      email: input.email,
      company: input.company,
    };
  }

  return {
    ready: throttle,
    async findContactsByNumber(phone) {
      const { status, json, text } = await request("GET", "/v2.1/contacts", {
        query: { contact_number: phone, across_team: "true", per_page: "50" },
      });
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      return contactsIn(json?.data);
    },

    async createContact(input) {
      const body: Json = { ...payload(input), notes: input.notes, across_team: true };
      // Fields with nothing to say are left out of a new contact.
      for (const key of ["last_name", "email"]) if (body[key] === "") delete body[key];
      const { status, json, text } = await request("POST", "/v2.1/contacts", { body });
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      const created = contactsIn(json?.data);
      const contact = created.find((c) => !c.parentContactId) ?? created[0];
      if (!contact) throw new JustCallApiError("rejected", "JustCall didn't return the new contact's id.", status);
      return contact;
    },

    async updateContact(id, input) {
      const numericId = Number(id);
      if (!Number.isSafeInteger(numericId)) return null;
      const body: Json = {
        id: numericId,
        ...payload(input),
        // JustCall's update takes notes as a list; it appears to add them.
        notes: [{ note: input.notes }],
      };
      const { status, json, text } = await request("PUT", "/v2.1/contacts", { body });
      if (status === 404 || (status === 400 && /not\s*found/i.test(messageOf(json, text) ?? ""))) return null;
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      const updated = contactsIn(json?.data);
      return updated.find((c) => c.id === String(numericId)) ?? updated[0] ?? { id: String(numericId), contactNumber: input.phone, parentContactId: null };
    },
  };
}

/** The client for this server's credentials, or null when they aren't set. */
export function justCallClientFromEnv(env: Env = process.env): JustCallClient | null {
  const config = justCallConfig(env);
  return config ? createJustCallClient(config) : null;
}

function messageOf(json: Json | null, text: string): string | null {
  for (const key of ["message", "error", "status"]) {
    const value = json?.[key];
    if (typeof value === "string" && value.trim() && value !== "failed" && value !== "success") return value;
  }
  if (json && typeof json.errors === "object" && json.errors) {
    const first = Object.values(json.errors as Record<string, unknown>)[0];
    if (Array.isArray(first) && typeof first[0] === "string") return first[0];
    if (typeof first === "string") return first;
  }
  return json ? null : text || null;
}

/** JustCall's contact list (`data`: an array, or one object), as the CRM reads it. */
function contactsIn(data: unknown): JustCallContact[] {
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  const out: JustCallContact[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const c = item as Json;
    const id = typeof c.id === "number" || (typeof c.id === "string" && c.id.trim()) ? String(c.id) : null;
    if (!id) continue;
    const parent = c.parent_contact_id;
    out.push({
      id,
      contactNumber: typeof c.contact_number === "string" ? c.contact_number : null,
      parentContactId: (typeof parent === "number" && parent > 0) || (typeof parent === "string" && parent.trim() && parent !== "0") ? String(parent) : null,
    });
  }
  return out;
}

/** "at 3:45 PM ET", Eastern like every time in the app. */
function formatResetTime(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60_000);
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(
    new Date(at),
  );
  return `at ${clock} ET (in about ${minutes} minute${minutes === 1 ? "" : "s"})`;
}
