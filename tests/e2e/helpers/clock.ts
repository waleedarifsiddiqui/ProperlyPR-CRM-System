import { expect, type APIRequestContext, type Page } from "@playwright/test";

/** The Working rules' default test clock: January 1, 2027, 11:50 AM ET (src/lib/clock.ts). */
export const DEFAULT_TEST_NOW = "2027-01-01T16:50:00.000Z";

function requestOf(target: Page | APIRequestContext): APIRequestContext {
  return "request" in target ? target.request : target;
}

/** Freezes the e2e server's clock at `iso` (POST /api/test/clock). */
export async function setClock(target: Page | APIRequestContext, iso: string = DEFAULT_TEST_NOW): Promise<void> {
  const response = await requestOf(target).post("/api/test/clock", { data: { now: iso } });
  expect(response.ok(), await response.text()).toBeTruthy();
}

/** Puts the e2e server back on the real time. */
export async function resetClock(target: Page | APIRequestContext): Promise<void> {
  const response = await requestOf(target).post("/api/test/clock", { data: { now: null } });
  expect(response.ok(), await response.text()).toBeTruthy();
}
