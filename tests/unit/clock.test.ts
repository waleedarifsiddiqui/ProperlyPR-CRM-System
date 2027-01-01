import { afterEach, describe, expect, it, vi } from "vitest";
import { clockOverride, now, setClockOverride } from "@/lib/clock";
import { easternDate, startOfEasternDay } from "@/lib/time";

/**
 * Phase 8's fixed test clock (src/lib/clock.ts; done rules
 * docs/done/rep-workflow-fixes.md "Working rules", unit 8.5 uses it for 5A–5C):
 * the real time unless a test fixes it, and the "now" defaults follow it.
 */

// `connection()` needs a request; the route only awaits it, so a resolved stand-in is enough here.
vi.mock("next/server", () => ({ connection: async () => {} }));

afterEach(() => {
  setClockOverride(null);
  vi.unstubAllEnvs();
});

describe("now()", () => {
  it("is the real time with no override", () => {
    expect(clockOverride()).toBeNull();
    expect(Math.abs(now().getTime() - Date.now())).toBeLessThan(1_000);
  });

  it("is the fixed instant while an override is set, and the real time again once cleared", () => {
    const at = new Date("2026-12-31T20:29:00Z");
    setClockOverride(at);
    expect(now().toISOString()).toBe("2026-12-31T20:29:00.000Z");
    expect(clockOverride()?.toISOString()).toBe("2026-12-31T20:29:00.000Z");
    // A copy each time: changing the returned date doesn't move the clock.
    now().setFullYear(2000);
    expect(now().toISOString()).toBe("2026-12-31T20:29:00.000Z");
    setClockOverride(null);
    expect(clockOverride()).toBeNull();
    expect(Math.abs(now().getTime() - Date.now())).toBeLessThan(1_000);
  });

  it("refuses an invalid instant", () => {
    expect(() => setClockOverride(new Date("not a date"))).toThrow();
    expect(clockOverride()).toBeNull();
  });

  it("drives the Eastern-day defaults (easternDate, startOfEasternDay)", () => {
    setClockOverride(new Date("2027-01-01T04:30:00Z")); // Dec 31, 11:30 PM ET
    expect(easternDate()).toBe("2026-12-31");
    expect(startOfEasternDay().toISOString()).toBe("2026-12-31T05:00:00.000Z");
    setClockOverride(new Date("2027-01-01T16:50:00Z")); // Jan 1, 11:50 AM ET (the Working rules' default)
    expect(easternDate()).toBe("2027-01-01");
  });
});

describe("POST/GET /api/test/clock", () => {
  async function route() {
    return import("@/app/api/test/clock/route");
  }
  const post = (body: unknown) => new Request("http://localhost/api/test/clock", { method: "POST", body: JSON.stringify(body) });

  it("sets, reads and clears the override when the test routes are on", async () => {
    vi.stubEnv("E2E_TEST_ROUTES", "1");
    const { POST, GET } = await route();
    const set = await POST(post({ now: "2026-12-31T19:15:00Z" }));
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ now: "2026-12-31T19:15:00.000Z", fixed: true });
    expect(now().toISOString()).toBe("2026-12-31T19:15:00.000Z");
    expect(await (await GET()).json()).toEqual({ now: "2026-12-31T19:15:00.000Z", fixed: true });
    const cleared = await POST(post({ now: null }));
    expect(await cleared.json()).toEqual({ now: null, fixed: false });
    expect(clockOverride()).toBeNull();
  });

  it("refuses a body without a valid instant, and leaves the clock alone", async () => {
    vi.stubEnv("E2E_TEST_ROUTES", "1");
    const { POST } = await route();
    expect((await POST(post({ now: "yesterday-ish" }))).status).toBe(400);
    expect((await POST(post({ when: "2026-12-31T19:15:00Z" }))).status).toBe(400);
    expect((await POST(post({ now: 12345 }))).status).toBe(400);
    expect(clockOverride()).toBeNull();
  });

  it("is not there when the test routes are off", async () => {
    vi.stubEnv("E2E_TEST_ROUTES", "");
    const { POST, GET } = await route();
    expect((await POST(post({ now: "2026-12-31T19:15:00Z" }))).status).toBe(404);
    expect((await GET()).status).toBe(404);
    expect(clockOverride()).toBeNull();
  });
});
