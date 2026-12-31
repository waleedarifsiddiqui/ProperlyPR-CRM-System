import { expect, test, type Page } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAsAdmin } from "./helpers/auth";

// Every section is behind sign-in; these tests run as an approved admin.
test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

/**
 * Opens the section navigation for the current viewport: on a phone the
 * "Menu" button opens a drawer; on desktop the sidebar is always visible.
 * Returns the navigation landmark.
 */
async function openNavigation(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole("button", { name: "Menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    return drawer.getByRole("navigation", { name: "Sections" });
  }
  await expect(page.getByRole("button", { name: "Menu" })).toBeHidden();
  return page.getByRole("navigation", { name: "Sections" });
}

test("/ lands on Today and the navigation reaches Organizations without sideways scrolling", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  const nav = await openNavigation(page, isMobile);
  await expect(nav.getByRole("link", { name: "Today" })).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "Organizations" }).click();

  await expect(page).toHaveURL(/\/organizations$/);
  await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();
  if (isMobile) {
    // The drawer closes after choosing a section.
    await expect(page.getByRole("dialog", { name: "Navigation" })).toBeHidden();
  }
  await expectNoHorizontalOverflow(page);

  const navAgain = await openNavigation(page, isMobile);
  await expect(navAgain.getByRole("link", { name: "Organizations" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("the navigation lists every section in order", async ({ page, isMobile }) => {
  await page.goto("/today");
  const nav = await openNavigation(page, isMobile);
  await expect(nav.getByRole("link")).toHaveText([
    "Today",
    "Overview",
    "Organizations",
    "Interested leads",
    "Calls",
    "Sales Analytics",
    "Sales Dialer",
    "Sales inbox",
    "Meetings",
    "Nurture",
    "Review",
    "Do Not Call",
    "Trash",
    "Forecast",
    "Settings",
  ].map((label) => new RegExp(`${label}$`)));
});

// docs/done/emails-due-sidebar.md 1 (unit 5.1b): no Emails due in the
// navigation; its tab on the Sales inbox page is the way in, and /emails-due
// still goes there for saved links.
test("Emails due is not in the navigation; /emails-due opens the Sales inbox's Emails due tab with Sales inbox marked", async ({
  page,
  isMobile,
}) => {
  await page.goto("/emails-due");
  await expect(page).toHaveURL(/\/sales-inbox\?tab=due$/);
  await expect(page.getByRole("navigation", { name: "Sales inbox" }).getByRole("link", { name: /Emails due/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const nav = await openNavigation(page, isMobile);
  await expect(nav.getByRole("link", { name: /Emails due/ })).toHaveCount(0);
  await expect(nav.locator('a[href="/emails-due"]')).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Sales inbox" })).toHaveAttribute("aria-current", "page");
  await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);
  await expectNoHorizontalOverflow(page);
});

test("every section page fits the screen without sideways scrolling", async ({ page }) => {
  const slugs = [
    "today",
    "overview",
    "organizations",
    "interested",
    "calls",
    "sales-analytics",
    "sales-dialer",
    "sales-inbox",
    "meetings",
    "nurture",
    "review",
    "do-not-call",
    "trash",
    "forecast",
    "settings",
  ];
  test.setTimeout(180_000);
  for (const slug of slugs) {
    const response = await page.goto(`/${slug}`);
    expect(response?.status(), `/${slug} status`).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  }
});

test("the phone drawer closes with Escape", async ({ page, isMobile }) => {
  test.skip(!isMobile, "The drawer exists only on small screens.");
  await page.goto("/today");
  await page.getByRole("button", { name: "Menu" }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
});
