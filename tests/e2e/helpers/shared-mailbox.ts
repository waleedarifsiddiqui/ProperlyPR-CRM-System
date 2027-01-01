import { devices, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * Unit 2.15 (docs/done/shared-sender.md): every email from the CRM goes out
 * from one shared mailbox. The same values as src/lib/shared-sender.ts,
 * written out here so a change there has to be made on purpose here too.
 */
export const SHARED_EMAIL = "hunza.k@properlypr.com";
// Unit 3.23 (sender-identity.md 1): the shared sender's display name is Hunza Khan.
export const SHARED_FROM = "Hunza Khan <hunza.k@properlypr.com>";
export const NOT_CONNECTED = "hunza.k@properlypr.com is not connected";
export const ONLY_HUNZA = "Only hunza.k@properlypr.com can connect it";

export type FakeSent = { account: string; to: string; from: string; subject: string; body: string; headers: Record<string, string> };
export type FakeGoogleState = {
  sent: FakeSent[];
  grants: { email: string; scopes: string[]; revoked: boolean }[];
  requests: { method: string; path: string; params: Record<string, string> }[];
};

export async function fakeGoogleState(request: APIRequestContext): Promise<FakeGoogleState> {
  const response = await request.get("/api/test/google/test/state");
  expect(response.ok()).toBe(true);
  return (await response.json()) as FakeGoogleState;
}

/** hunza.k@properlypr.com as an approved admin, as in production (the e2e database starts without it). */
export async function ensureSharedSenderUser(request: APIRequestContext) {
  const response = await request.post("/api/test/users", { data: { email: SHARED_EMAIL, role: "admin", status: "approved" } });
  expect(response.ok()).toBe(true);
}

export type DeviceKind = "phone" | "desktop";

/** The same two viewports as the phone and desktop projects (playwright.config.ts). */
export async function deviceContext(browser: Browser, kind: DeviceKind): Promise<BrowserContext> {
  const device = devices[kind === "phone" ? "Pixel 7" : "Desktop Chrome"];
  return browser.newContext({
    userAgent: device.userAgent,
    viewport: kind === "phone" ? device.viewport : { width: 1366, height: 900 },
    deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile,
    hasTouch: device.hasTouch,
  });
}

/** A page in a new context of that kind; the context is closed by the caller. */
export async function devicePage(browser: Browser, kind: DeviceKind): Promise<{ context: BrowserContext; page: Page }> {
  const context = await deviceContext(browser, kind);
  return { context, page: await context.newPage() };
}
