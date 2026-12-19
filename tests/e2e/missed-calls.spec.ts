import { expect, test, type APIRequestContext, type Browser, type Page, type TestInfo } from "@playwright/test";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.3b, on a phone and on a desktop (the main `page` of each test uses
 * the project's device; done rule 3).
 *
 * - A missed incoming call from a number no lead has is listed on Calls under
 *   the "Missed" filter with why ("After hours"), with no Review link, and is
 *   not on Review. One from a lead's number goes on that lead's timeline
 *   ("Missed call from …") on an open record, without a reload.
 * - "ProperlyPR Sales: Wrong / Bad Number" moves the lead to Not connected on
 *   an open table without a reload (justcall-sync rule 1) and puts a "Wrong
 *   number reported by JustCall for …" item on Review for the lead's rep, who
 *   marks it resolved.
 *
 * Calls arrive as JustCall sends them: signed deliveries from a client with
 * no session (tests/helpers/justcall.ts).
 */

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };
const AFTER_HOURS = "Call arrived after your working hours";

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A ten-digit number no seeded or other test's lead has. */
function uniquePhone(): string {
  return `41377${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<{ email: string; name: string }> {
  const name = `missed.${label}.${testInfo.project.name}.${letters(8)}`;
  const email = `${name}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return { email, name };
}

async function createLead(page: Page, body: { name: string; repEmail?: string; phone: string }) {
  const response = await page.request.post("/api/test/fixtures", { data: { ...body, status: "new" } });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as { leadId: string; organizationId: string; name: string };
}

async function adminContext(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signInAsAdmin(page);
  return { page, close: () => context.close() };
}

async function post(justcall: APIRequestContext, body: { type: string }) {
  const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
  expect(response.status()).toBe(200);
  return (await response.json()) as { detail?: string };
}

/** A missed Main Line call, shaped like the real staging deliveries. */
function missedIncoming(phone: string, agentEmail: string) {
  return callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, {
    id: Math.floor(Math.random() * 1e9),
    contactNumber: `1${phone}`,
    agentEmail,
    direction: "Incoming",
    time: "19:58:07",
    duration: 0,
    recording: "",
    callType: "missed",
    missedReason: AFTER_HOURS,
  });
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

async function markNoReload(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
}

async function wasNotReloaded(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true);
}

test("missed incoming calls: listed on Calls under Missed (not on Review); on a lead's timeline when the number is a lead's", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const rep = await createRep(page, testInfo, "rep");
  const leadPhone = uniquePhone();
  const strangerPhone = uniquePhone();
  const lead = await createLead(page, { name: `Missed ${testInfo.project.name} ${letters()}`, repEmail: rep.email, phone: leadPhone });

  const justcall = await playwright.request.newContext({ baseURL });
  const admin = await adminContext(browser);
  try {
    // An admin has the lead's record open in another browser.
    await admin.page.goto(`/organizations/${lead.organizationId}`);
    await expect(admin.page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await waitForLive(admin.page);
    await markNoReload(admin.page);

    const unknown = await post(justcall, missedIncoming(strangerPhone, rep.email));
    expect(unknown.detail).toMatch(/missed incoming call matched no lead; no review item/);
    await post(justcall, missedIncoming(leadPhone, rep.email));

    // The open record shows the missed call on the timeline by itself.
    const timeline = admin.page.getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(`Missed call from ${formatted(leadPhone)}, Dec 19, 2026, 2:58 PM ET (After hours: ${AFTER_HOURS}).`);
    expect(await wasNotReloaded(admin.page), "the record was reloaded").toBe(true);

    // The rep whose line it was, on this project's device: Calls, Missed filter.
    await signInAs(page, rep.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/calls?q=${strangerPhone}`);
    await expect(page.getByRole("heading", { level: 1, name: "Calls" })).toBeVisible();
    const missedFilter = page.getByRole("button", { name: "Missed", exact: true });
    await expect(missedFilter).toHaveAttribute("aria-pressed", "false");
    await missedFilter.click();
    await expect(page).toHaveURL(/missed=1/);
    await expect(missedFilter).toHaveAttribute("aria-pressed", "true");
    const row = page.locator("[data-call-row]");
    await expect(row).toHaveCount(1);
    const organization = row.locator('[data-cell="organization"]');
    await expect(organization.locator("[data-call-missed]")).toHaveText("Missed · After hours");
    await expect(organization).toContainText("No organization");
    // No Review item, so no Review chip or link.
    await expect(organization.locator('a[href^="/review"]')).toHaveCount(0);
    await expect(organization.locator("[data-call-status]")).toHaveCount(0);
    await expect(row.locator('[data-cell="call"]')).toContainText(formatted(strangerPhone));
    await expectNoHorizontalOverflow(page);

    // The lead's missed call is under Missed too, with its organization.
    await page.goto(`/calls?missed=1&q=${leadPhone}`);
    await expect(page.locator("[data-call-row]")).toHaveCount(1);
    await expect(page.locator("[data-call-row]").getByRole("link", { name: lead.name })).toBeVisible();
    await expect(page.locator("[data-call-row] [data-call-missed]")).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // Neither call is on Review.
    for (const reviewer of [page, admin.page]) {
      await reviewer.goto("/review");
      await expect(reviewer.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
      await expect(reviewer.getByText(formatted(strangerPhone))).toHaveCount(0);
      await expect(reviewer.getByText(formatted(leadPhone))).toHaveCount(0);
    }
  } finally {
    await justcall.dispose();
    await admin.close();
  }
});

test("\"Wrong / Bad Number\" moves the lead to Not connected live and puts the number on Review for the rep to resolve", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const rep = await createRep(page, testInfo, "wrong");
  const phone = uniquePhone();
  const lead = await createLead(page, { name: `Wrongnum ${testInfo.project.name} ${letters()}`, repEmail: rep.email, phone });

  const justcall = await playwright.request.newContext({ baseURL });
  const admin = await adminContext(browser);
  try {
    // The admin's open table (justcall-sync rule 1: no manual refresh).
    await admin.page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    const status = admin.page.locator(`[data-lead-row="${lead.leadId}"]`).locator('[data-cell="status"]');
    await expect(status).toHaveText("New");
    await waitForLive(admin.page);
    await markNoReload(admin.page);

    const id = Math.floor(Math.random() * 1e9);
    await post(justcall, callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, contactNumber: `1${phone}`, agentEmail: rep.email }));
    await post(justcall, callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, disposition: "ProperlyPR Sales: Wrong / Bad Number" }));
    await expect(status).toHaveText("Not connected");
    expect(await wasNotReloaded(admin.page), "the table was reloaded").toBe(true);
    // The same update again adds nothing.
    await post(justcall, callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, disposition: "ProperlyPR Sales: Wrong / Bad Number" }));

    // The lead's rep, on this project's device.
    await signInAs(page, rep.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto("/review?reason=wrong_number");
    const title = `Wrong number reported by JustCall for ${formatted(phone)}`;
    const item = page.locator("[data-review-item]").filter({ hasText: title });
    await expect(item).toHaveCount(1);
    await expect(item.getByRole("button", { name: lead.name })).toBeVisible();
    await expect(item).toContainText("Fix or remove the phone on the organization's record, then mark this resolved.");
    await expectNoHorizontalOverflow(page);

    await item.getByRole("button", { name: `Mark resolved: ${title}` }).click();
    await expect(item).toHaveCount(0);
    await page.reload();
    await expect(page.locator("[data-review-item]").filter({ hasText: title })).toHaveCount(0);
  } finally {
    await justcall.dispose();
    await admin.close();
  }
});
