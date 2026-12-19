import { expect, test, type Page } from "@playwright/test";
import {
  E2E_ADMIN_EMAIL,
  expectNoHorizontalOverflow,
  pendingEmail,
  signInAs,
  signInAsAdmin,
} from "./helpers/auth";

const REFUSED = "Only properlypr.com Google Workspace accounts can sign in.";

/** The account area: the sidebar on desktop, inside the Menu drawer on a phone. */
async function openAccountArea(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole("button", { name: "Menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    return drawer.getByRole("region", { name: "Account" });
  }
  return page.getByRole("region", { name: "Account" });
}

test.describe("signed out", () => {
  test("/today sends a visitor to /sign-in, which fits the screen", async ({ page }) => {
    await page.goto("/today");
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "Today" })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });

  test("/ and other sections also send a visitor to /sign-in", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/sign-in$/);
    await page.goto("/settings");
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test("/pending without a session sends a visitor to /sign-in", async ({ page }) => {
    await page.goto("/pending");
    await expect(page).toHaveURL(/\/sign-in$/);
  });
});

test.describe("done rule 1: only properlypr.com Workspace accounts", () => {
  test("a gmail.com account is refused at sign-in with a clear message", async ({ page }) => {
    await signInAs(page, "someone@gmail.com");
    await expect(page).toHaveURL(/\/sign-in\?error=domain$/);
    await expect(page.getByRole("main").getByRole("alert")).toHaveText(REFUSED);
    await expectNoHorizontalOverflow(page);

    // Still signed out: the app is out of reach.
    await page.goto("/today");
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test("a look-alike domain is refused", async ({ page }) => {
    await signInAs(page, "someone@properlypr.com.evil.com");
    await expect(page).toHaveURL(/\/sign-in\?error=domain$/);
    await expect(page.getByRole("main").getByRole("alert")).toHaveText(REFUSED);
  });
});

test.describe("pending approval", () => {
  test("a new properlypr.com user waits on /pending and cannot reach the app", async ({
    page,
  }, testInfo) => {
    const email = pendingEmail(testInfo.project.name);
    await signInAs(page, email);

    await expect(page).toHaveURL(/\/pending$/);
    await expect(page.getByRole("heading", { level: 1, name: "Waiting for approval" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Signed in as" })).toContainText(email);
    await expectNoHorizontalOverflow(page);

    for (const path of ["/today", "/organizations", "/settings"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/pending$/);
      await expect(page.getByRole("heading", { level: 1, name: "Waiting for approval" })).toBeVisible();
    }

    // "Check again" doesn't get them in either until an admin approves them.
    await page.getByRole("link", { name: "Check again" }).click();
    await expect(page).toHaveURL(/\/pending$/);

    // Signing in again doesn't skip the queue.
    await page.goto("/sign-in");
    await expect(page).toHaveURL(/\/pending$/);

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await page.goto("/pending");
    await expect(page).toHaveURL(/\/sign-in$/);
  });
});

test.describe("initial admin", () => {
  test("lands on Today with the admin shown in the account area, and can sign out", async ({
    page,
    isMobile,
  }) => {
    await signInAsAdmin(page);
    await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const account = await openAccountArea(page, isMobile);
    await expect(account).toContainText(E2E_ADMIN_EMAIL);
    await expect(account).toContainText("Admin");
    await expectNoHorizontalOverflow(page);

    // Signed in, /sign-in goes straight back to the app.
    await page.goto("/sign-in");
    await expect(page).toHaveURL(/\/today$/);

    // Sign out from a freshly loaded page.
    await page.goto("/today");
    const accountAgain = await openAccountArea(page, isMobile);
    await accountAgain.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();

    await page.goto("/today");
    await expect(page).toHaveURL(/\/sign-in$/);
  });
});
