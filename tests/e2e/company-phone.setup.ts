import { expect, test as setup, type Locator, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { COMPANY_PHONE } from "./helpers/company-phone";
import { devicePage } from "./helpers/shared-mailbox";

/**
 * Unit 5.2, the company phone, as unit 3.23 changed it (done rule
 * docs/done/sender-identity.md 2: every email ends with Hunza Khan's
 * signature, whose phone is the company phone, never the rep's name or
 * phone), on a phone and on a desktop, nothing scrolling sideways.
 *
 * The company phone is one setting for the whole server, so it is set here,
 * once, before any phone or desktop test runs (those projects depend on this
 * one, playwright.config.ts), and no other test changes it:
 *
 * - an admin's Settings has a "Company phone" card: none set yet, so the
 *   signature leaves the phone line out; a number that isn't a US number is
 *   refused, and named; (609) 555-0142 is saved and the card shows it is in
 *   the signature now;
 * - another device shows it saved, with who changed it;
 * - a rep has no Company phone card, and Your details says the rep's own
 *   phone isn't used to sign emails.
 */

setup.describe.configure({ mode: "serial" });

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

function card(page: Page): Locator {
  return page.locator("section[data-company-phone]");
}

async function openSettings(page: Page) {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

setup("an admin sets the company phone on Settings; Hunza Khan's signature carries it; a rep has no such card", async ({ browser }) => {
  setup.setTimeout(150_000);

  // On a phone: nothing set, a bad number refused, then saved.
  const phone = await devicePage(browser, "phone");
  try {
    const p = phone.page;
    await signInAs(p, E2E_ADMIN_EMAIL);
    await expect(p).toHaveURL(/\/today$/);
    await openSettings(p);
    await expect(card(p).getByRole("heading", { name: "Company phone" })).toBeVisible();
    const preview = card(p).locator("[data-company-phone-preview]");
    // Unit 3.23 (sender-identity.md 2): the phone is a line of Hunza Khan's signature; none set, the line is left out.
    await expect(preview).toContainText("In the signature");
    await expect(preview).toContainText("no phone (the line is left out)");
    await expect(preview).not.toContainText(/\d{3}-\d{4}/);
    const input = card(p).getByLabel("Phone number");
    await expect(input).toHaveValue("");
    await expectNoHorizontalOverflow(p);

    const save = card(p).getByRole("button", { name: "Save company phone" });
    await expect(card(p).locator("fieldset")).toBeEnabled();
    await input.fill("555 01");
    await save.click();
    await expect(card(p).getByRole("alert")).toHaveText("Enter a US phone number with its area code, like (415) 555-0100.");
    await expect(preview).not.toContainText(/\d{3}-\d{4}/);

    await input.fill("609 555 0142");
    await save.click();
    await expect(toasts(p)).toContainText(`Company phone saved: ${COMPANY_PHONE}. The email signature shows it from now on.`);
    await expect(card(p).getByRole("alert")).toHaveCount(0);
    await expect(input).toHaveValue(COMPANY_PHONE);
    await expect(preview).toContainText(COMPANY_PHONE);
    await expect(save).toBeDisabled();
    await expectNoHorizontalOverflow(p);
  } finally {
    await phone.context.close();
  }

  // On a desktop: saved, and who changed it.
  const desktop = await devicePage(browser, "desktop");
  try {
    const p = desktop.page;
    await signInAs(p, E2E_ADMIN_EMAIL);
    await expect(p).toHaveURL(/\/today$/);
    await openSettings(p);
    await expect(card(p).getByLabel("Phone number")).toHaveValue(COMPANY_PHONE);
    await expect(card(p).locator("[data-company-phone-preview]")).toContainText(COMPANY_PHONE);
    await expect(card(p)).toContainText("Last changed by");
    await expectNoHorizontalOverflow(p);
  } finally {
    await desktop.context.close();
  }

  // A rep, on a phone: no Company phone card; Your details says the rep's phone doesn't sign emails.
  const rep = `company.phone.${letters(6)}@properlypr.com`;
  const page = await devicePage(browser, "phone");
  try {
    const p = page.page;
    expect((await p.request.post("/api/test/users", { data: { email: rep, role: "rep", status: "approved" } })).ok()).toBe(true);
    await signInAs(p, rep);
    await expect(p).toHaveURL(/\/today$/);
    await openSettings(p);
    await expect(p.locator("[data-company-phone]")).toHaveCount(0);
    await expect(p.locator("[data-your-details]")).toContainText("every email from the CRM ends with Hunza Khan's signature and the company phone an admin sets");
    await expectNoHorizontalOverflow(p);
  } finally {
    await page.context.close();
  }
});
