/**
 * Phase 8 (docs/done/rep-workflow-fixes.md, Working rules): the single place
 * the server reads "now" from. In production it is the real time. The
 * end-to-end server can freeze it (POST /api/test/clock, served only when
 * E2E_TEST_ROUTES=1, src/app/api/test/clock/route.ts) so a test runs at the
 * Working rules' default instant, January 1, 2027, 11:50 AM ET, or at a
 * deadline it chooses.
 *
 * The override lives on `globalThis`, so every module instance in one server
 * process (the dev server's route bundles included) reads the same value.
 */

/** The Working rules' default test clock: January 1, 2027, 11:50 AM ET. */
export const DEFAULT_TEST_NOW = "2027-01-01T16:50:00.000Z";

const globalForClock = globalThis as typeof globalThis & { __properlyprClockOverride?: number | null };

/** Now: the override when a test set one, else the real time. */
export function now(): Date {
  const override = globalForClock.__properlyprClockOverride;
  return typeof override === "number" ? new Date(override) : new Date();
}

/**
 * Sets (an instant) or clears (null) the override. Only the test route calls
 * this; it returns false for a value that isn't a valid instant.
 */
export function setClockOverride(instant: string | Date | null): boolean {
  if (instant === null) {
    globalForClock.__properlyprClockOverride = null;
    return true;
  }
  const at = instant instanceof Date ? instant.getTime() : Date.parse(instant);
  if (!Number.isFinite(at)) return false;
  globalForClock.__properlyprClockOverride = at;
  return true;
}

/** The override as an ISO instant, or null when the real time is used. */
export function clockOverride(): string | null {
  const override = globalForClock.__properlyprClockOverride;
  return typeof override === "number" ? new Date(override).toISOString() : null;
}
