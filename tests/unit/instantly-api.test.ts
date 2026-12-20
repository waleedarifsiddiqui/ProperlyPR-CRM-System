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
