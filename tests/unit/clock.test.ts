import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TEST_NOW, now, setTestNow } from "@/lib/clock";
import { easternDate, startOfEasternDay } from "@/lib/time";

/**
 * Unit 8.5: the "now" defaults it wired to the shared test clock
 * (src/lib/clock.ts, unit 8.1; the clock itself is tested in
 * tests/unit/today-overdue.test.ts). The Eastern-day helpers follow it, so
 * the lists, Emails due and the obligation read the frozen sales day; the
 * service-level reads are checked through tests/unit/email-reset-case.test.ts.
 */

beforeEach(() => {
  vi.stubEnv("E2E_TEST_ROUTES", "1");
});

afterEach(() => {
  setTestNow(null);
  vi.unstubAllEnvs();
});

describe("easternDate() and startOfEasternDay() with no argument", () => {
  it("read the test clock: the Eastern day of the frozen instant, not the real one", () => {
    expect(setTestNow(new Date("2027-01-01T04:30:00Z"))).toBe(true); // Dec 31, 11:30 PM ET
    expect(easternDate()).toBe("2026-12-31");
    expect(startOfEasternDay().toISOString()).toBe("2026-12-31T05:00:00.000Z");
    expect(setTestNow(new Date(DEFAULT_TEST_NOW))).toBe(true); // Jan 1, 11:50 AM ET (the Working rules' default)
    expect(easternDate()).toBe("2027-01-01");
    expect(startOfEasternDay().toISOString()).toBe("2027-01-01T05:00:00.000Z");
  });

  it("are the real day again once the clock is cleared", () => {
    setTestNow(new Date("2020-06-01T12:00:00Z"));
    setTestNow(null);
    expect(Math.abs(now().getTime() - Date.now())).toBeLessThan(1_000);
    expect(easternDate()).toBe(easternDate(new Date()));
  });

  it("are the real day where the test routes are off, whatever was set", () => {
    vi.stubEnv("E2E_TEST_ROUTES", "");
    expect(setTestNow(new Date("2020-06-01T12:00:00Z"))).toBe(false);
    expect(easternDate()).toBe(easternDate(new Date()));
  });
});
