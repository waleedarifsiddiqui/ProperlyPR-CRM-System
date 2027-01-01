import { expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * Phase 8's fixed clock for end-to-end tests (src/lib/clock.ts,
 * POST /api/test/clock). `setClock` fixes the test server's "now" and, given
 * a page, the browser's clock too (Playwright's `page.clock.setFixedTime`:
 * Date.now and new Date() return that instant, timers keep running), so the
 * server, the scheduler and the browser agree. `resetClock` puts the real
 * time back on the server (the browser's fake clock ends with its page).
 *
 * The server's override is shared by every test running against the server:
 * a spec that moves it should keep to one worker's project at a time and
 * reset it when done.
 */

function isPage(target: Page | APIRequestContext): target is Page {
  return typeof (target as Page).goto === "function";
}

function requestOf(target: Page | APIRequestContext): APIRequestContext {
  return isPage(target) ? target.request : target;
}

export async function setClock(target: Page | APIRequestContext, iso: string): Promise<void> {
  const response = await requestOf(target).post("/api/test/clock", { data: { now: iso } });
  expect(response.ok(), await response.text()).toBe(true);
  expect(await response.json()).toMatchObject({ now: new Date(iso).toISOString(), fixed: true });
  if (isPage(target)) await target.clock.setFixedTime(new Date(iso));
}

export async function resetClock(target: Page | APIRequestContext): Promise<void> {
  const response = await requestOf(target).post("/api/test/clock", { data: { now: null } });
  expect(response.ok(), await response.text()).toBe(true);
}
