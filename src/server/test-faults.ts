/**
 * Test-only faults (Phase 8, rep-workflow-fixes.md 1C: "Simulate a failed
 * fetch and confirm the page exposes the failure and a retry"). A Playwright
 * test turns a named fault on with `POST /api/test/faults { name, on }`; the
 * code path named checks `throwIfTestFault(name)` and fails as a broken query
 * would.
 *
 * Same guard as the test routes and the test clock: the `process.env.NODE_ENV`
 * read is replaced by a literal when Next.js compiles, so in a `next build`
 * this is the constant `false` and no fault can be turned on; outside
 * production it also needs E2E_TEST_ROUTES=1 (only playwright.config.ts sets it).
 */

const BUILT_FOR_DEV_OR_TEST = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

export const TEST_FAULTS = ["today-work"] as const;
export type TestFault = (typeof TEST_FAULTS)[number];

const holder = globalThis as typeof globalThis & { __properlyprTestFaults?: Set<string> };

function allowed(): boolean {
  return BUILT_FOR_DEV_OR_TEST && process.env.NODE_ENV !== "production" && process.env.E2E_TEST_ROUTES === "1";
}

export function isTestFault(value: unknown): value is TestFault {
  return (TEST_FAULTS as readonly unknown[]).includes(value);
}

/** Turns a fault on or off; false (nothing changed) where faults aren't allowed. */
export function setTestFault(name: TestFault, on: boolean): boolean {
  if (!allowed()) return false;
  holder.__properlyprTestFaults ??= new Set();
  if (on) holder.__properlyprTestFaults.add(name);
  else holder.__properlyprTestFaults.delete(name);
  return true;
}

/** Throws, as a failed database read would, while the named fault is on (tests only). */
export function throwIfTestFault(name: TestFault): void {
  if (allowed() && holder.__properlyprTestFaults?.has(name)) throw new Error(`Test fault: ${name}`);
}
