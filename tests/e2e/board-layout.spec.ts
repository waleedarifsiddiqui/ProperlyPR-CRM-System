import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * The pipeline board's layout (unit 1.2c, docs/done/board-layout.md):
 *
 *   1. no sideways scroll on a computer: pinned columns share the width, each
 *      at least 160 px; narrower than that the window gets the phone's list
 *   2. pinned columns and the Parked rail, Do not call off the board
 *   3. a parked status opens beside the rail and collapses again
 *   4. dragging onto a rail row moves the lead without opening it; Move to
 *      still works for every status
 *   5. Columns: per-person pins, kept across a fresh sign-in, Reset to default
 *   6. counts follow the search
 *   7. the phone's board is unchanged
 *   8. moves show live on another open board
 *
 * The desktop project's window is 1366 px: too narrow for the seven default
 * pins with the 15rem sidebar (they need a 1528 px board, a 1816 px window),
 * so tests that need the columns widen the window to 1920 px.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function uniqueName(testInfo: TestInfo, label: string): string {
  const suffix = Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `E2E ${label} ${testInfo.project.name} ${suffix}`;
}

function uniqueEmail(testInfo: TestInfo, label: string): string {
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  return `e2e.${label}.${testInfo.project.name}.${suffix}@properlypr.com`;
}

async function createLead(page: Page, body: { name: string; status?: string }): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** An approved person of our own, so changing their pins can't touch another test's board. */
async function createPerson(page: Page, email: string) {
  const response = await page.request.post("/api/test/users", { data: { email, name: "Pia Pins", role: "admin" } });
  expect(response.ok(), `user ${email}`).toBe(true);
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

const board = (q = "") => `/organizations?view=board${q ? `&q=${encodeURIComponent(q)}` : ""}`;
const column = (page: Page, status: string) => page.locator(`section[data-column="${status}"]`);
const railRow = (page: Page, status: string) => page.locator(`[data-rail-status="${status}"]`);

/** The visible columns' widths: every one at least 160 px (rule 1). */
async function expectColumnsAtLeast160(page: Page, expected: number) {
  const widths = await page.locator("section[data-column]").evaluateAll((sections) =>
    sections.filter((s) => getComputedStyle(s).display !== "none").map((s) => s.getBoundingClientRect().width),
  );
  expect(widths).toHaveLength(expected);
  for (const width of widths) expect(width).toBeGreaterThanOrEqual(160);
}

const DEFAULT_PINNED = ["new", "no_answer", "voicemail", "callback_requested", "email_requested", "interested", "meeting_booked"];
const DEFAULT_PARKED = ["not_connected", "requested_more_info", "missed_meeting", "nurture", "closed_for_now", "not_interested"];

test.describe("on a computer", () => {
  test.skip(({ isMobile }) => isMobile, "Computer layout; the phone has its own test below.");

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1000 });
  });

  test("seven pinned columns and the Parked rail fit the window with no sideways scroll; Do not call isn't there", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(board());
    for (const status of DEFAULT_PINNED) await expect(column(page, status)).toBeVisible();
    for (const status of [...DEFAULT_PARKED, "do_not_call"]) await expect(column(page, status)).toBeHidden();
    const rail = page.getByRole("complementary", { name: "Parked statuses" });
    await expect(rail).toBeVisible();
    await expect(rail.getByRole("heading", { name: "Parked" })).toBeVisible();
    await expect(rail.locator("[data-rail-status]")).toHaveCount(6);
    for (const status of DEFAULT_PARKED) await expect(railRow(page, status)).toBeVisible();
    await expect(railRow(page, "do_not_call")).toHaveCount(0);
    // Each row: colour, name and count.
    await expect(railRow(page, "nurture")).toHaveAccessibleName(/^Nurture, \d+ leads?$/);
    await expect(railRow(page, "nurture").locator(".lamp")).toBeAttached();
    await expect(page.locator("#board-column")).toBeHidden();
    await expect(page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" })).toBeVisible();
    await expectColumnsAtLeast160(page, 7);
    await expectNoHorizontalOverflow(page);

    // The narrowest window that still shows the seven columns, and one pixel less: the phone's list, with why.
    await page.setViewportSize({ width: 1816, height: 1000 });
    await expect(column(page, "meeting_booked")).toBeVisible();
    await expectColumnsAtLeast160(page, 7);
    await expectNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 1815, height: 1000 });
    await expect(page.locator("#board-column")).toBeVisible();
    await expect(page.getByText("This window is too narrow to show 7 pinned statuses side by side")).toBeVisible();
    await expect(rail).toBeHidden();
    await expectNoHorizontalOverflow(page);
  });

  test("a rail row opens its status beside the rail, the others shrink, and it collapses again", async ({ page }, testInfo) => {
    await signInAsAdmin(page);
    const lead = await createLead(page, { name: uniqueName(testInfo, "Parked open"), status: "nurture" });
    await page.goto(board());
    const nurture = column(page, "nurture");
    await expect(column(page, "new")).toBeVisible();
    const before = (await column(page, "new").boundingBox())!.width;

    await railRow(page, "nurture").click();
    await expect(nurture).toBeVisible();
    await expect(railRow(page, "nurture")).toHaveAttribute("aria-expanded", "true");
    await expect(nurture.locator(`[data-lead-card="${lead.leadId}"]`)).toBeVisible();
    // Beside the rail: right of the last pinned column, left of the rail.
    const open = (await nurture.boundingBox())!;
    const lastPinned = (await column(page, "meeting_booked").boundingBox())!;
    const rail = (await page.getByRole("complementary", { name: "Parked statuses" }).boundingBox())!;
    expect(open.x).toBeGreaterThan(lastPinned.x);
    expect(open.x + open.width).toBeLessThanOrEqual(rail.x);
    expect((await column(page, "new").boundingBox())!.width).toBeLessThan(before);
    await expectColumnsAtLeast160(page, 8);
    await expectNoHorizontalOverflow(page);

    // One open at a time.
    await railRow(page, "closed_for_now").click();
    await expect(column(page, "closed_for_now")).toBeVisible();
    await expect(nurture).toBeHidden();
    await expect(railRow(page, "nurture")).toHaveAttribute("aria-expanded", "false");

    // Clicking the open row again collapses it.
    await railRow(page, "closed_for_now").click();
    await expect(column(page, "closed_for_now")).toBeHidden();
    await expectColumnsAtLeast160(page, 7);

    // So does the column's Close, and focus goes back to the row.
    await railRow(page, "nurture").click();
    await nurture.getByRole("button", { name: "Close Nurture" }).click();
    await expect(nurture).toBeHidden();
    await expect(railRow(page, "nurture")).toBeFocused();

    // Keyboard: Move to works on a card in an opened parked column.
    await railRow(page, "nurture").press("Enter");
    await expect(nurture).toBeVisible();
    await nurture.getByRole("button", { name: `Move ${lead.name} to another status` }).press("Enter");
    const dialog = page.getByRole("dialog", { name: `Move ${lead.name}` });
    await dialog.getByRole("button", { name: "Voicemail" }).click();
    await expect(toasts(page)).toContainText(`Moved ${lead.name} to Voicemail.`);
    await expect(column(page, "voicemail").locator(`[data-lead-card="${lead.leadId}"]`)).toBeVisible();
  });

  test("dropping a card on a rail row moves the lead there without opening the row; counts follow the search", async ({ page, browser }, testInfo) => {
    await signInAsAdmin(page);
    const lead = await createLead(page, { name: uniqueName(testInfo, "Rail drop"), status: "new" });

    // Another board on the same search, to see the move and the counts live (rule 8).
    const other = await browser.newContext({ viewport: { width: 1920, height: 1000 } });
    try {
      const otherPage = await other.newPage();
      await signInAsAdmin(otherPage);
      await otherPage.goto(board(lead.name));
      await expect(otherPage.locator('[data-live-state="live"]').first()).toBeAttached();
      await expect(railRow(otherPage, "nurture")).toHaveAccessibleName("Nurture, 0 leads");

      await page.goto(board(lead.name));
      // Counts reflect the search (rule 6): only this lead, and the empty parked statuses still show at 0.
      await expect(column(page, "new").getByLabel("1 leads")).toBeVisible();
      for (const status of DEFAULT_PARKED) await expect(railRow(page, status)).toHaveAccessibleName(/, 0 leads$/);

      const card = column(page, "new").locator(`[data-lead-card="${lead.leadId}"]`);
      await expect(card).toBeVisible();
      const from = (await card.boundingBox())!;
      const to = (await railRow(page, "nurture").boundingBox())!;
      await page.mouse.move(from.x + 40, from.y + 20);
      await page.mouse.down();
      await page.mouse.move(from.x + 60, from.y + 30, { steps: 4 });
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 16 });
      await page.mouse.up();

      await expect(toasts(page)).toContainText(`Moved ${lead.name} to Nurture.`);
      await expect(railRow(page, "nurture")).toHaveAccessibleName("Nurture, 1 lead");
      await expect(railRow(page, "nurture")).toHaveAttribute("aria-expanded", "false");
      await expect(column(page, "nurture")).toBeHidden();
      await expect(column(page, "new").locator(`[data-lead-card="${lead.leadId}"]`)).toHaveCount(0);
      await expectNoHorizontalOverflow(page);

      // Live on the other board, no reload.
      await expect(railRow(otherPage, "nurture")).toHaveAccessibleName("Nurture, 1 lead");
      await expect(otherPage.locator(`section[data-column="nurture"] [data-lead-card="${lead.leadId}"]`)).toBeAttached();
    } finally {
      await other.close();
    }

    // Saved, with its history.
    await page.reload();
    await railRow(page, "nurture").click();
    const moved = column(page, "nurture").locator(`[data-lead-card="${lead.leadId}"]`);
    await expect(moved).toBeVisible();
    await moved.getByRole("button", { name: lead.name, exact: true }).click();
    const timeline = page.getByRole("dialog", { name: lead.name }).getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(/moved it from New to\s*Nurture/);
  });

  test("Columns: pins are each person's own, kept across a fresh sign-in, with Reset to default", async ({ page, browser }, testInfo) => {
    const email = uniqueEmail(testInfo, "pins");
    await createPerson(page, email);
    await signInAs(page, email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(board());
    await expect(page.locator('[data-columns-menu] button[aria-expanded]')).toBeEnabled();

    await page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" }).click();
    const menu = page.getByRole("group", { name: "Columns" });
    await menu.getByRole("checkbox", { name: "Nurture", exact: true }).check();
    await menu.getByRole("checkbox", { name: "Voicemail", exact: true }).uncheck();
    await menu.getByRole("button", { name: "Done" }).click();
    await expect(column(page, "nurture")).toBeVisible();
    await expect(column(page, "voicemail")).toBeHidden();
    await expect(railRow(page, "voicemail")).toBeVisible();
    await expect(railRow(page, "nurture")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    // The menu's saves run in the background; wait until the server has the second one.
    await expect
      .poll(async () => (await (await page.request.get(board())).text()).includes('data-rail-status="voicemail"'))
      .toBe(true);

    // A fresh sign-in, as on another device: the same pins, read from the server.
    const second = await browser.newContext({ viewport: { width: 1920, height: 1000 } });
    try {
      const secondPage = await second.newPage();
      await signInAs(secondPage, email);
      await expect(secondPage).toHaveURL(/\/today$/);
      await secondPage.goto(board());
      await expect(column(secondPage, "nurture")).toBeVisible();
      await expect(column(secondPage, "voicemail")).toBeHidden();
      await expect(railRow(secondPage, "voicemail")).toBeVisible();
    } finally {
      await second.close();
    }

    // Someone else's board keeps the defaults.
    const admin = await browser.newContext({ viewport: { width: 1920, height: 1000 } });
    try {
      const adminPage = await admin.newPage();
      await signInAsAdmin(adminPage);
      await adminPage.goto(board());
      await expect(column(adminPage, "voicemail")).toBeVisible();
      await expect(railRow(adminPage, "nurture")).toBeVisible();
    } finally {
      await admin.close();
    }

    // At 1366 px four pinned statuses fit; seven don't, and the board says so.
    await page.setViewportSize({ width: 1366, height: 900 });
    await expect(page.getByText("This window is too narrow to show 7 pinned statuses side by side")).toBeVisible();
    await page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" }).click();
    for (const name of ["Nurture", "Email requested", "Interested"]) await menu.getByRole("checkbox", { name, exact: true }).uncheck();
    await menu.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("button", { name: "Columns: 4 pinned, 9 parked" })).toBeVisible();
    await expect(column(page, "meeting_booked")).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Parked statuses" })).toBeVisible();
    await expectColumnsAtLeast160(page, 4);
    await railRow(page, "nurture").click();
    await expectColumnsAtLeast160(page, 5);
    await expectNoHorizontalOverflow(page);

    // Reset to default, kept after a reload.
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.getByRole("button", { name: "Columns: 4 pinned, 9 parked" }).click();
    await menu.getByRole("button", { name: "Reset to default" }).click();
    await expect(page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Reset to default" })).toBeDisabled();
    // The menu's save runs in the background; wait for the server to have it before reloading.
    await expect
      .poll(async () => {
        const fresh = await page.request.get(board());
        return (await fresh.text()).includes('data-board-min="1528"');
      })
      .toBe(true);
    await page.reload();
    for (const status of DEFAULT_PINNED) await expect(column(page, status)).toBeVisible();
    await expect(railRow(page, "nurture")).toBeVisible();
  });
});

test.describe("on a phone", () => {
  test.skip(({ isMobile }) => !isMobile, "The phone's board; the computer tests are above.");

  test("the board is still the single-column list, with no rail and no Columns control", async ({ page }, testInfo) => {
    await signInAsAdmin(page);
    const lead = await createLead(page, { name: uniqueName(testInfo, "Phone list"), status: "nurture" });
    await page.goto(board(lead.name));
    await expect(page.locator("#board-column")).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Parked statuses" })).toBeHidden();
    await expect(page.locator("[data-columns-menu]")).toBeHidden();
    await expect(page.getByText("This window is too narrow")).toBeHidden();
    await expect(column(page, "new")).toBeVisible();
    for (const status of [...DEFAULT_PINNED.slice(1), ...DEFAULT_PARKED]) await expect(column(page, status)).toBeHidden();
    // Every status is still in the list, Do not call included, as before.
    await expect(page.locator("#board-column option")).toHaveCount(14);
    await page.locator("#board-column").selectOption("nurture");
    await expect(column(page, "nurture").locator(`[data-lead-card="${lead.leadId}"]`)).toBeVisible();
    await expect(column(page, "new")).toBeHidden();
    await expectNoHorizontalOverflow(page);
  });
});
