import { NEW_DIALER_CAMPAIGN_NAME_MAX } from "@/lib/sales-dialer";
import { areTestRoutesEnabled } from "./test-routes";

/**
 * A small client for JustCall's REST API v2.1 (unit 2.4), contacts:
 * https://developer.justcall.io/reference (Contacts: list, get, create, update).
 * Since unit 2.16 also Sales Dialer campaigns: list them, which campaigns
 * have a number, add a number to one, take one contact out of one
 * (developer.justcall.io/reference/sales_dialer_campaign_list_v21,
 * …/sales_dialer_add_contact_to_campaign_v21,
 * …/sales_dialer_remove_contact_from_campaign_v21). Since unit 3.24 also
 * create one (…/sales_dialer_create_campaign_v21).
 *
 * - Notes (unit 2.4c): JustCall adds every note an update sends to the
 *   contact's list (seen on the live API, 2026-12-20: three presses left three
 *   identical notes). So the client reads the contact's notes (`getContact`,
 *   and the lookup's answer), and an update whose `notes` is empty sends no
 *   `notes` field at all; src/server/justcall-export.ts decides when to.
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

/** One note on a JustCall contact. */
export interface JustCallNote {
  text: string;
  /** When JustCall says it was added (milliseconds since the epoch), or null. */
  createdAt: number | null;
  /** JustCall's id for the note when it is a number, or null. */
  id: number | null;
}

/** A JustCall contact, as much of it as the CRM uses. */
export interface JustCallContact {
  /** JustCall's id (a number there), as text. */
  id: string;
  contactNumber: string | null;
  /** Set when the contact is one of the "other numbers" of another contact. */
  parentContactId: string | null;
  /**
   * The contact's notes, in the order JustCall listed them (oldest or newest
   * first: not documented, so nothing here relies on it). Null when the
   * answer had no notes to read: the field missing, or in a shape the CRM
   * doesn't know.
   */
  notes: JustCallNote[] | null;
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
  /** The note to add. Empty: an update sends no note (JustCall would add an empty one). */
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
  /** The contact with this id, its notes included; null when JustCall has no such contact. */
  getContact(id: string): Promise<JustCallContact | null>;
  /** Adds a contact for every agent (`across_team: true`) and returns it. */
  createContact(input: JustCallContactInput): Promise<JustCallContact>;
  /**
   * Updates the contact with this id; null when JustCall has no such contact.
   * The note is added to the contact's notes (JustCall appends); with
   * `input.notes` empty, no note is sent.
   */
  updateContact(id: string, input: JustCallContactInput): Promise<JustCallContact | null>;
  /**
   * Unit 2.12: deletes the contact with this id (`DELETE /v2.1/contacts?id=`,
   * developer.justcall.io/reference/delete_contact_v21). True when JustCall
   * deleted it, false when it has no such contact (already gone).
   */
  deleteContact(id: string): Promise<boolean>;
  /**
   * Unit 2.16: the account's active Sales Dialer campaigns
   * (`GET /v2.1/sales_dialer/campaigns?status=active`, 50 a page, at most
   * DIALER_CAMPAIGN_PAGES pages), with the agents each is assigned to.
   */
  listDialerCampaigns(): Promise<DialerCampaign[]>;
  /**
   * Unit 2.16: the ids of the Sales Dialer campaigns (any status) that have a
   * contact with this number (`GET /v2.1/sales_dialer/campaigns?contact_number=`).
   * Empty when Sales Dialer has no contact with it (JustCall answers that
   * with 400 "The entered contact_number is not present in the account.").
   */
  dialerCampaignIdsWithNumber(phone: string): Promise<string[]>;
  /**
   * Unit 2.16: adds the number to a Sales Dialer campaign
   * (`POST /v2.1/sales_dialer/campaigns/contact`); JustCall creates the
   * Sales Dialer contact if it has none with the number, or updates it with
   * the name and email sent. Returns the Sales Dialer contact's id when
   * JustCall gives one. Never sent twice.
   */
  addToDialerCampaign(input: DialerCampaignContactInput): Promise<{ contactId: string | null }>;
  /**
   * Unit 2.16: takes one contact out of a Sales Dialer campaign
   * (`DELETE /v2.1/sales_dialer/campaigns/contact?campaign_id=&contact_id=`,
   * or `&phone_number=` without a contact id). `remove_all` is never sent.
   * True when JustCall removed it, false when it wasn't there.
   */
  removeFromDialerCampaign(input: { campaignId: string; contactId: string | null; phone: string }): Promise<boolean>;
  /**
   * Unit 2.17: one page of a Sales Dialer campaign's contacts
   * (`GET /v2.1/sales_dialer/campaigns/contacts?campaign_id=&per_page=50&page=N&order=asc`,
   * developer.justcall.io/reference/sales_dialer_campaign_contacts_list_v21;
   * pages from 0, oldest first so pages stay put while contacts are added).
   * `more` is false on the last page.
   */
  listDialerCampaignContacts(campaignId: string, page: number): Promise<DialerContactPage>;
  /**
   * Unit 3.24: creates a Sales Dialer campaign
   * (`POST /v2.1/sales_dialer/campaigns` `{ name, country_code: "US" }`,
   * developer.justcall.io/reference/sales_dialer_create_campaign_v21; the
   * type is left to JustCall's default, Autodial, which the app calls Power
   * Dialer) and returns it as the list reads campaigns. Not sent again after
   * a timeout, a network failure or a 5xx (it may still have been created,
   * and the error says so); a 429 is waited for and sent again, as for every
   * request, because JustCall refused it without creating anything.
   */
  createDialerCampaign(name: string): Promise<DialerCampaign>;
}

/**
 * Unit 3.24: the `country_code` a new campaign is created with (required by
 * JustCall: "the default country code for numbers that have none", ISO 3166-1
 * alpha-2). Every number the CRM sends already starts with +1.
 */
export const DIALER_CAMPAIGN_COUNTRY = "US";
/** Unit 3.24: the longest campaign name the CRM sends (JustCall documents no limit). */
export const DIALER_CAMPAIGN_NAME_MAX = NEW_DIALER_CAMPAIGN_NAME_MAX;

/** Unit 2.17: a contact in a Sales Dialer campaign, as much of it as the import uses. */
export interface DialerCampaignContact {
  /** Sales Dialer's id for the contact (a number there), as text; null when JustCall gave none. */
  id: string | null;
  /** The contact's name (Sales Dialer has one name field). */
  name: string | null;
  /**
   * The company, when JustCall gives one: a `company` field, or a custom
   * field labelled Company / Organization (JustCall's reference lists no
   * company field for campaign contacts, so it is read defensively).
   */
  company: string | null;
  /** The number as JustCall sent it ("+1…"). */
  phone: string | null;
  email: string | null;
  /** Sales Dialer's status: "Active", "Invalid" or "DNCA" (on its do-not-call list). */
  status: string | null;
}

/** Unit 2.17: one page of a campaign's contacts. */
export interface DialerContactPage {
  contacts: DialerCampaignContact[];
  /** False on the last page. */
  more: boolean;
  /** JustCall's `total_count`, when it sends one. */
  totalCount: number | null;
}

/** Unit 2.17: contacts read per page of a campaign's contact list. */
export const DIALER_CONTACTS_PER_PAGE = 50;

/** Unit 2.16: a Sales Dialer campaign, as much of it as the CRM uses. */
export interface DialerCampaign {
  /** JustCall's id (a number there), as text. */
  id: string;
  name: string;
  /** JustCall's status: "Remaining" (active) or "Completed". */
  status: string | null;
  /** The agents it is assigned to (`assigned_to_id.team_members`). */
  agents: { name: string | null; email: string }[];
}

/** Unit 2.16: what the CRM sends to add a lead's number to a Sales Dialer campaign. */
export interface DialerCampaignContactInput {
  campaignId: string;
  /** `+1` and ten digits. */
  phone: string;
  name: string;
  /** Empty: no email is sent. */
  email: string;
}

/** Unit 2.16: how many pages of 50 campaigns the CRM reads at most. */
export const DIALER_CAMPAIGN_PAGES = 10;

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
    method: "GET" | "POST" | "PUT" | "DELETE",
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

    async getContact(id) {
      const numericId = Number(id);
      if (!Number.isSafeInteger(numericId)) return null;
      const { status, json, text } = await request("GET", `/v2.1/contacts/${numericId}`);
      if (notFound(status, json, text)) return null;
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      // `data` as one object or a list of one; the contact itself if there is no `data`.
      const found = contactsIn(json && "data" in json ? json.data : json);
      return found.find((c) => c.id === String(numericId)) ?? null;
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
      const body: Json = { id: numericId, ...payload(input) };
      // JustCall's update takes notes as a list and adds each one to the
      // contact's notes (it never replaces them), so a note goes only when
      // there is one to add.
      if (input.notes.trim()) body.notes = [{ note: input.notes }];
      const { status, json, text } = await request("PUT", "/v2.1/contacts", { body });
      if (notFound(status, json, text)) return null;
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      const updated = contactsIn(json?.data);
      return (
        updated.find((c) => c.id === String(numericId)) ??
        updated[0] ?? { id: String(numericId), contactNumber: input.phone, parentContactId: null, notes: null }
      );
    },

    async deleteContact(id) {
      const numericId = Number(id);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) return false;
      // The id goes as a query parameter; JustCall's delete takes no body.
      // Sending it twice (after a timeout) is harmless: the second finds nothing.
      const { status, json, text } = await request("DELETE", "/v2.1/contacts", { query: { id: String(numericId) } });
      if (notFound(status, json, text)) return false;
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      if (json && json.status === "failed") throw rejected(status, json, text);
      return true;
    },

    async listDialerCampaigns() {
      const out: DialerCampaign[] = [];
      const seen = new Set<string>();
      for (let page = 0; page < DIALER_CAMPAIGN_PAGES; page++) {
        const { status, json, text } = await request("GET", "/v2.1/sales_dialer/campaigns", {
          query: { status: "active", per_page: "50", page: String(page) },
        });
        if (status < 200 || status >= 300) throw rejected(status, json, text);
        const list = Array.isArray(json?.data) ? json.data : [];
        for (const campaign of dialerCampaignsIn(list)) {
          if (seen.has(campaign.id)) continue;
          seen.add(campaign.id);
          out.push(campaign);
        }
        const next = typeof json?.next_page_link === "string" ? json.next_page_link.trim() : "";
        if (list.length < 50 || !next) break;
      }
      return out;
    },

    async dialerCampaignIdsWithNumber(phone) {
      const ids = new Set<string>();
      for (let page = 0; page < DIALER_CAMPAIGN_PAGES; page++) {
        const { status, json, text } = await request("GET", "/v2.1/sales_dialer/campaigns", {
          query: { contact_number: phone, status: "all", per_page: "50", page: String(page) },
        });
        // A number Sales Dialer has no contact for (seen on the live API, 2026-12-30).
        if (status === 400 && /not\s+present/i.test(messageOf(json, text) ?? "")) return [];
        if (status < 200 || status >= 300) throw rejected(status, json, text);
        const list = Array.isArray(json?.data) ? json.data : [];
        for (const campaign of dialerCampaignsIn(list)) ids.add(campaign.id);
        const next = typeof json?.next_page_link === "string" ? json.next_page_link.trim() : "";
        if (list.length < 50 || !next) break;
      }
      return [...ids];
    },

    async addToDialerCampaign(input) {
      const campaignId = Number(input.campaignId);
      if (!Number.isSafeInteger(campaignId) || campaignId <= 0 || !/^\+1\d{10}$/.test(input.phone)) {
        throw new JustCallApiError("rejected", "The CRM didn't send it: the campaign or the number isn't valid.");
      }
      const body: Json = { campaign_id: campaignId, phone_number: input.phone, name: input.name };
      if (input.email.trim()) body.email = input.email.trim();
      const { status, json, text } = await request("POST", "/v2.1/sales_dialer/campaigns/contact", { body });
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      if (json && json.status === "failed") throw rejected(status, json, text);
      const data = Array.isArray(json?.data) ? json.data[0] : json?.data;
      const id = data && typeof data === "object" ? (data as Json).id : null;
      return { contactId: typeof id === "number" || (typeof id === "string" && /^\d+$/.test(id)) ? String(id) : null };
    },

    async removeFromDialerCampaign({ campaignId, contactId, phone }) {
      const campaign = Number(campaignId);
      const contact = contactId === null ? NaN : Number(contactId);
      // Never a request that names no contact: one contact at a time, and `remove_all` is never sent.
      const byContact = Number.isSafeInteger(contact) && contact > 0;
      if (!Number.isSafeInteger(campaign) || campaign <= 0 || (!byContact && !/^\+1\d{10}$/.test(phone))) {
        throw new JustCallApiError("rejected", "The CRM didn't ask JustCall: the campaign or the number isn't valid.");
      }
      const query: Record<string, string> = { campaign_id: String(campaign) };
      if (byContact) query.contact_id = String(contact);
      // As in JustCall's reference for this endpoint ("1213566XXXX": the country code, no "+").
      else query.phone_number = phone.slice(1);
      // Sending it twice (after a timeout) is harmless: the second finds nothing.
      const { status, json, text } = await request("DELETE", "/v2.1/sales_dialer/campaigns/contact", { query });
      if (status === 404 || (status === 400 && /not\s*(found|present|exist|in\s+(the|this)\s+campaign|part\s+of)|does\s*n[o']t\s+exist/i.test(messageOf(json, text) ?? ""))) {
        return false;
      }
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      if (json && json.status === "failed") throw rejected(status, json, text);
      return true;
    },

    async listDialerCampaignContacts(campaignId, page) {
      const campaign = Number(campaignId);
      if (!Number.isSafeInteger(campaign) || campaign <= 0 || !Number.isSafeInteger(page) || page < 0) {
        throw new JustCallApiError("rejected", "The CRM didn't ask JustCall: the campaign isn't valid.");
      }
      const { status, json, text } = await request("GET", "/v2.1/sales_dialer/campaigns/contacts", {
        query: { campaign_id: String(campaign), per_page: String(DIALER_CONTACTS_PER_PAGE), page: String(page), order: "asc" },
      });
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      if (json && json.status === "failed") throw rejected(status, json, text);
      const list = Array.isArray(json?.data) ? json.data : [];
      const total = typeof json?.total_count === "number" && Number.isFinite(json.total_count) ? json.total_count : null;
      // A short page is the last. A full one: JustCall's `next_page_link` says whether another follows
      // ("" on the last page); without that field, `total_count`, else read on (an empty page ends it).
      let more = list.length >= DIALER_CONTACTS_PER_PAGE;
      if (more && typeof json?.next_page_link === "string") more = json.next_page_link.trim() !== "";
      else if (more && total !== null) more = (page + 1) * DIALER_CONTACTS_PER_PAGE < total;
      return { contacts: dialerContactsIn(list), more, totalCount: total };
    },

    async createDialerCampaign(name) {
      const clean = name.replace(/\s+/g, " ").trim();
      if (!clean || clean.length > DIALER_CAMPAIGN_NAME_MAX) {
        throw new JustCallApiError("rejected", "The CRM didn't ask JustCall: the campaign name isn't valid.");
      }
      const { status, json, text } = await request("POST", "/v2.1/sales_dialer/campaigns", {
        body: { name: clean, country_code: DIALER_CAMPAIGN_COUNTRY },
      });
      if (status < 200 || status >= 300) throw rejected(status, json, text);
      if (json && json.status === "failed") throw rejected(status, json, text);
      // `data` is the new campaign (one object, or a list of one), in the list's shape.
      const data = Array.isArray(json?.data) ? json.data[0] : json?.data;
      const [created] = dialerCampaignsIn(data && typeof data === "object" ? [data] : []);
      if (!created) {
        throw new JustCallApiError(
          "rejected",
          "JustCall answered without the new campaign's id, so the CRM can't add leads to it. Check JustCall's Sales Dialer before trying again: the campaign may have been created.",
          status,
        );
      }
      // A campaign answer without a name gets the name sent, not "Campaign <id>".
      const answered = (data as Json).name;
      const named = typeof answered === "string" && answered.trim() ? created.name : clean;
      return { ...created, name: named };
    },
  };
}

/** A custom field's label that names the contact's company. */
const COMPANY_LABEL = /^(company|company name|organi[sz]ation|organi[sz]ation name|business|business name|account|account name)$/i;

/**
 * Unit 2.17: campaign contacts as the import reads them. The confirmed shape
 * (read-only on the live account, 2026-12-30) is `{ id, name, phone_number
 * "+1…", email, status, progress_status, added_to_campaign_at, … }`;
 * JustCall's reference adds `custom_fields[{ key, label, type, value }]` and
 * no company field, so the company is a `company` (or `company_name`) field
 * if one is ever sent, else a custom field labelled like a company.
 */
function dialerContactsIn(list: unknown[]): DialerCampaignContact[] {
  const out: DialerCampaignContact[] = [];
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const c = item as Json;
    const id = typeof c.id === "number" || (typeof c.id === "string" && /^\d+$/.test(c.id.trim())) ? String(c.id).trim() : null;
    let company = str(c.company) ?? str(c.company_name) ?? str(c.organization);
    if (!company && Array.isArray(c.custom_fields)) {
      for (const field of c.custom_fields) {
        if (!field || typeof field !== "object") continue;
        const f = field as Json;
        if (typeof f.label === "string" && COMPANY_LABEL.test(f.label.trim()) && str(f.value)) {
          company = str(f.value);
          break;
        }
      }
    }
    const phone = str(c.phone_number) ?? str(c.contact_number) ?? (typeof c.phone_number === "number" ? String(c.phone_number) : null);
    out.push({ id, name: str(c.name), company, phone, email: str(c.email), status: str(c.status) });
  }
  return out;
}

/**
 * Unit 2.16: Sales Dialer campaigns as the CRM reads them. The agents are
 * `assigned_to_id.team_members` (`{ id, name, email }`, seen on the live
 * API, 2026-12-30; the field's name says "id" but it is an object).
 */
function dialerCampaignsIn(list: unknown[]): DialerCampaign[] {
  const out: DialerCampaign[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const c = item as Json;
    const id = typeof c.id === "number" || (typeof c.id === "string" && /^\d+$/.test(c.id.trim())) ? String(c.id).trim() : null;
    if (!id) continue;
    const assigned = c.assigned_to_id && typeof c.assigned_to_id === "object" ? (c.assigned_to_id as Json).team_members : null;
    const agents: DialerCampaign["agents"] = [];
    for (const member of Array.isArray(assigned) ? assigned : []) {
      if (!member || typeof member !== "object") continue;
      const m = member as Json;
      if (typeof m.email !== "string" || !m.email.trim()) continue;
      agents.push({ name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : null, email: m.email.trim() });
    }
    out.push({
      id,
      name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : `Campaign ${id}`,
      status: typeof c.status === "string" ? c.status : null,
      agents,
    });
  }
  return out;
}

/** JustCall's answers for an id it doesn't have: 404, or 400 "Contact not found" (seen on the live API). */
function notFound(status: number, json: Json | null, text: string): boolean {
  return status === 404 || (status === 400 && /not\s*found/i.test(messageOf(json, text) ?? ""));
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
      notes: notesIn(c.notes),
    });
  }
  return out;
}

/**
 * A contact's `notes` as the CRM reads them. JustCall's docs describe a list
 * of `{ id, description, created_at }`; the live API was seen sending the
 * text as `note` (2026-12-20); both are read, and a plain string too. Null
 * when the field is missing or any note can't be read (one unread note could
 * be the newest, so the list as a whole is unknown).
 */
function notesIn(value: unknown): JustCallNote[] | null {
  if (typeof value === "string") return value.trim() ? [{ text: value, createdAt: null, id: null }] : [];
  if (!Array.isArray(value)) return null;
  const out: JustCallNote[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      out.push({ text: item, createdAt: null, id: null });
      continue;
    }
    if (!item || typeof item !== "object") return null;
    const n = item as Json;
    const text = [n.note, n.description, n.content, n.text].find((v): v is string => typeof v === "string");
    if (text === undefined) return null;
    // The time: `created_at` (the contact object's page) or `added_at` (the get and list references).
    out.push({ text, createdAt: timeOf(n.created_at ?? n.added_at ?? n.createdAt), id: noteIdOf(n.id) });
  }
  return out;
}

/** "yyyy-mm-dd hh:mm:ss" (JustCall's format; read as UTC: only the order matters), ISO, or epoch seconds/ms. */
function timeOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000;
  if (typeof value !== "string" || !value.trim()) return null;
  const s = value.trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(" ", "T")}Z` : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

function noteIdOf(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

/** "at 3:45 PM ET", Eastern like every time in the app. */
function formatResetTime(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60_000);
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(
    new Date(at),
  );
  return `at ${clock} ET (in about ${minutes} minute${minutes === 1 ? "" : "s"})`;
}
