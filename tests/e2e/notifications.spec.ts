import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { KARACHI } from "../../src/lib/time";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Notifications, part 1 (unit 3.2a, done rules docs/done/notifications.md
 * 1(a), 1(b), 2, 3 and 5), on a phone and on a desktop, with the browser in
 * Karachi where the reps are:
 *
 * - 1(a) + 2: an admin gives a rep a lead; the rep's bell counts it at once,
 *   without a reload; the row says what happened, who did it and when (PKT),
 *   stands out while unread, and opens the lead, which marks it read;
 * - 1(b): a JustCall "Wrong / Bad Number" on the rep's lead (a Review item)
 *   notifies the rep, from JustCall;
 * - 2: once the lead is another rep's, the row stays but says why it can't
 *   be opened;
 * - 3: "Mark all read" on one screen clears the other screen's bell live;
 * - all-features rule 3: no sideways scrolling, readable at 320 px; no
 *   hydration warnings.
 */

test.use({ timezoneId: KARACHI });

const PHONE = { width: 412, height: 839 };
const DESKTOP = { width: 1366, height: 900 };
const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A ten-digit number no seeded or other test's lead has. */
function uniquePhone(): string {
  return `41366${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<{ email: string; name: string }> {
  // The test sign-in names people after their address, so the name is the address's first part.
  const name = `notif${label}${testInfo.project.name}${letters(6)}`;
  const email = `${name}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, name, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return { email, name };
}

async function createLead(page: Page, body: { name: string; repEmail?: string; phone?: string }) {
  const response = await page.request.post("/api/test/fixtures", { data: { ...body, status: "new" } });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as { leadId: string; organizationId: string; name: string };
}

async function signedInPage(browser: Browser, email: string, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ timezoneId: KARACHI, viewport, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 });
  const page = await context.newPage();
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);
  return { context, page };
}

async function adminDesktop(browser: Browser) {
  const context = await browser.newContext({ timezoneId: KARACHI, viewport: DESKTOP });
  const page = await context.newPage();
  await signInAsAdmin(page);
  return { context, page };
}

/** The admin gives the lead to a rep from the table's bulk bar. */
async function assignFromTable(page: Page, lead: { name: string }, repName: string) {
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("checkbox", { name: `Select ${lead.name}` }).check();
  await page.locator("#bulk-rep").selectOption({ label: repName });
  await page.getByRole("button", { name: "Assign rep" }).click();
  await expect(page.getByRole("region", { name: "Notifications" })).toContainText(`Assigned 1 lead to ${repName}.`);
}

function bell(page: Page): Locator {
  return page.locator("[data-bell]:visible");
}

function bellCount(page: Page): Locator {
  return bell(page).locator("[data-bell-count]");
}

function panel(page: Page): Locator {
  return page.locator("dialog[data-bell-panel][open]");
}

function notificationsSection(page: Page): Locator {
  return panel(page).locator('[data-bell-section="notifications"]');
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

function hydrationMessages(page: Page): string[] {
  const messages: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return;
    if (/hydrat|didn't match|did not match/i.test(message.text())) messages.push(message.text());
  });
  page.on("pageerror", (error) => {
    if (/hydrat|didn't match|did not match/i.test(error.message)) messages.push(error.message);
  });
  return messages;
}

const PKT_BYLINE = /^By .+ · [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} (AM|PM) PKT$/;

test("an admin gives a rep a lead: the rep's bell counts it live, says who and when, and the row opens the lead", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const admin = await adminDesktop(browser);
  try {
    const repUser = await createRep(admin.page, testInfo, "assign");
    const lead = await createLead(admin.page, { name: `Notify assign ${testInfo.project.name} ${letters()}` });

    const rep = await signedInPage(browser, repUser.email, testInfo.project.name === "phone" ? PHONE : DESKTOP);
    const hydration = hydrationMessages(rep.page);
    try {
      await rep.page.reload();
      await waitForLive(rep.page);
      await expect(bellCount(rep.page)).toHaveCount(0);
      await markNoReload(rep.page);

      // Rule 1(a): assigned by someone else; the bell counts it without a reload.
      await assignFromTable(admin.page, lead, repUser.name);
      await expect(bellCount(rep.page)).toHaveText("1");
      expect(await wasNotReloaded(rep.page), "the rep's page was reloaded").toBe(true);

      // Rule 2: what happened, which lead, who and when (PKT), unread and marked so.
      await bell(rep.page).click();
      const section = notificationsSection(rep.page);
      await expect(section.getByRole("heading", { name: "Notifications (1 unread)" })).toBeVisible();
      const row = section.locator('li[data-notification-kind="lead_assigned"]');
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute("data-read", "false");
      await expect(row.locator("[data-notification-unread]")).toHaveText("New");
      await expect(row).toContainText("Lead assigned to you");
      await expect(row).toContainText(lead.name);
      await expect(row.locator("[data-notification-byline]")).toHaveText(PKT_BYLINE);
      await expectNoHorizontalOverflow(rep.page);

      // The row opens the lead, and is read from then on.
      const opener = row.getByRole("button", { name: /Open the lead\.$/ });
      await expect(opener).toHaveAccessibleName(new RegExp(`^Unread: Lead assigned to you, ${lead.name}\\. By .+ PKT\\. Open the lead\\.$`));
      await opener.click();
      await expect(panel(rep.page)).toHaveCount(0);
      await expect(rep.page.getByRole("dialog", { name: lead.name })).toBeVisible();
      await expect(bellCount(rep.page)).toHaveCount(0);
      await rep.page.keyboard.press("Escape");
      await expect(rep.page.getByRole("dialog", { name: lead.name })).toHaveCount(0);
      await bell(rep.page).click();
      await expect(notificationsSection(rep.page).getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();
      await expect(notificationsSection(rep.page).locator("li[data-notification]")).toHaveAttribute("data-read", "true");
      await expect(notificationsSection(rep.page).locator("[data-notification-unread]")).toHaveCount(0);
      await expect(notificationsSection(rep.page).locator("[data-bell-mark-all-read]")).toHaveCount(0);

      if (testInfo.project.name === "phone") {
        await rep.page.setViewportSize({ width: 320, height: 640 });
        await expectNoHorizontalOverflow(rep.page);
      }
      // A rep taking a lead themselves is their own doing: covered by the unit tests (no notification).
      expect(hydration).toEqual([]);
    } finally {
      await rep.context.close();
    }
  } finally {
    await admin.context.close();
  }
});

test("a Review item on a rep's lead notifies them; once the lead is another rep's the row says so; Mark all read clears both screens", async ({
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const admin = await adminDesktop(browser);
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const repUser = await createRep(admin.page, testInfo, "review");
    const otherRep = await createRep(admin.page, testInfo, "other");
    const phone = uniquePhone();
    // Created already the rep's (a fixture, not an assignment): nothing to notify yet.
    const lead = await createLead(admin.page, { name: `Notify review ${testInfo.project.name} ${letters()}`, repEmail: repUser.email, phone });

    const mine = testInfo.project.name === "phone" ? PHONE : DESKTOP;
    const first = await signedInPage(browser, repUser.email, mine);
    const second = await signedInPage(browser, repUser.email, mine === PHONE ? DESKTOP : PHONE);
    try {
      await waitForLive(first.page);
      await waitForLive(second.page);
      await expect(bellCount(first.page)).toHaveCount(0);
      await expect(bellCount(second.page)).toHaveCount(0);

      // Rule 1(b): JustCall reports a wrong number on the rep's lead, which puts it on Review.
      const id = Math.floor(Math.random() * 1e9);
      for (const body of [
        callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, contactNumber: `1${phone}`, agentEmail: repUser.email }),
        callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, disposition: "ProperlyPR Sales: Wrong / Bad Number" }),
      ]) {
        const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
        expect(response.status()).toBe(200);
      }
      await expect(bellCount(first.page)).toHaveText("1");
      await expect(bellCount(second.page)).toHaveText("1");

      await bell(first.page).click();
      const row = notificationsSection(first.page).locator('li[data-notification-kind="review_item"]');
      await expect(row).toHaveCount(1);
      await expect(row).toContainText("Review item: Wrong number reported from a call");
      await expect(row).toContainText(lead.name);
      await expect(row.locator("[data-notification-byline]")).toHaveText(/^By JustCall · .+ PKT$/);
      await expect(row.getByRole("button", { name: /Open the lead\.$/ })).toBeVisible();

      // Rule 2: the admin gives the lead to another rep; the row stays, says why, and doesn't open.
      await assignFromTable(admin.page, lead, otherRep.name);
      await expect(row.locator("[data-notification-blocked]")).toHaveText("This lead is now another rep's, so it can't be opened.");
      await expect(row.getByRole("button", { name: /Open the lead\.$/ })).toHaveCount(0);
      await expect(row).toHaveAttribute("data-read", "false");
      await expectNoHorizontalOverflow(first.page);

      // Rule 3: Mark all read here; the other screen's bell clears too, without a reload.
      await markNoReload(second.page);
      await notificationsSection(first.page).getByRole("button", { name: "Mark all read" }).click();
      await expect(row).toHaveAttribute("data-read", "true");
      await expect(bellCount(first.page)).toHaveCount(0);
      await expect(bellCount(second.page)).toHaveCount(0);
      expect(await wasNotReloaded(second.page), "the second screen was reloaded").toBe(true);
      await bell(second.page).click();
      await expect(notificationsSection(second.page).locator("li[data-notification]")).toHaveAttribute("data-read", "true");
    } finally {
      await first.context.close();
      await second.context.close();
    }
  } finally {
    await justcall.dispose();
    await admin.context.close();
  }
});

test("a call the rep made that matched no lead notifies them live and opens the call on Review", async ({ browser, playwright, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const admin = await adminDesktop(browser);
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const repUser = await createRep(admin.page, testInfo, "stray");
    const rep = await signedInPage(browser, repUser.email, testInfo.project.name === "phone" ? PHONE : DESKTOP);
    const hydration = hydrationMessages(rep.page);
    try {
      await waitForLive(rep.page);
      await expect(bellCount(rep.page)).toHaveCount(0);
      await markNoReload(rep.page);

      // Rule 1(b) as rewritten (rule 8): the rep's call to a number no lead has.
      const phone = uniquePhone();
      const body = callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, {
        id: Math.floor(Math.random() * 1e9),
        contactNumber: `1${phone}`,
        agentEmail: repUser.email,
        direction: "Outgoing",
      });
      const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
      expect(response.status()).toBe(200);
      await expect(bellCount(rep.page)).toHaveText("1");
      expect(await wasNotReloaded(rep.page), "the rep's page was reloaded").toBe(true);

      await bell(rep.page).click();
      const row = notificationsSection(rep.page).locator('li[data-notification-call="true"]');
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute("data-read", "false");
      await expect(row).toContainText("Review item: Call that matched no lead");
      const formatted = `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
      await expect(row).toContainText(`Your call to ${formatted}`);
      await expect(row.locator("[data-notification-byline]")).toHaveText(/^By JustCall · .+ PKT$/);
      await expectNoHorizontalOverflow(rep.page);

      // Rule 8: it opens the Review page for the call (no lead to open), and is read from then on.
      await row.getByRole("link", { name: /Open it on Review\.$/ }).click();
      await expect(rep.page).toHaveURL(/\/review\?reason=unmatched_call#review-item-[0-9a-f-]{36}$/);
      const itemId = new URL(rep.page.url()).hash.replace("#review-item-", "");
      const item = rep.page.locator(`li[data-review-item="${itemId}"]`);
      await expect(item).toBeVisible();
      await expect(item).toContainText(formatted);
      await expect(bellCount(rep.page)).toHaveCount(0);
      await expectNoHorizontalOverflow(rep.page);
      expect(hydration).toEqual([]);
    } finally {
      await rep.context.close();
    }
  } finally {
    await justcall.dispose();
    await admin.context.close();
  }
});
