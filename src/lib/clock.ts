/**
 * "Now", in one place (Phase 8, done rules rep-workflow-fixes.md "Working
 * rules": a fixed test clock, January 1, 2027, 11:50 AM ET by default,
 * overridden explicitly for deadline tests).
 *
 * In production `now()` is `new Date()`, always: the override below is read
 * only in a development or test build (the `process.env.NODE_ENV` read is
 * replaced by a literal when Next.js compiles, so a `next build` has the
 * constant `false` and no runtime value can turn it on) and only where the
 * test routes are on (`E2E_TEST_ROUTES=1`, which only playwright.config.ts
 * sets; src/server/test-routes.ts). The browser never sees that variable, so
 * in the browser `now()` is the browser's own clock (Playwright's `page.clock`
 * controls it; tests/e2e/helpers/clock.ts sets both together).
 *
 * The override is set through `POST /api/test/clock { now: ISO | null }`
 * (src/app/api/test/clock/route.ts). While set, the server's "now" is frozen
 * at that instant. It lives on `globalThis` so every route module of the dev
 * server shares it.
 */

const BUILT_FOR_DEV_OR_TEST = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

/** The default frozen instant for the Phase 8 rep-workflow tests: January 1, 2027, 11:50 AM ET (16:50 UTC). */
export const DEFAULT_TEST_NOW = "2027-01-01T16:50:00.000Z";

const holder = globalThis as typeof globalThis & { __properlyprTestNow?: number | null };

function overrideAllowed(): boolean {
  return BUILT_FOR_DEV_OR_TEST && process.env.NODE_ENV !== "production" && process.env.E2E_TEST_ROUTES === "1";
}

/** The current instant: the test override where one is set and allowed, else the real time. */
export function now(): Date {
  if (overrideAllowed()) {
    const frozen = holder.__properlyprTestNow;
    if (typeof frozen === "number") return new Date(frozen);
  }
  return new Date();
}

/**
 * Sets (an instant) or clears (null) the test override. Returns false, and
 * changes nothing, where the override isn't allowed (production, or the test
 * routes off).
 */
export function setTestNow(instant: Date | null): boolean {
  if (!overrideAllowed()) return false;
  holder.__properlyprTestNow = instant === null ? null : instant.getTime();
  return true;
}

/** The override's instant, or null when none is set. */
export function testNowOverride(): Date | null {
  if (!overrideAllowed()) return null;
  const frozen = holder.__properlyprTestNow;
  return typeof frozen === "number" ? new Date(frozen) : null;
}
