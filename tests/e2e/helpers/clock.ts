import { expect, type Page } from "@playwright/test";
import { DEFAULT_TEST_NOW } from "../../../src/lib/clock";

export { DEFAULT_TEST_NOW };

/**
 * The fixed test clock (Phase 8 Working rules: January 1, 2027, 11:50 AM ET
 * by default, overridden explicitly for deadline tests). Sets the server's
 * "now" (POST /api/test/clock, read by `now()` in src/lib/clock.ts) and the
 * browser's (`page.clock.setFixedTime`: Date is frozen at that instant, timers
 * keep running, so the live stream and refreshes still work) to the same
 * instant. Call before `page.goto` for the first render to use it; call again
 * to move both clocks.
 *
 * The server's override is shared by the whole test server, so the specs that
 * use it run in their own isolated, serial project (playwright.config.ts,
 * `E2E_REP_WORKFLOW=1`).
 */
export async function setClock(page: Page, iso: string = DEFAULT_TEST_NOW): Promise<void> {
  const response = await page.request.post("/api/test/clock", { data: { now: iso } });
  expect(response.ok(), "the test clock route answered").toBe(true);
  await page.clock.setFixedTime(new Date(iso));
}

/** Clears the server's override (the real time again). The browser's clock ends with its page. */
export async function resetClock(page: Page): Promise<void> {
  await page.request.post("/api/test/clock", { data: { now: null } });
}
