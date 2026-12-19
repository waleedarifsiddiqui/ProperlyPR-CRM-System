import { expect, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL } from "./accounts";

export { E2E_ADMIN_EMAIL, pendingEmail } from "./accounts";

/**
 * Signs in through the test-only stub on /sign-in (E2E_AUTH_STUB=1). The
 * address goes through the same properlypr.com Workspace check as Google.
 * Waits until the browser has left /sign-in, or shows the refusal.
 */
export async function signInAs(page: Page, email: string) {
  await page.goto("/sign-in");
  const form = page.getByRole("form", { name: "Test sign-in" });
  await form.getByLabel("Email").fill(email);
  await form.getByRole("button", { name: "Sign in as this address" }).click();
}

/** Signs in as the e2e admin and waits for Today. */
export async function signInAsAdmin(page: Page) {
  await signInAs(page, E2E_ADMIN_EMAIL);
  await expect(page).toHaveURL(/\/today$/);
}

/** Fails if the page is wider than the viewport, i.e. needs sideways scrolling. */
export async function expectNoHorizontalOverflow(page: Page) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth, `page is ${scrollWidth}px wide in a ${innerWidth}px viewport`).toBeLessThanOrEqual(
    innerWidth,
  );
}
