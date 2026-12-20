import { areTestRoutesEnabled } from "./test-routes";

/**
 * A small client for Instantly.ai's API v2 (unit 2.7), only what this unit
 * needs: webhooks (list, create, delete, event types) and removing a lead from
 * campaigns (find leads by email, delete a lead). Units 2.8 and 2.9 add theirs.
 * Endpoints and scopes from https://api.instantly.ai/openapi/api_v2.json (read
 * 2026-12-20): `webhooks:all` covers the webhook calls, `leads:all` the lead
 * calls (`POST /leads/list` and `DELETE /leads/{id}`).
 *
 * Unit 2.8 adds `GET /campaigns` (scope `campaigns:read`) and
 * `POST /leads/add` with one lead at a time (scope `leads:create`, which
 * `leads:all` covers): its answer says per field whether the lead was added,
 * already in that campaign, on the block list or an invalid address, and it
 * takes an idempotency key (docs/architecture.md, "Add to Instantly campaign").
 *
 * Unit 2.9 adds the emails (scopes `emails:read` and `emails:create`; docs
 * read 2026-12-20: `https://developer.instantly.ai/api-reference/email/list-email.md`,
 * `…/get-email.md`, `…/reply-to-an-email.md`): `GET /emails` filtered by the
 * lead's address and the campaign (its own limit: 20 requests a minute),
 * `GET /emails/{id}` for a body the list cut short, and `POST /emails/reply`
 * (`reply_to_uuid`, `eaccount`, `subject`, `body: { text, html }`). A reply is
 * never repeated by the client (it has no idempotency key) and a 429 on it is
 * not waited out (the lead is locked while it is sent); a 400 saying
 * `send_outcome_unknown` is kind `uncertain` (it may have gone out). The
 * campaign list also reads each campaign's sending mailboxes (`email_list`).
 *
 * - Authentication: `Authorization: Bearer <INSTANTLY_API_KEY>` (Instantly's
 *   "Authorization" page). The key is never logged, put in an error message
 *   or returned; any text Instantly sends back is scrubbed of it.
 * - Every request times out after 15 seconds.
 * - Rate limits (Instantly's "Rate limit" page: 100 requests a second and
 *   6,000 a minute per workspace; some endpoints have their own, e.g. 20 a
 *   minute on the emails list; no headers are documented). On 429 the client
 *   waits for `Retry-After` (or `X-RateLimit-Reset`, or 5 s; at most 65 s) and
 *   tries again, twice at most, then stops with `InstantlyApiError` kind
 *   `rate_limited`. If an answer says `X-RateLimit-Remaining: 0` with a reset
 *   time, the next request waits for it (headers read if Instantly sends them).
 * - 401/403 → kind `auth`; 402 → `plan` (Instantly: no active paid plan);
 *   5xx and network failures → `server` / `network` / `timeout`, a read or a
 *   delete tried once more after 1 s (a create is not, so a webhook is never
 *   added twice); other 4xx → `rejected` with Instantly's own message.
 *
 * Nothing here knows about leads in the CRM or do-not-call.
 */

export const INSTANTLY_API_ORIGIN = "https://api.instantly.ai/api/v2";
export const INSTANTLY_TIMEOUT_MS = 15_000;
export const INSTANTLY_MAX_WAIT_MS = 65_000;
export const INSTANTLY_RATE_LIMIT_RETRIES = 2;

export type InstantlyErrorKind =
  | "not_configured"
  | "auth"
  | "plan"
  | "rate_limited"
  | "server"
  | "network"
  | "timeout"
  | "rejected"
  /** Unit 2.9: Instantly says a send failed but the email may have gone out (`send_outcome_unknown`). */
  | "uncertain";

/** An Instantly request failed. The message is safe to show to people. */
export class InstantlyApiError extends Error {
  constructor(
    readonly kind: InstantlyErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "InstantlyApiError";
  }

  /** Worth trying again later (not a refused key or request). */
  get transient(): boolean {
    return this.kind === "rate_limited" || this.kind === "server" || this.kind === "network" || this.kind === "timeout";
  }
}

export const INSTANTLY_NOT_CONFIGURED_MESSAGE =
  "Instantly isn't set up on this server. An admin needs to set INSTANTLY_API_KEY in the server's variables.";

type Env = Partial<Record<string, string | undefined>>;

export interface InstantlyConfig {
  apiKey: string;
  /** `https://api.instantly.ai/api/v2`; only the end-to-end tests point it elsewhere. */
  baseUrl: string;
}

/**
 * The API key from the environment, or null when it isn't set.
 * `INSTANTLY_API_BASE_URL` is honoured only where the test-only routes are
 * (never in a production build): the Playwright server points it at a fake
 * Instantly of its own (src/app/api/test/instantly).
 */
export function instantlyConfig(env: Env = process.env): InstantlyConfig | null {
  const apiKey = env.INSTANTLY_API_KEY?.trim();
  if (!apiKey) return null;
  const override = env.INSTANTLY_API_BASE_URL?.trim();
  const baseUrl = override && areTestRoutesEnabled(env) ? override.replace(/\/+$/, "") : INSTANTLY_API_ORIGIN;
  return { apiKey, baseUrl };
}

/** A webhook subscription as Instantly lists it (the parts the CRM shows). */
export interface InstantlyWebhookInfo {
  id: string;
  name: string | null;
  /** As Instantly returns it (credential parts may be masked). */
  targetUrl: string | null;
  eventType: string | null;
  /** 1 active, -1 disabled after failed deliveries (Instantly's `status`). */
  status: number | null;
  /** Why Instantly disabled it (`http_401`, `repeated_failures`, ...). */
  disableReason: string | null;
  createdAt: string | null;
}

/** One event type Instantly offers (`GET /webhooks/event-types`). */
export interface InstantlyEventType {
  id: string;
  label: string | null;
  /** `standard`, or a custom label's type. */
  type: string | null;
}

/** A lead in Instantly (one per campaign or list it is in). */
export interface InstantlyLead {
  id: string;
  email: string | null;
  campaignId: string | null;
  listId: string | null;
}

/** A campaign in the Instantly workspace (`GET /campaigns`; unit 2.8). */
export interface InstantlyCampaign {
  id: string;
  name: string;
  /** Instantly's status: 0 draft, 1 active, 2 paused, 3 completed, 4 running subsequences, negatives for account problems. */
  status: number | null;
  /** The mailboxes it sends from (`email_list`; unit 2.9). Empty when none are listed. */
  mailboxes?: string[];
  /** It picks its mailboxes by tag (`email_tag_list`), so `mailboxes` may be empty. */
  mailboxesByTag?: boolean;
}

/**
 * One email as Instantly keeps it (unit 2.9; the Email schema of
 * `GET /emails`): a campaign email, a reply, or an email sent by hand or from
 * the CRM. Only the parts the CRM stores.
 */
export interface InstantlyEmail {
  id: string;
  threadId: string | null;
  campaignId: string | null;
  /** The mailbox that sent or received it (`eaccount`). */
  eaccount: string | null;
  fromEmail: string | null;
  /** Comma-separated, as Instantly gives it. */
  toEmails: string | null;
  /** The lead's address (`lead`). */
  lead: string | null;
  subject: string | null;
  text: string | null;
  html: string | null;
  /** The list gave only part of the body (`body_fallback_reason`); `GET /emails/{id}` has all of it. */
  bodyPartial: boolean;
  /** 1 sent from a campaign, 2 received, 3 sent, 4 scheduled (`ue_type`). */
  ueType: number | null;
  isAutoReply: boolean;
  step: string | null;
  /** ISO instant: `timestamp_email`, else `timestamp_created`. */
  at: string | null;
}

/** What `POST /emails/reply` sends back: the new email, as far as it can be read. */
export interface InstantlyReplySent {
  id: string | null;
  threadId: string | null;
  at: string | null;
}

/** One lead as the CRM sends it to a campaign (unit 2.8; the lead object of `POST /leads/add`). */
export interface InstantlyLeadInput {
  email: string;
  firstName: string;
  lastName: string;
  companyName: string;
  phone: string | null;
  website: string | null;
  /** Values must be strings, numbers, booleans or null (Instantly's rule). */
  customVariables: Record<string, string>;
}

/**
 * What Instantly did with one lead sent to a campaign (`POST /leads/add`'s
 * counts, documented per field):
 * - `added`: `leads_uploaded` 1; `id` from `created_leads`;
 * - `already`: `duplicated_leads` 1 ("already in this specific campaign … not re-added");
 * - `blocklisted`: `in_blocklist` 1 (Instantly's workspace block list);
 * - `invalid_email`: `invalid_email_count` 1;
 * - `skipped`: `skipped_count` 1 (a `skip_if_…` flag; the CRM sends none).
 */
export type InstantlyAddOutcome =
  | { outcome: "added"; id: string | null }
  | { outcome: "already" }
  | { outcome: "blocklisted" }
  | { outcome: "invalid_email" }
  | { outcome: "skipped" };

export interface InstantlyClientOptions extends InstantlyConfig {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch (tests). */
  now?: () => number;
  timeoutMs?: number;
  maxWaitMs?: number;
  rateLimitRetries?: number;
}

export interface InstantlyClient {
  listWebhooks(): Promise<InstantlyWebhookInfo[]>;
  createWebhook(input: { name: string; targetUrl: string; eventType: string; headers: Record<string, string> }): Promise<InstantlyWebhookInfo>;
  /** False when Instantly has no such webhook (already gone). */
  deleteWebhook(id: string): Promise<boolean>;
  listEventTypes(): Promise<InstantlyEventType[]>;
  /** Every Instantly lead with this email, in any campaign or list (at most 500). */
  findLeadsByEmail(email: string): Promise<InstantlyLead[]>;
  /** False when Instantly has no such lead (already gone). */
  deleteLead(id: string): Promise<boolean>;
  /** Every campaign in the workspace (unit 2.8; scope `campaigns:read`; at most 1,000). */
  listCampaigns(): Promise<InstantlyCampaign[]>;
  /**
   * Puts one lead into a campaign (unit 2.8; `POST /leads/add` with one lead,
   * scope `leads:create`). `idempotencyKey` makes a retry after a lost answer
   * safe (Instantly reports the first attempt's result).
   */
  addLeadToCampaign(input: { campaignId: string; lead: InstantlyLeadInput; idempotencyKey: string }): Promise<InstantlyAddOutcome>;
  /**
   * The emails with this lead address, in this campaign when one is given,
   * oldest first (unit 2.9; `GET /emails`, scope `emails:read`; at most 200).
   */
  listEmails(input: { lead: string; campaignId?: string | null }): Promise<InstantlyEmail[]>;
  /** One email with its whole body (`GET /emails/{id}`); null when Instantly has no such email. */
  getEmail(id: string): Promise<InstantlyEmail | null>;
  /**
   * Sends a reply in an existing thread (`POST /emails/reply`, scope
   * `emails:create`). Never repeated and a 429 not waited out; a 400 with
   * `send_outcome_unknown` throws kind `uncertain`.
   */
  replyToEmail(input: { replyToUuid: string; eaccount: string; subject: string; text: string; html: string }): Promise<InstantlyReplySent>;
  /**
   * Resolves once a request may be sent without waiting on the client's own
   * request spacing (wait first, then lock). A 429 answer is still waited out
   * inside the request that got it.
   */
  ready(): Promise<void>;
}

type Json = Record<string, unknown>;
type Method = "GET" | "POST" | "DELETE";

const UUIDISH = /^[0-9a-f-]{8,64}$/i;

export function createInstantlyClient(options: InstantlyClientOptions): InstantlyClient {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? INSTANTLY_TIMEOUT_MS;
  const maxWaitMs = options.maxWaitMs ?? INSTANTLY_MAX_WAIT_MS;
  const rateLimitRetries = options.rateLimitRetries ?? INSTANTLY_RATE_LIMIT_RETRIES;
  let waitUntil: number | null = null;

  /** Instantly's text, without the key should it ever echo it, and short. */
  function scrub(text: string): string {
    let out = text;
    if (options.apiKey) out = out.split(options.apiKey).join("[hidden]");
    out = out.replace(/\s+/g, " ").trim();
    return out.length > 200 ? `${out.slice(0, 197)}...` : out;
  }

  /** A reset header: epoch seconds or seconds from now. */
  function resetAt(value: string | null): number | null {
    if (value === null || value.trim() === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      const date = Date.parse(value);
      return Number.isFinite(date) ? date : null;
    }
    return n > 1_000_000_000 ? n * 1000 : now() + n * 1000;
  }

  function readRate(headers: Headers) {
    const remaining = headers.get("x-ratelimit-remaining");
    if (remaining !== null && Number(remaining) <= 0) {
      waitUntil = resetAt(headers.get("x-ratelimit-reset"));
    }
  }

  const rateLimitedError = () =>
    new InstantlyApiError("rate_limited", "Instantly's API rate limit was reached. Wait a minute and try again.", 429);

  async function throttle() {
    if (waitUntil === null) return;
    const wait = waitUntil - now();
    waitUntil = null;
    if (wait <= 0) return;
    if (wait > maxWaitMs) throw rateLimitedError();
    await sleep(wait + 250);
  }

  function waitAfter429(headers: Headers): number | null {
    const retryAfter = headers.get("retry-after");
    let wait: number | null = null;
    if (retryAfter !== null && retryAfter.trim() !== "") {
      const n = Number(retryAfter);
      wait = Number.isFinite(n) ? n * 1000 : (resetAt(retryAfter) ?? now()) - now();
    }
    if (wait === null) {
      const reset = resetAt(headers.get("x-ratelimit-reset"));
      if (reset !== null) wait = reset - now();
    }
    if (wait === null || wait < 0) wait = 5_000;
    return wait > maxWaitMs ? null : wait;
  }

  async function request(
    method: Method,
    path: string,
    body?: Json,
    { waitOn429 = true }: { waitOn429?: boolean } = {},
  ): Promise<{ status: number; json: Json | null; text: string }> {
    const url = `${options.baseUrl}${path}`;
    // A create is never sent twice: if the first attempt reached Instantly, a
    // second would add another webhook. A listing POST (`/leads/list`) reads;
    // `/leads/add` carries an idempotency key, so a repeat reports the first
    // attempt's result instead of adding the lead again (unit 2.8). A reply
    // (`/emails/reply`, unit 2.9) has no key, so it is never repeated.
    const mayRepeat = method !== "POST" || path === "/leads/list" || path === "/leads/add";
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
            Authorization: `Bearer ${options.apiKey}`,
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
          ? new InstantlyApiError("timeout", `Instantly didn't answer within ${Math.round(timeoutMs / 1000)} seconds. Try again later.`)
          : new InstantlyApiError("network", "Couldn't reach Instantly. Check the server's connection and try again.");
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
        if (!waitOn429 || wait === null || rateLimited >= rateLimitRetries) throw rateLimitedError();
        rateLimited++;
        await sleep(wait);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new InstantlyApiError(
          "auth",
          `Instantly refused the CRM's API key (HTTP ${response.status}). An admin needs to check INSTANTLY_API_KEY and its scopes (webhooks:all, leads:all, campaigns:read, emails:read, emails:create).`,
          response.status,
        );
      }
      if (response.status === 402) {
        throw new InstantlyApiError("plan", "Instantly says the workspace has no active paid plan (HTTP 402).", 402);
      }
      if (response.status >= 500) {
        if (mayRepeat && repeated < 1) {
          repeated++;
          await sleep(1_000);
          continue;
        }
        throw new InstantlyApiError("server", `Instantly had a problem (HTTP ${response.status}). Try again in a few minutes.`, response.status);
      }
      return { status: response.status, json, text: scrub(text) };
    }
  }

  function rejected(status: number, json: Json | null, text: string): InstantlyApiError {
    const said = messageOf(json, text);
    return new InstantlyApiError(
      "rejected",
      said ? `Instantly refused it (HTTP ${status}): ${scrub(said)}` : `Instantly refused it (HTTP ${status}).`,
      status,
    );
  }

  const ok = (status: number) => status >= 200 && status < 300;

  return {
    async listWebhooks() {
      const out: InstantlyWebhookInfo[] = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page++) {
        const query: string = after ? `?limit=100&starting_after=${encodeURIComponent(after)}` : "?limit=100";
        const { status, json, text } = await request("GET", `/webhooks${query}`);
        if (!ok(status)) throw rejected(status, json, text);
        const items = Array.isArray(json?.items) ? json.items : [];
        for (const item of items) {
          const hook = webhookOf(item);
          if (hook) out.push(hook);
        }
        after = typeof json?.next_starting_after === "string" && json.next_starting_after && items.length ? json.next_starting_after : null;
        if (!after) break;
      }
      return out;
    },

    async createWebhook(input) {
      const { status, json, text } = await request("POST", "/webhooks", {
        name: input.name,
        target_hook_url: input.targetUrl,
        event_type: input.eventType,
        headers: input.headers,
      });
      if (!ok(status)) throw rejected(status, json, text);
      const hook = webhookOf(json);
      if (!hook) throw new InstantlyApiError("rejected", "Instantly didn't return the new webhook's id.", status);
      return hook;
    },

    async deleteWebhook(id) {
      if (!UUIDISH.test(id)) return false;
      const { status, json, text } = await request("DELETE", `/webhooks/${encodeURIComponent(id)}`);
      if (status === 404) return false;
      if (!ok(status)) throw rejected(status, json, text);
      return true;
    },

    async listEventTypes() {
      const { status, json, text } = await request("GET", "/webhooks/event-types");
      if (!ok(status)) throw rejected(status, json, text);
      const list = Array.isArray(json?.event_types) ? json.event_types : [];
      const out: InstantlyEventType[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const e = item as Json;
        if (typeof e.id !== "string" || !e.id) continue;
        out.push({ id: e.id, label: typeof e.label === "string" ? e.label : null, type: typeof e.type === "string" ? e.type : null });
      }
      return out;
    },

    async findLeadsByEmail(email) {
      const out: InstantlyLead[] = [];
      let after: string | null = null;
      for (let page = 0; page < 5; page++) {
        const body: Json = { contacts: [email], limit: 100 };
        if (after) body.starting_after = after;
        const { status, json, text } = await request("POST", "/leads/list", body);
        if (!ok(status)) throw rejected(status, json, text);
        const items = Array.isArray(json?.items) ? json.items : [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const l = item as Json;
          if (typeof l.id !== "string" || !l.id) continue;
          const leadEmail = typeof l.email === "string" ? l.email : null;
          // Only that address: the filter is Instantly's, so check it here too.
          if (leadEmail && leadEmail.trim().toLowerCase() !== email.trim().toLowerCase()) continue;
          out.push({
            id: l.id,
            email: leadEmail,
            campaignId: typeof l.campaign === "string" && l.campaign ? l.campaign : null,
            listId: typeof l.list_id === "string" && l.list_id ? l.list_id : null,
          });
        }
        after = typeof json?.next_starting_after === "string" && json.next_starting_after && items.length ? json.next_starting_after : null;
        if (!after) break;
      }
      return out;
    },

    async deleteLead(id) {
      if (!UUIDISH.test(id)) return false;
      const { status, json, text } = await request("DELETE", `/leads/${encodeURIComponent(id)}`);
      if (status === 404) return false;
      if (!ok(status)) throw rejected(status, json, text);
      return true;
    },

    async listCampaigns() {
      const out: InstantlyCampaign[] = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page++) {
        const query: string = after ? `?limit=100&starting_after=${encodeURIComponent(after)}` : "?limit=100";
        const { status, json, text } = await request("GET", `/campaigns${query}`);
        if (!ok(status)) throw rejected(status, json, text);
        const items = Array.isArray(json?.items) ? json.items : [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const c = item as Json;
          if (typeof c.id !== "string" || !c.id) continue;
          out.push({
            id: c.id,
            name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : "Unnamed campaign",
            status: typeof c.status === "number" ? c.status : null,
            // Unit 2.9: the sending mailboxes come with the list (no extra request).
            ...(Array.isArray(c.email_list)
              ? { mailboxes: c.email_list.filter((m): m is string => typeof m === "string" && m.trim() !== "").slice(0, 50) }
              : {}),
            ...(Array.isArray(c.email_tag_list) && c.email_tag_list.length > 0 ? { mailboxesByTag: true } : {}),
          });
        }
        after = typeof json?.next_starting_after === "string" && json.next_starting_after && items.length ? json.next_starting_after : null;
        if (!after) break;
      }
      return out;
    },

    async addLeadToCampaign({ campaignId, lead, idempotencyKey }) {
      const entry: Json = {
        email: lead.email,
        first_name: lead.firstName,
        last_name: lead.lastName,
        company_name: lead.companyName,
        custom_variables: lead.customVariables,
      };
      if (lead.phone) entry.phone = lead.phone;
      if (lead.website) entry.website = lead.website;
      const { status, json, text } = await request("POST", "/leads/add", {
        campaign_id: campaignId,
        leads: [entry],
        idempotency_key: idempotencyKey,
      });
      if (!ok(status)) throw rejected(status, json, text);
      const count = (key: string) => (typeof json?.[key] === "number" ? (json[key] as number) : 0);
      if (count("leads_uploaded") > 0) {
        const created = Array.isArray(json?.created_leads) ? json.created_leads : [];
        const first = created.find((c): c is Json => Boolean(c) && typeof c === "object" && typeof (c as Json).id === "string");
        return { outcome: "added", id: first ? (first.id as string) : null };
      }
      if (count("duplicated_leads") > 0) return { outcome: "already" };
      if (count("in_blocklist") > 0) return { outcome: "blocklisted" };
      if (count("invalid_email_count") > 0) return { outcome: "invalid_email" };
      if (count("skipped_count") > 0) return { outcome: "skipped" };
      throw new InstantlyApiError("rejected", "Instantly didn't say whether it added the lead.", status);
    },

    async listEmails({ lead, campaignId }) {
      const out: InstantlyEmail[] = [];
      let after: string | null = null;
      // Two pages at most: the list has its own limit of 20 requests a minute.
      for (let page = 0; page < 2; page++) {
        const query = new URLSearchParams({ lead, limit: "100", sort_order: "asc" });
        if (campaignId) query.set("campaign_id", campaignId);
        if (after) query.set("starting_after", after);
        const { status, json, text } = await request("GET", `/emails?${query.toString()}`);
        if (!ok(status)) throw rejected(status, json, text);
        const items = Array.isArray(json?.items) ? json.items : [];
        for (const item of items) {
          const email = emailOf(item);
          if (email) out.push(email);
        }
        after = typeof json?.next_starting_after === "string" && json.next_starting_after && items.length ? json.next_starting_after : null;
        if (!after) break;
      }
      return out;
    },

    async getEmail(id) {
      if (!UUIDISH.test(id)) return null;
      const { status, json, text } = await request("GET", `/emails/${encodeURIComponent(id)}`);
      if (status === 404) return null;
      if (!ok(status)) throw rejected(status, json, text);
      return emailOf(json);
    },

    async replyToEmail({ replyToUuid, eaccount, subject, text: bodyText, html }) {
      const { status, json, text } = await request(
        "POST",
        "/emails/reply",
        { reply_to_uuid: replyToUuid, eaccount, subject, body: { text: bodyText, html } },
        { waitOn429: false },
      );
      if (!ok(status)) {
        // Instantly's documented failure: the email may still have gone out.
        if (json?.send_outcome_unknown === true || json?.code === "send_outcome_unknown") {
          throw new InstantlyApiError(
            "uncertain",
            "Instantly couldn't say whether the reply went out. Check the conversation in Instantly's Unibox before sending it again.",
            status,
          );
        }
        throw rejected(status, json, text);
      }
      // Sent. Whatever the answer looks like, the reply has gone: read what can be read.
      const sent = emailOf(json);
      return { id: sent?.id ?? null, threadId: sent?.threadId ?? null, at: sent?.at ?? null };
    },

    async ready() {
      await throttle();
    },
  };
}

/** Instantly's Email object, as the CRM keeps it; null without an id. */
function emailOf(value: unknown): InstantlyEmail | null {
  if (!value || typeof value !== "object") return null;
  const e = value as Json;
  if (typeof e.id !== "string" || !e.id) return null;
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  const body = e.body && typeof e.body === "object" ? (e.body as Json) : {};
  const at = s(e.timestamp_email) ?? s(e.timestamp_created);
  return {
    id: e.id,
    threadId: s(e.thread_id),
    campaignId: s(e.campaign_id),
    eaccount: s(e.eaccount),
    fromEmail: s(e.from_address_email),
    toEmails: s(e.to_address_email_list),
    lead: s(e.lead),
    subject: typeof e.subject === "string" ? e.subject : null,
    text: typeof body.text === "string" ? body.text : null,
    html: typeof body.html === "string" ? body.html : null,
    bodyPartial: Boolean(s(e.body_fallback_reason)),
    ueType: typeof e.ue_type === "number" ? e.ue_type : null,
    isAutoReply: e.is_auto_reply === 1 || e.is_auto_reply === true,
    step: typeof e.step === "number" ? String(e.step) : s(e.step),
    at: at && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null,
  };
}

/** The client for this server's key, or null when it isn't set. */
export function instantlyClientFromEnv(env: Env = process.env): InstantlyClient | null {
  const config = instantlyConfig(env);
  return config ? createInstantlyClient(config) : null;
}

function webhookOf(value: unknown): InstantlyWebhookInfo | null {
  if (!value || typeof value !== "object") return null;
  const w = value as Json;
  if (typeof w.id !== "string" || !w.id) return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    id: w.id,
    name: str(w.name),
    targetUrl: str(w.target_hook_url),
    eventType: str(w.event_type),
    status: typeof w.status === "number" ? w.status : null,
    disableReason: str(w.disable_reason),
    createdAt: str(w.timestamp_created),
  };
}

function messageOf(json: Json | null, text: string): string | null {
  // `display_message`: the reply endpoint's own wording for a failed send (unit 2.9).
  for (const key of ["display_message", "message", "error"]) {
    const value = json?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return json ? null : text || null;
}
