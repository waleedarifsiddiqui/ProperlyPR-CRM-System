import { describe, expect, it, vi } from "vitest";
import {
  createInstantlyClient,
  INSTANTLY_API_ORIGIN,
  InstantlyApiError,
  instantlyClientFromEnv,
  instantlyConfig,
} from "@/server/instantly-api";

/**
 * Unit 2.7: the Instantly API client (src/server/instantly-api.ts) against a
 * stubbed `fetch`: Bearer auth, the key never in an error, the base URL
 * override only with the test routes on, rate limits, retries, and the
 * shapes it reads.
 */

const KEY = "inst-test-key-0123456789";

type Call = { url: string; init: RequestInit };

function client(responses: (Response | Error)[], extra: Partial<Parameters<typeof createInstantlyClient>[0]> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  const c = createInstantlyClient({
    apiKey: KEY,
    baseUrl: "https://api.example.test/api/v2",
    fetch: fetch as unknown as typeof globalThis.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 1_000_000,
    ...extra,
  });
  return { c, calls, sleeps };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("configuration (rule 7)", () => {
  it("reads INSTANTLY_API_KEY and uses the real API unless the test routes are on", () => {
    expect(instantlyConfig({})).toBeNull();
    expect(instantlyConfig({ INSTANTLY_API_KEY: "  " })).toBeNull();
    expect(instantlyConfig({ INSTANTLY_API_KEY: "k", INSTANTLY_API_BASE_URL: "http://localhost:9/fake" })).toEqual({
      apiKey: "k",
      baseUrl: INSTANTLY_API_ORIGIN,
    });
    expect(
      instantlyConfig({ INSTANTLY_API_KEY: "k", INSTANTLY_API_BASE_URL: "http://localhost:9/fake/", E2E_TEST_ROUTES: "1", NODE_ENV: "test" }),
    ).toEqual({ apiKey: "k", baseUrl: "http://localhost:9/fake" });
    expect(
      instantlyConfig({ INSTANTLY_API_KEY: "k", INSTANTLY_API_BASE_URL: "http://evil.example", E2E_TEST_ROUTES: "1", NODE_ENV: "production" }),
    ).toEqual({ apiKey: "k", baseUrl: INSTANTLY_API_ORIGIN });
    expect(instantlyClientFromEnv({})).toBeNull();
    expect(INSTANTLY_API_ORIGIN).toBe("https://api.instantly.ai/api/v2");
  });
});

describe("requests", () => {
  it("sends the key as a Bearer token and creates a webhook with the custom header", async () => {
    const { c, calls } = await client([
      json({ id: "019a0000-0000-7000-8000-000000000001", name: "ProperlyPR CRM", target_hook_url: "https://crm/api/instantly/webhook", event_type: "all_events", status: 1 }),
    ]);
    const hook = await c.createWebhook({
      name: "ProperlyPR CRM",
      targetUrl: "https://crm/api/instantly/webhook",
      eventType: "all_events",
      headers: { Authorization: "Bearer s3cret" },
    });
    expect(hook).toMatchObject({ id: "019a0000-0000-7000-8000-000000000001", status: 1, eventType: "all_events" });
    expect(calls[0].url).toBe("https://api.example.test/api/v2/webhooks");
    expect(calls[0].init.method).toBe("POST");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      name: "ProperlyPR CRM",
      target_hook_url: "https://crm/api/instantly/webhook",
      event_type: "all_events",
      headers: { Authorization: "Bearer s3cret" },
    });
  });

  it("lists webhooks page by page", async () => {
    const { c, calls } = await client([
      json({ items: [{ id: "a1", status: 1, disable_reason: null }], next_starting_after: "a1" }),
      json({ items: [{ id: "b2", status: -1, disable_reason: "http_401" }], next_starting_after: null }),
    ]);
    const hooks = await c.listWebhooks();
    expect(hooks.map((h) => [h.id, h.status, h.disableReason])).toEqual([
      ["a1", 1, null],
      ["b2", -1, "http_401"],
    ]);
    expect(calls[1].url).toContain("starting_after=a1");
  });

  it("finds an address's leads with the contacts filter, keeping only that address", async () => {
    const { c, calls } = await client([
      json({
        items: [
          { id: "019a0000-0000-7000-8000-00000000000a", email: "Pat@Example.org", campaign: "c1" },
          { id: "019a0000-0000-7000-8000-00000000000b", email: "pat@example.org", list_id: "l1" },
          { id: "019a0000-0000-7000-8000-00000000000c", email: "other@example.org", campaign: "c1" },
        ],
      }),
    ]);
    const found = await c.findLeadsByEmail("pat@example.org");
    expect(found.map((l) => [l.campaignId, l.listId])).toEqual([
      ["c1", null],
      [null, "l1"],
    ]);
    expect(calls[0].url).toBe("https://api.example.test/api/v2/leads/list");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ contacts: ["pat@example.org"], limit: 100 });
  });

  it("deletes a lead and a webhook; already gone is not an error", async () => {
    const { c, calls } = await client([json({}), json({ message: "Not found" }, 404), json({}), json({}, 404)]);
    expect(await c.deleteLead("019a0000-0000-7000-8000-00000000000a")).toBe(true);
    expect(await c.deleteLead("019a0000-0000-7000-8000-00000000000b")).toBe(false);
    expect(await c.deleteWebhook("019a0000-0000-7000-8000-00000000000c")).toBe(true);
    expect(await c.deleteWebhook("019a0000-0000-7000-8000-00000000000d")).toBe(false);
    expect(calls.map((x) => x.init.method)).toEqual(["DELETE", "DELETE", "DELETE", "DELETE"]);
    // No body and no JSON content type on a DELETE.
    expect(calls[0].init.body).toBeUndefined();
    expect((calls[0].init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
    // An id that isn't one is never sent.
    expect(await c.deleteLead("../webhooks")).toBe(false);
    expect(calls).toHaveLength(4);
  });
});

describe("errors", () => {
  it("a refused key names the scopes, never the key", async () => {
    const { c } = await client([json({ message: `bad key ${KEY}` }, 401)]);
    const error = await c.listWebhooks().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InstantlyApiError);
    expect((error as InstantlyApiError).kind).toBe("auth");
    expect((error as Error).message).toContain("webhooks:all");
    expect((error as Error).message).not.toContain(KEY);
  });

  it("Instantly's own message is shown without the key", async () => {
    const { c } = await client([json({ message: `webhook_url_not_public for ${KEY}` }, 400)]);
    const error = (await c
      .createWebhook({ name: "x", targetUrl: "http://localhost", eventType: "all_events", headers: {} })
      .catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("rejected");
    expect(error.message).toContain("webhook_url_not_public");
    expect(error.message).not.toContain(KEY);
  });

  it("waits out a 429 (Retry-After) and tries again, at most twice", async () => {
    const { c, sleeps } = await client([json({}, 429, { "retry-after": "3" }), json({ items: [] })]);
    expect(await c.listWebhooks()).toEqual([]);
    expect(sleeps).toEqual([3000]);
    const limited = await client([json({}, 429), json({}, 429), json({}, 429)]);
    const error = (await limited.c.listWebhooks().catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("rate_limited");
    expect(error.transient).toBe(true);
  });

  it("a read is retried once after a network failure or a 5xx; a create never is", async () => {
    const reads = await client([new TypeError("fetch failed"), json({ items: [] })]);
    expect(await reads.c.listWebhooks()).toEqual([]);
    const server = await client([json({}, 502), json({}, 503)]);
    expect(((await server.c.listWebhooks().catch((e: unknown) => e)) as InstantlyApiError).kind).toBe("server");
    const create = await client([json({}, 502), json({ id: "x" })]);
    const error = (await create.c
      .createWebhook({ name: "x", targetUrl: "https://x", eventType: "all_events", headers: {} })
      .catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("server");
    expect(create.calls).toHaveLength(1);
  });

  it("a timeout says so", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { c } = await client([timeout, timeout]);
    const error = (await c.listWebhooks().catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("timeout");
  });
});

describe("campaigns and adding a lead (unit 2.8)", () => {
  const lead = {
    email: "pat@example.org",
    firstName: "Pat",
    lastName: "Doe",
    companyName: "Food Bank",
    phone: "+17325550100",
    website: "foodbank.org",
    customVariables: { crm_link: "https://crm.example/organizations/1", crm_status: "Interested" },
  };
  const answer = (counts: Record<string, unknown>) =>
    json({
      status: "success",
      total_sent: 1,
      leads_uploaded: 0,
      in_blocklist: 0,
      blocklist_used: null,
      duplicated_leads: 0,
      skipped_count: 0,
      invalid_email_count: 0,
      incomplete_count: 0,
      duplicate_email_count: 0,
      remaining_in_plan: 100,
      created_leads: [],
      ...counts,
    });

  it("lists campaigns page by page with their name and status", async () => {
    const { c, calls } = await client([
      json({ items: [{ id: "c1", name: " Spring ", status: 1 }, { id: "", name: "broken" }], next_starting_after: "c1" }),
      json({ items: [{ id: "c2", name: "", status: 2 }], next_starting_after: null }),
    ]);
    expect(await c.listCampaigns()).toEqual([
      { id: "c1", name: "Spring", status: 1 },
      { id: "c2", name: "Unnamed campaign", status: 2 },
    ]);
    expect(calls.map((x) => x.url)).toEqual([
      "https://api.example.test/api/v2/campaigns?limit=100",
      "https://api.example.test/api/v2/campaigns?limit=100&starting_after=c1",
    ]);
    expect(calls[0].init.method).toBe("GET");
  });

  it("sends one lead to POST /leads/add with the campaign, the lead's fields and an idempotency key", async () => {
    const { c, calls } = await client([answer({ leads_uploaded: 1, created_leads: [{ index: 0, id: "lead-1", email: "pat@example.org" }] })]);
    expect(await c.addLeadToCampaign({ campaignId: "camp-1", lead, idempotencyKey: "key-1" })).toEqual({ outcome: "added", id: "lead-1" });
    expect(calls[0].url).toBe("https://api.example.test/api/v2/leads/add");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      campaign_id: "camp-1",
      idempotency_key: "key-1",
      leads: [
        {
          email: "pat@example.org",
          first_name: "Pat",
          last_name: "Doe",
          company_name: "Food Bank",
          phone: "+17325550100",
          website: "foodbank.org",
          custom_variables: { crm_link: "https://crm.example/organizations/1", crm_status: "Interested" },
        },
      ],
    });
  });

  it("leaves out an empty phone and website", async () => {
    const { c, calls } = await client([answer({ leads_uploaded: 1, created_leads: [] })]);
    expect(await c.addLeadToCampaign({ campaignId: "camp-1", lead: { ...lead, phone: null, website: null }, idempotencyKey: "k" })).toEqual({
      outcome: "added",
      id: null,
    });
    const sent = JSON.parse(String(calls[0].init.body)) as { leads: Record<string, unknown>[] };
    expect(sent.leads[0]).not.toHaveProperty("phone");
    expect(sent.leads[0]).not.toHaveProperty("website");
  });

  it("reads already in the campaign, the block list, an invalid address and a skip from the counts", async () => {
    const run = async (counts: Record<string, unknown>) =>
      (await client([answer(counts)])).c.addLeadToCampaign({ campaignId: "c", lead, idempotencyKey: "k" });
    expect(await run({ duplicated_leads: 1 })).toEqual({ outcome: "already" });
    expect(await run({ in_blocklist: 1 })).toEqual({ outcome: "blocklisted" });
    expect(await run({ invalid_email_count: 1 })).toEqual({ outcome: "invalid_email" });
    expect(await run({ skipped_count: 1 })).toEqual({ outcome: "skipped" });
    const error = (await run({}).catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("rejected");
  });

  it("retries an add once after a network failure (the idempotency key makes it safe); a refused key names campaigns:read", async () => {
    const retried = await client([new TypeError("fetch failed"), answer({ duplicated_leads: 1 })]);
    expect(await retried.c.addLeadToCampaign({ campaignId: "c", lead, idempotencyKey: "same" })).toEqual({ outcome: "already" });
    expect(retried.calls).toHaveLength(2);
    expect(JSON.parse(String(retried.calls[1].init.body)).idempotency_key).toBe("same");
    const refused = await client([json({ message: "nope" }, 403)]);
    const error = (await refused.c.listCampaigns().catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("auth");
    expect(error.message).toContain("campaigns:read");
    expect(error.message).not.toContain(KEY);
  });

  it("ready() waits out a used-up allowance before the next request", async () => {
    const { c, sleeps } = await client([json({ items: [] }, 200, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "2" })]);
    await c.listCampaigns();
    await c.ready();
    expect(sleeps).toEqual([2250]);
  });
});

describe("emails and replies (unit 2.9)", () => {
  const ID = "019b0000-0000-7000-8000-000000000001";
  const email = (extra: Record<string, unknown> = {}) => ({
    id: ID,
    thread_id: "thread-1",
    campaign_id: "camp-1",
    eaccount: "outreach@mail.example",
    from_address_email: "maria@example.org",
    to_address_email_list: "outreach@mail.example",
    lead: "maria@example.org",
    subject: "Re: Hello",
    body: { text: "Yes please", html: "<p>Yes please</p>" },
    ue_type: 2,
    is_auto_reply: 0,
    step: 1,
    timestamp_email: "2026-12-20T15:00:00.000Z",
    ...extra,
  });

  it("lists a lead's emails in one campaign, oldest first, at most two pages, and reads Instantly's Email object", async () => {
    const { c, calls } = await client([
      json({ items: [email(), { id: "" }], next_starting_after: "p2" }),
      json({ items: [email({ id: "e2", body_fallback_reason: "too_large", step: "2", is_auto_reply: 1 })], next_starting_after: "p3" }),
    ]);
    const out = await c.listEmails({ lead: "maria@example.org", campaignId: "camp-1" });
    expect(calls.map((x) => x.url)).toEqual([
      "https://api.example.test/api/v2/emails?lead=maria%40example.org&limit=100&sort_order=asc&campaign_id=camp-1",
      "https://api.example.test/api/v2/emails?lead=maria%40example.org&limit=100&sort_order=asc&campaign_id=camp-1&starting_after=p2",
    ]);
    expect(out).toEqual([
      {
        id: ID,
        threadId: "thread-1",
        campaignId: "camp-1",
        eaccount: "outreach@mail.example",
        fromEmail: "maria@example.org",
        toEmails: "outreach@mail.example",
        lead: "maria@example.org",
        subject: "Re: Hello",
        text: "Yes please",
        html: "<p>Yes please</p>",
        bodyPartial: false,
        ueType: 2,
        isAutoReply: false,
        step: "1",
        at: "2026-12-20T15:00:00.000Z",
      },
      expect.objectContaining({ id: "e2", bodyPartial: true, step: "2", isAutoReply: true }),
    ]);
  });

  it("reads one email; an unknown one is null, a malformed id isn't asked about", async () => {
    const { c, calls } = await client([json(email()), json({ message: "Not found" }, 404)]);
    expect((await c.getEmail(ID))?.text).toBe("Yes please");
    expect(await c.getEmail(ID)).toBeNull();
    expect(await c.getEmail("../campaigns")).toBeNull();
    expect(calls.map((x) => x.url)).toEqual([`https://api.example.test/api/v2/emails/${ID}`, `https://api.example.test/api/v2/emails/${ID}`]);
  });

  it("sends a reply to POST /emails/reply with exactly the documented fields", async () => {
    const { c, calls } = await client([json(email({ id: "sent-1", ue_type: 3 }))]);
    const sent = await c.replyToEmail({ replyToUuid: ID, eaccount: "outreach@mail.example", subject: "Re: Hello", text: "Hi\nthere", html: "Hi<br/>there" });
    expect(sent).toEqual({ id: "sent-1", threadId: "thread-1", at: "2026-12-20T15:00:00.000Z" });
    expect(calls[0].url).toBe("https://api.example.test/api/v2/emails/reply");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      reply_to_uuid: ID,
      eaccount: "outreach@mail.example",
      subject: "Re: Hello",
      body: { text: "Hi\nthere", html: "Hi<br/>there" },
    });
  });

  it("a sent reply whose answer can't be read still counts as sent", async () => {
    const { c } = await client([json({ ok: true })]);
    expect(await c.replyToEmail({ replyToUuid: ID, eaccount: "a@b.c", subject: "s", text: "t", html: "t" })).toEqual({ id: null, threadId: null, at: null });
  });

  it("a reply is never sent twice: no retry after a network failure, a timeout, a 5xx or a 429", async () => {
    const send = (c: Awaited<ReturnType<typeof client>>["c"]) =>
      c.replyToEmail({ replyToUuid: ID, eaccount: "a@b.c", subject: "s", text: "t", html: "t" }).catch((e: unknown) => e as InstantlyApiError);
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const cases: [Response | Error, string][] = [
      [new TypeError("fetch failed"), "network"],
      [timeout, "timeout"],
      [json({ message: "boom" }, 502), "server"],
      [json({ message: "slow down" }, 429, { "retry-after": "1" }), "rate_limited"],
      [json({ message: "nope" }, 401), "auth"],
      [json({ message: "pay" }, 402), "plan"],
      [json({ message: "Email not found" }, 404), "rejected"],
    ];
    for (const [response, kind] of cases) {
      const { c, calls, sleeps } = await client([response, json(email())]);
      const error = await send(c);
      expect(error).toBeInstanceOf(InstantlyApiError);
      expect((error as InstantlyApiError).kind).toBe(kind);
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    }
  });

  it("Instantly's send_outcome_unknown failure is 'uncertain': it may have gone out", async () => {
    const { c } = await client([
      json({ statusCode: 400, error: "Bad Request", code: "send_outcome_unknown", send_outcome_unknown: true, display_message: "Unknown", email_id: ID }, 400),
    ]);
    const error = (await c.replyToEmail({ replyToUuid: ID, eaccount: "a@b.c", subject: "s", text: "t", html: "t" }).catch((e: unknown) => e)) as InstantlyApiError;
    expect(error.kind).toBe("uncertain");
    expect(error.message).toContain("Unibox");
    const plain = await client([json({ message: "eaccount is not part of the workspace", display_message: "That mailbox isn't in this workspace" }, 400)]);
    const refused = (await plain.c.replyToEmail({ replyToUuid: ID, eaccount: "a@b.c", subject: "s", text: "t", html: "t" }).catch((e: unknown) => e)) as InstantlyApiError;
    expect(refused.kind).toBe("rejected");
    expect(refused.message).toBe("Instantly refused it (HTTP 400): That mailbox isn't in this workspace");
  });

  it("the campaign list carries each campaign's sending mailboxes, when Instantly lists them", async () => {
    const { c } = await client([
      json({
        items: [
          { id: "c1", name: "A", status: 1, email_list: ["a@mail.example", "", 4] },
          { id: "c2", name: "B", status: 1, email_list: [], email_tag_list: ["tag-1"] },
          { id: "c3", name: "C", status: 1 },
        ],
      }),
    ]);
    expect(await c.listCampaigns()).toEqual([
      { id: "c1", name: "A", status: 1, mailboxes: ["a@mail.example"] },
      { id: "c2", name: "B", status: 1, mailboxes: [], mailboxesByTag: true },
      { id: "c3", name: "C", status: 1 },
    ]);
  });
});