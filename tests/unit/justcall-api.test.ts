import { describe, expect, it, vi } from "vitest";
import {
  createJustCallClient,
  JustCallApiError,
  justCallConfig,
  JUSTCALL_API_ORIGIN,
  type JustCallClientOptions,
  type JustCallContactInput,
} from "@/server/justcall-api";

/**
 * The JustCall API client (unit 2.4), with `fetch` mocked: no request ever
 * leaves the test. Shapes follow JustCall's v2.1 contacts reference and what
 * the live API answered to read-only requests on 2026-12-20 (status codes,
 * `{"status":"failed","message":"Unauthorized"}`, 400 "Contact not found",
 * rate-limit headers in seconds from now).
 */

const KEY = "test-key-abc123";
const SECRET = "test-secret-xyz789";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch that answers each call with the next reply and records the requests. */
function fakeFetch(...replies: Reply[]) {
  const calls: { url: URL; init: RequestInit; body: unknown }[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : null });
    const reply = replies.length > 1 ? replies.shift()! : replies[0];
    if (reply instanceof Error) throw reply;
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: reply.headers,
    });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function client(fetchFn: typeof fetch, extra: Partial<JustCallClientOptions> = {}) {
  const clock = { t: 1_800_000_000_000 };
  const sleeps: number[] = [];
  const c = createJustCallClient({
    apiKey: KEY,
    apiSecret: SECRET,
    baseUrl: JUSTCALL_API_ORIGIN,
    fetch: fetchFn,
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    ...extra,
  });
  return { c, sleeps, clock };
}

const INPUT: JustCallContactInput = {
  firstName: "Maria",
  lastName: "Lopez Garcia",
  phone: "+16095550142",
  email: "maria@example.org",
  company: "Harbor Food Pantry",
  notes: "ProperlyPR CRM · Interested · Sehar · https://crm.example/organizations/1",
};

const ok = (data: unknown, headers: Record<string, string> = {}) => ({ status: 200, body: { status: "success", data }, headers });

describe("configuration", () => {
  it("needs both the key and the secret", () => {
    expect(justCallConfig({})).toBeNull();
    expect(justCallConfig({ JUSTCALL_API_KEY: KEY })).toBeNull();
    expect(justCallConfig({ JUSTCALL_API_SECRET: SECRET })).toBeNull();
    expect(justCallConfig({ JUSTCALL_API_KEY: " ", JUSTCALL_API_SECRET: SECRET })).toBeNull();
    expect(justCallConfig({ JUSTCALL_API_KEY: KEY, JUSTCALL_API_SECRET: SECRET })).toEqual({
      apiKey: KEY,
      apiSecret: SECRET,
      baseUrl: "https://api.justcall.io",
    });
  });

  it("honours JUSTCALL_API_BASE_URL only where the test routes are on", () => {
    const env = { JUSTCALL_API_KEY: KEY, JUSTCALL_API_SECRET: SECRET, JUSTCALL_API_BASE_URL: "http://localhost:3100/api/test/justcall/" };
    expect(justCallConfig(env)?.baseUrl).toBe("https://api.justcall.io");
    expect(justCallConfig({ ...env, E2E_TEST_ROUTES: "1", NODE_ENV: "production" })?.baseUrl).toBe("https://api.justcall.io");
    expect(justCallConfig({ ...env, E2E_TEST_ROUTES: "1", NODE_ENV: "test" })?.baseUrl).toBe("http://localhost:3100/api/test/justcall");
  });
});

describe("requests", () => {
  it("looks a number up across the team with the key and secret in the Authorization header", async () => {
    const f = fakeFetch(ok([{ id: 11, contact_number: "16095550142", parent_contact_id: null }, { id: 12, contact_number: "16095550142", parent_contact_id: 11 }]));
    const { c } = client(f.fn);
    const found = await c.findContactsByNumber("+16095550142");
    expect(found).toEqual([
      { id: "11", contactNumber: "16095550142", parentContactId: null, notes: null },
      { id: "12", contactNumber: "16095550142", parentContactId: "11", notes: null },
    ]);
    const [call] = f.calls;
    expect(call.init.method).toBe("GET");
    expect(`${call.url.origin}${call.url.pathname}`).toBe("https://api.justcall.io/v2.1/contacts");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ contact_number: "+16095550142", across_team: "true", per_page: "50" });
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`${KEY}:${SECRET}`);
    expect(headers.Accept).toBe("application/json");
    // Every request carries a timeout.
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("creates a contact for every agent with exactly the documented fields, leaving empty ones out", async () => {
    const f = fakeFetch(ok([{ id: 77, contact_number: "+16095550142" }]));
    const { c } = client(f.fn);
    expect(await c.createContact(INPUT)).toEqual({ id: "77", contactNumber: "+16095550142", parentContactId: null, notes: null });
    expect(f.calls[0].init.method).toBe("POST");
    expect(f.calls[0].body).toEqual({
      first_name: "Maria",
      last_name: "Lopez Garcia",
      contact_number: "+16095550142",
      email: "maria@example.org",
      company: "Harbor Food Pantry",
      notes: INPUT.notes,
      across_team: true,
    });

    const g = fakeFetch(ok({ id: 78 }));
    await client(g.fn).c.createContact({ ...INPUT, lastName: "", email: "" });
    expect(g.calls[0].body).not.toHaveProperty("last_name");
    expect(g.calls[0].body).not.toHaveProperty("email");
  });

  it("updates by id, sending the notes as JustCall's list, and answers null when the contact is gone", async () => {
    const f = fakeFetch(ok([{ id: 77, contact_number: "+16095550142" }]));
    const { c } = client(f.fn);
    expect(await c.updateContact("77", { ...INPUT, lastName: "", email: "" })).toMatchObject({ id: "77" });
    expect(f.calls[0].init.method).toBe("PUT");
    expect(f.calls[0].url.pathname).toBe("/v2.1/contacts");
    expect(f.calls[0].body).toEqual({
      id: 77,
      first_name: "Maria",
      // Sent empty on purpose: it replaces an old last name such as "| EIN 13-…".
      last_name: "",
      contact_number: "+16095550142",
      email: "",
      company: "Harbor Food Pantry",
      notes: [{ note: INPUT.notes }],
    });

    // What JustCall answered for an id it doesn't have (seen on the live API).
    const gone = fakeFetch({ status: 400, body: { status: "failed", message: "Contact not found" } });
    expect(await client(gone.fn).c.updateContact("77", INPUT)).toBeNull();
    const missing = fakeFetch({ status: 404, body: { status: "failed", message: "Not found" } });
    expect(await client(missing.fn).c.updateContact("77", INPUT)).toBeNull();
    // An id that isn't a number is never sent.
    const none = fakeFetch(ok([]));
    expect(await client(none.fn).c.updateContact("abc", INPUT)).toBeNull();
    expect(none.calls).toHaveLength(0);
  });

  it("an update with an empty note sends no notes field (JustCall would add it)", async () => {
    const f = fakeFetch(ok([{ id: 77 }]));
    await client(f.fn).c.updateContact("77", { ...INPUT, notes: "" });
    expect(f.calls[0].body).toEqual({
      id: 77,
      first_name: "Maria",
      last_name: "Lopez Garcia",
      contact_number: "+16095550142",
      email: "maria@example.org",
      company: "Harbor Food Pantry",
    });
    const g = fakeFetch(ok([{ id: 77 }]));
    await client(g.fn).c.updateContact("77", { ...INPUT, notes: "   " });
    expect(g.calls[0].body).not.toHaveProperty("notes");
  });

  it("reads one contact by id with its notes, in the shapes JustCall was seen and documented to use", async () => {
    const live = fakeFetch(
      ok([
        {
          id: 205074,
          contact_number: "+16095550142",
          notes: [
            { id: 31, note: "ProperlyPR CRM · Interested", created_at: "2026-12-20 14:03:07" },
            { id: "32", note: "Second", created_at: "2026-12-20T14:05:00Z" },
          ],
        },
      ]),
    );
    const { c } = client(live.fn);
    expect(await c.getContact("205074")).toEqual({
      id: "205074",
      contactNumber: "+16095550142",
      parentContactId: null,
      notes: [
        { text: "ProperlyPR CRM · Interested", createdAt: Date.UTC(2026, 11, 20, 14, 3, 7), id: 31 },
        { text: "Second", createdAt: Date.UTC(2026, 11, 20, 14, 5, 0), id: 32 },
      ],
    });
    expect(live.calls[0].init.method).toBe("GET");
    expect(live.calls[0].url.pathname).toBe("/v2.1/contacts/205074");
    expect((live.calls[0].init.headers as Record<string, string>).Authorization).toBe(`${KEY}:${SECRET}`);

    // As the docs describe it (`description`), `data` as one object, plain strings, epoch seconds.
    const documented = fakeFetch(ok({ id: 9, notes: [{ id: "5678", description: "wants a demo", created_at: 1_800_000_000 }, "plain"] }));
    expect((await client(documented.fn).c.getContact("9"))?.notes).toEqual([
      { text: "wants a demo", createdAt: 1_800_000_000_000, id: 5678 },
      { text: "plain", createdAt: null, id: null },
    ]);
    // The contact itself with no `data` wrapper; notes as one string; no notes.
    expect((await client(fakeFetch({ status: 200, body: { id: 9, notes: "one note" } }).fn).c.getContact("9"))?.notes).toEqual([
      { text: "one note", createdAt: null, id: null },
    ]);
    expect((await client(fakeFetch(ok({ id: 9, notes: [] })).fn).c.getContact("9"))?.notes).toEqual([]);
    expect((await client(fakeFetch(ok({ id: 9 })).fn).c.getContact("9"))?.notes).toBeNull();
    // A note the CRM can't read makes the whole list unknown.
    expect((await client(fakeFetch(ok({ id: 9, notes: [{ note: "a" }, { body: 1 }] })).fn).c.getContact("9"))?.notes).toBeNull();
    expect((await client(fakeFetch(ok({ id: 9, notes: [{ note: "a" }, null] })).fn).c.getContact("9"))?.notes).toBeNull();
    expect((await client(fakeFetch(ok({ id: 9, notes: { note: "a" } })).fn).c.getContact("9"))?.notes).toBeNull();
    // `added_at` (the get and list references' name for the time).
    expect((await client(fakeFetch(ok({ id: 9, notes: [{ id: 4, note: "a", added_at: "2026-12-20 09:30:00" }] })).fn).c.getContact("9"))?.notes).toEqual([
      { text: "a", createdAt: Date.UTC(2026, 11, 20, 9, 30, 0), id: 4 },
    ]);
    // Unreadable times and ids are left out, not guessed.
    expect((await client(fakeFetch(ok({ id: 9, notes: [{ note: "a", created_at: "soon", id: "n-1" }] })).fn).c.getContact("9"))?.notes).toEqual([
      { text: "a", createdAt: null, id: null },
    ]);
  });

  it("getContact: null for an id JustCall doesn't have (400 'Contact not found' or 404), another contact's answer, or an id that isn't a number", async () => {
    expect(await client(fakeFetch({ status: 400, body: { status: "failed", message: "Contact not found" } }).fn).c.getContact("77")).toBeNull();
    expect(await client(fakeFetch({ status: 404, body: { status: "failed", message: "Not found" } }).fn).c.getContact("77")).toBeNull();
    expect(await client(fakeFetch(ok([{ id: 78 }])).fn).c.getContact("77")).toBeNull();
    expect(await client(fakeFetch(ok([])).fn).c.getContact("77")).toBeNull();
    const none = fakeFetch(ok([]));
    expect(await client(none.fn).c.getContact("abc")).toBeNull();
    expect(none.calls).toHaveLength(0);
    // Other refusals are errors, as for any request (the export treats them as notes unknown).
    const refused = await client(fakeFetch({ status: 400, body: { status: "failed", message: "Bad" } }).fn).c.getContact("77").catch((e) => e);
    expect(refused).toMatchObject({ kind: "rejected", status: 400 });
    // A read is tried once more on 5xx.
    const flaky = fakeFetch({ status: 502, body: {} }, ok([{ id: 77, notes: [] }]));
    expect((await client(flaky.fn).c.getContact("77"))?.notes).toEqual([]);
    expect(flaky.calls).toHaveLength(2);
  });

  it("the lookup by number carries each contact's notes when JustCall sends them", async () => {
    const f = fakeFetch(ok([{ id: 11, contact_number: "16095550142", notes: [{ id: 1, note: "x", created_at: "2026-12-20 10:00:00" }] }]));
    expect((await client(f.fn).c.findContactsByNumber("+16095550142"))[0].notes).toEqual([
      { text: "x", createdAt: Date.UTC(2026, 11, 20, 10, 0, 0), id: 1 },
    ]);
  });
});

describe("failures", () => {
  it("401 and 403: a clear message naming the variables, never the key or the secret", async () => {
    for (const status of [401, 403]) {
      const f = fakeFetch({ status, body: { status: "failed", message: "Unauthorized" } });
      const error = await client(f.fn).c.findContactsByNumber("+16095550142").catch((e) => e);
      expect(error).toBeInstanceOf(JustCallApiError);
      expect(error).toMatchObject({ kind: "auth", status, stopsBatch: true });
      expect(error.message).toContain("JUSTCALL_API_KEY");
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain(SECRET);
      expect(f.calls).toHaveLength(1);
    }
  });

  it("a 403 that is a validation error is JustCall refusing the contact, not the key", async () => {
    const f = fakeFetch({ status: 403, body: { status: "failed", message: "The email must be a valid email address." } });
    const error = await client(f.fn).c.createContact(INPUT).catch((e) => e);
    expect(error).toMatchObject({ kind: "rejected", stopsBatch: false });
    expect(error.message).toContain("The email must be a valid email address.");
  });

  it("other 4xx: JustCall's own message, scrubbed of the key and secret", async () => {
    const f = fakeFetch({ status: 400, body: { status: "failed", message: `bad request for ${KEY}:${SECRET}` } });
    const error = await client(f.fn).c.createContact(INPUT).catch((e) => e);
    expect(error).toMatchObject({ kind: "rejected", status: 400, stopsBatch: false });
    expect(error.message).toContain("JustCall refused it (HTTP 400)");
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).toContain("[hidden]");
  });

  it("429: waits for the burst window and tries again, a bounded number of times", async () => {
    const limited = { status: 429, body: { status: "failed", message: "Too Many Requests" }, headers: { "x-rate-limit-burst-remaining": "0", "x-rate-limit-burst-reset": "20", "x-rate-limit-remaining": "3000", "x-rate-limit-reset": "900" } };
    const f = fakeFetch(limited, ok([]));
    const { c, sleeps } = client(f.fn);
    expect(await c.findContactsByNumber("+16095550142")).toEqual([]);
    expect(f.calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(20_000);
    expect(sleeps[0]).toBeLessThan(21_000);

    const always = fakeFetch(limited);
    const run = client(always.fn);
    const error = await run.c.findContactsByNumber("+16095550142").catch((e) => e);
    expect(error).toMatchObject({ kind: "rate_limited", stopsBatch: true });
    expect(error.message).toMatch(/rate limit/i);
    // The first try and two more, then it stops.
    expect(always.calls).toHaveLength(3);
  });

  it("429 with the hourly limit used up: stops at once with when it resets, no long wait", async () => {
    const f = fakeFetch({ status: 429, body: {}, headers: { "x-rate-limit-burst-remaining": "10", "x-rate-limit-remaining": "0", "x-rate-limit-reset": "1800" } });
    const { c, sleeps } = client(f.fn);
    const error = await c.createContact(INPUT).catch((e) => e);
    expect(error).toMatchObject({ kind: "rate_limited" });
    expect(error.message).toMatch(/hourly API limit/);
    expect(error.message).toMatch(/ET \(in about 30 minutes\)/);
    expect(sleeps).toEqual([]);
    expect(f.calls).toHaveLength(1);
  });

  it("reads reset headers given as epoch seconds too (as JustCall's docs describe them)", async () => {
    // The test clock starts at 1_800_000_000_000 ms; reset 10 s later, as epoch seconds.
    const f = fakeFetch(
      { status: 429, body: {}, headers: { "x-rate-limit-burst-remaining": "0", "x-rate-limit-burst-reset": String(1_800_000_000 + 10) } },
      ok([]),
    );
    const { c, sleeps } = client(f.fn);
    await c.findContactsByNumber("+16095550142");
    expect(sleeps[0]).toBeGreaterThanOrEqual(10_000);
    expect(sleeps[0]).toBeLessThan(11_000);
  });

  it("waits before the next request when the burst allowance is used up", async () => {
    const f = fakeFetch(ok([], { "x-rate-limit-burst-remaining": "0", "x-rate-limit-burst-reset": "3" }), ok([]));
    const { c, sleeps } = client(f.fn);
    await c.findContactsByNumber("+16095550142");
    expect(sleeps).toEqual([]);
    await c.findContactsByNumber("+16095550143");
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(3_000);
  });

  it("ready() does that wait up front, so the next request goes straight out; it refuses when the hour is used up", async () => {
    const f = fakeFetch(ok([], { "x-rate-limit-burst-remaining": "0", "x-rate-limit-burst-reset": "3" }), ok([]));
    const { c, sleeps } = client(f.fn);
    await c.ready();
    expect(sleeps).toEqual([]);
    await c.findContactsByNumber("+16095550142");
    await c.ready();
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(3_000);
    await c.findContactsByNumber("+16095550143");
    expect(sleeps).toHaveLength(1);

    const hourly = fakeFetch(ok([], { "x-rate-limit-burst-remaining": "10", "x-rate-limit-remaining": "0", "x-rate-limit-reset": "600" }));
    const h = client(hourly.fn);
    await h.c.findContactsByNumber("+16095550142");
    const error = await h.c.ready().catch((e) => e);
    expect(error).toMatchObject({ kind: "rate_limited" });
    expect(hourly.calls).toHaveLength(1);
  });

  it("5xx: a lookup or an update is tried once more; a create never is (no duplicate contact)", async () => {
    const f = fakeFetch({ status: 502, body: {} }, ok([]));
    expect(await client(f.fn).c.findContactsByNumber("+16095550142")).toEqual([]);
    expect(f.calls).toHaveLength(2);

    const down = fakeFetch({ status: 503, body: {} });
    const error = await client(down.fn).c.updateContact("77", INPUT).catch((e) => e);
    expect(error).toMatchObject({ kind: "server", status: 503, stopsBatch: false });
    expect(error.message).toContain("HTTP 503");
    expect(down.calls).toHaveLength(2);

    const create = fakeFetch({ status: 500, body: {} });
    const createError = await client(create.fn).c.createContact(INPUT).catch((e) => e);
    expect(createError).toMatchObject({ kind: "server" });
    expect(create.calls).toHaveLength(1);
  });

  it("network failures and timeouts", async () => {
    const down = fakeFetch(new TypeError("fetch failed"));
    expect(await client(down.fn).c.findContactsByNumber("+16095550142").catch((e) => e)).toMatchObject({ kind: "network" });
    expect(down.calls).toHaveLength(2);

    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const slow = fakeFetch(timeout);
    const error = await client(slow.fn).c.createContact(INPUT).catch((e) => e);
    expect(error).toMatchObject({ kind: "timeout" });
    expect(error.message).toContain("15 seconds");
    expect(slow.calls).toHaveLength(1);
  });

  it("a create JustCall answers without an id is an error", async () => {
    const f = fakeFetch(ok([]));
    expect(await client(f.fn).c.createContact(INPUT).catch((e) => e)).toMatchObject({ kind: "rejected" });
  });
});

describe("deleting a contact (unit 2.12)", () => {
  it("sends DELETE /v2.1/contacts?id= with no body, and reads success", async () => {
    const f = fakeFetch({ status: 200, body: { status: "success" } });
    expect(await client(f.fn).c.deleteContact("913")).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].init.method).toBe("DELETE");
    expect(f.calls[0].url.pathname).toBe("/v2.1/contacts");
    expect(Object.fromEntries(f.calls[0].url.searchParams)).toEqual({ id: "913" });
    expect(f.calls[0].init.body).toBeUndefined();
    expect(f.calls[0].init.headers).toMatchObject({ Authorization: `${KEY}:${SECRET}` });
  });

  it("an unknown contact (404, or 400 'not found') counts as already gone", async () => {
    expect(await client(fakeFetch({ status: 404, body: { status: "failed", message: "Not found" } }).fn).c.deleteContact("1")).toBe(false);
    expect(await client(fakeFetch({ status: 400, body: { status: "failed", message: "Contact not found" } }).fn).c.deleteContact("1")).toBe(false);
    // Not a JustCall id: nothing is sent.
    const none = fakeFetch({ status: 200, body: { status: "success" } });
    expect(await client(none.fn).c.deleteContact("abc")).toBe(false);
    expect(none.calls).toHaveLength(0);
  });

  it("a refusal or `status: failed` is an error; a 5xx is tried once more", async () => {
    expect(await client(fakeFetch({ status: 422, body: { message: "Locked" } }).fn).c.deleteContact("7").catch((e) => e)).toMatchObject({
      kind: "rejected",
    });
    expect(await client(fakeFetch({ status: 200, body: { status: "failed" } }).fn).c.deleteContact("7").catch((e) => e)).toBeInstanceOf(
      JustCallApiError,
    );
    const flaky = fakeFetch({ status: 503, body: {} }, { status: 200, body: { status: "success" } });
    expect(await client(flaky.fn).c.deleteContact("7")).toBe(true);
    expect(flaky.calls).toHaveLength(2);
  });
});
