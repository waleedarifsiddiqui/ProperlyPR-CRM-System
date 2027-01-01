import { expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL } from "../helpers/accounts";
import { signInAs } from "../helpers/auth";
import { setClock } from "../helpers/clock";

/**
 * Phase 8 rep-workflow fixtures: fictional people and organizations on the
 * isolated test server (playwright.config.ts, E2E_REP_WORKFLOW=1). Each test
 * file makes its own people (a suffix keeps them apart) and its own leads.
 */

export const ET = "America/New_York";
export const KARACHI = "Asia/Karachi";

export interface Person {
  id: string;
  email: string;
  name: string;
}

/** Makes (or resets) an approved person with tours off, optionally with a daily call goal. */
export async function person(
  request: APIRequestContext,
  email: string,
  name: string,
  role: "rep" | "admin" = "rep",
  extra: { callsPerDayGoal?: number } = {},
): Promise<Person> {
  const response = await request.post("/api/test/users", { data: { email, name, role, toursEnabled: false, ...extra } });
  expect(response.ok(), `made ${email}`).toBe(true);
  const body = (await response.json()) as { id: string };
  return { id: body.id, email, name };
}

/** The e2e admin (an initial admin on the test server), tours off. */
export async function admin(request: APIRequestContext): Promise<Person> {
  return person(request, E2E_ADMIN_EMAIL, "Avery Admin", "admin");
}

export interface Fixture {
  leadId: string;
  organizationId: string;
  name: string;
  taskIds: string[];
  stepTaskId: string | null;
}

/** POST /api/test/fixtures (see src/app/api/test/fixtures/route.ts for the body). */
export async function fixture(request: APIRequestContext, body: Record<string, unknown>): Promise<Fixture> {
  const response = await request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `made ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A new browser context (its own session) at the test clock, signed in as `email`, on Today. */
export async function sessionFor(
  browser: Browser,
  email: string,
  { at, timezoneId = ET, path = "/today" }: { at: string; timezoneId?: string; path?: string },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ timezoneId, viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  await setClock(page, at);
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today/);
  if (path !== "/today") await page.goto(path);
  return { context, page };
}
