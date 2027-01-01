/**
 * "Now" for the server, the scheduler and the browser: the single place they
 * read the current time from (Phase 8's fixed test clock, done rules
 * docs/done/rep-workflow-fixes.md "Working rules": "Freeze the default test
 * clock ... Override it explicitly for deadline tests").
 *
 * In production, and whenever no override is set, it is the real time. The
 * override is a fixed instant kept on `globalThis` (so every module graph of
 * one server process sees the same value). Only the test-only route
 * `POST /api/test/clock` sets it (src/app/api/test/clock/route.ts, served
 * only when E2E_TEST_ROUTES=1, like the other test routes); unit tests may
 * call `setClockOverride` directly. In the browser nothing sets it, so it is
 * the browser's own clock (which Playwright's `page.clock` can fix).
 *
 * Database defaults (`now()` in SQL) are not covered: they are the database
 * server's time.
 */

const KEY = "__properlyprClockOverride";

type WithClock = typeof globalThis & { [KEY]?: number | null };

/** The current instant: the test override when one is set, else the real time. */
export function now(): Date {
  const override = (globalThis as WithClock)[KEY];
  return typeof override === "number" ? new Date(override) : new Date();
}

/** The override, or null when the clock is the real one. */
export function clockOverride(): Date | null {
  const override = (globalThis as WithClock)[KEY];
  return typeof override === "number" ? new Date(override) : null;
}

/** Fixes "now" at `at` (tests only), or back to the real time with null. */
export function setClockOverride(at: Date | null): void {
  if (at !== null && Number.isNaN(at.getTime())) throw new Error("setClockOverride needs a valid instant.");
  (globalThis as WithClock)[KEY] = at === null ? null : at.getTime();
}
