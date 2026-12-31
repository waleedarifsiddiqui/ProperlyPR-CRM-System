import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * The pipeline board's layout (units 1.2c and 1.2d, docs/done/board-layout.md):
 *
 *   1. no sideways scroll on a computer: pinned columns share the width, each
 *      at least 160 px; when they don't all fit, the rightmost fold into the
 *      Parked rail (count, openable, a drop target) and come back when the
 *      window is wider; the pins aren't changed; the list is for phones only
 *   2. pinned columns and the Parked rail, Do not call off the board
 *   3. a parked (or folded) status opens beside the rail and collapses again;
 *      one more pin folds while it is open, never the list
 *   4. dragging onto a rail row (parked or folded) moves the lead without
 *      opening it; Move to still works for every status
 *   5. Columns: per-person pins, kept across a fresh sign-in, Reset to default
 *   6. counts follow the search
 *   7. the phone's board is unchanged
 *   8. moves show live on another open board
 *
 * The desktop project's window is 1366 px: with the 15rem sidebar and the
 * page padding the board is 1078 px, room for five columns beside the rail,
 * so of the seven default pins Interested and Meeting booked fold.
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

/** Console errors and warnings that are about hydration. */
function hydrationMessages(page: Page): string[] {
  const messages: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return;
    const text = message.text();
    if (/hydrat|didn't match|did not match/i.test(text)) messages.push(text);
  });
  page.on("pageerror", (error) => {
    if (/hydrat|didn't match|did not match/i.test(error.message)) messages.push(error.message);
  });
  return messages;
}

const board = (q = "") => `/organizations?view=board${q ? `&q=${encodeURIComponent(q)}` : ""}`;
const column = (page: Page, status: string) => page.locator(`section[data-column="${status}"]`);
const railRow = (page: Page, status: string) => page.locator(`[data-rail-status="${status}"]`);
const parkedRail = (page: Page) => page.getByRole("complementary", { name: "Parked statuses" });
const PINS_LABEL = (pinned: number, parked: number) =>
  new RegExp(`Columns: (<!-- -->)?${pinned}(<!-- -->)? pinned, (<!-- -->)?${parked}(<!-- -->)? parked`);

/**
 * The statuses shown as columns, left to right. `checkVisibility` rather than the section's own `display`, so a
 * board still in React's hidden streaming container (revealed just after the load event) doesn't count as shown.
 */
async function visibleColumns(page: Page): Promise<string[]> {
  return page.locator("section[data-column]").evaluateAll((sections) =>
    sections
      .filter((s) => s.checkVisibility())
      .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
      .map((s) => (s as HTMLElement).dataset.column!),
  );
}

/** The rail's rows, top to bottom, and which of them are folded pins. */
async function railOrder(page: Page): Promise<{ status: string; folded: boolean }[]> {
  return page.locator("[data-rail-status]").evaluateAll((rows) =>
    rows
      .filter((r) => r.getClientRects().length > 0)
      .map((r) => ({ status: (r as HTMLElement).dataset.railStatus!, folded: (r as HTMLElement).dataset.folded !== undefined })),
  );
}

const folded = async (page: Page) => (await railOrder(page)).filter((r) => r.folded).map((r) => r.status);

/** The board's measured width (the element the board measures). */
async function boardWidth(page: Page): Promise<number> {
  return page.locator("[data-board-columns]").evaluate((el) => el.getBoundingClientRect().width);
}

/** The visible columns' widths: every one at least 160 px (rule 1). */
async function expectColumnsAtLeast160(page: Page, expected: number) {
  const widths = await page.locator("section[data-column]").evaluateAll((sections) =>
    sections.filter((s) => s.checkVisibility()).map((s) => s.getBoundingClientRect().width),
  );
  expect(widths).toHaveLength(expected);
  for (const width of widths) expect(width).toBeGreaterThanOrEqual(160);
}

/** Drags a card with the mouse and drops it on `target`'s centre. */
async function dragTo(page: Page, card: Locator, target: Locator) {
  const from = (await card.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + 40, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y + 30, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 16 });
  await page.mouse.up();
}

const DEFAULT_PINNED = ["new", "no_answer", "voicemail", "callback_requested", "email_requested", "interested", "meeting_booked"];
const DEFAULT_PARKED = ["not_connected", "requested_more_info", "missed_meeting", "nurture", "closed_for_now", "not_interested"];
/** n columns of 160 px beside the 184 px rail, with 8 px gaps. */
const fits = (n: number) => n * 168 + 184;

test.describe("on a computer", () => {
  test.skip(({ isMobile }) => isMobile, "Computer layout; the phone has its own test below.");

  test("at 1366 px the pins that fit are columns and the rest fold into the rail; a wider window brings them back; never the list or a sideways scroll", async ({
    page,
  }) => {
    await signInAsAdmin(page);
    await page.goto(board());
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 5));
    await expect(page.locator("#board-column")).toBeHidden();
    for (const status of [...DEFAULT_PINNED.slice(5), ...DEFAULT_PARKED, "do_not_call"]) await expect(column(page, status)).toBeHidden();

    // The rail: the folded pins first (carrying on the columns' order), marked, then the parked statuses.
    const rail = parkedRail(page);
    await expect(rail).toBeVisible();
    await expect(rail.getByRole("heading", { name: "Parked" })).toBeVisible();
    expect(await railOrder(page)).toEqual([
      { status: "interested", folded: true },
      { status: "meeting_booked", folded: true },
      ...DEFAULT_PARKED.map((status) => ({ status, folded: false })),
    ]);
    await expect(railRow(page, "interested")).toHaveAccessibleName(/^Interested, \d+ leads?, pinned, folded to fit the window$/);
    await expect(railRow(page, "interested").locator(".lamp")).toBeAttached();
    await expect(railRow(page, "interested").locator("[data-pin-mark]")).toBeVisible();
    await expect(railRow(page, "nurture")).toHaveAccessibleName(/^Nurture, \d+ leads?$/);
    await expect(railRow(page, "nurture").locator("[data-pin-mark]")).toHaveCount(0);
    await expect(rail.getByText("Pinned, folded here to fit the window.")).toBeVisible();
    await expect(railRow(page, "do_not_call")).toHaveCount(0);
    await expect(page.getByText(/too narrow/)).toHaveCount(0);
    // The Columns control shows the person's own pins, not the folded view.
    await expect(page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" })).toBeVisible();
    await expectColumnsAtLeast160(page, 5);
    await expectNoHorizontalOverflow(page);

    // The narrowest window for all seven, and one pixel less: Meeting booked folds.
    const outside = 1366 - (await boardWidth(page));
    await page.setViewportSize({ width: fits(7) + outside, height: 900 });
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED);
    expect(await folded(page)).toEqual([]);
    await expect(rail.locator("[data-rail-status]")).toHaveCount(6);
    await expect(rail.getByText("Pinned, folded here to fit the window.")).toHaveCount(0);
    await expectColumnsAtLeast160(page, 7);
    await expectNoHorizontalOverflow(page);
    await page.setViewportSize({ width: fits(7) + outside - 1, height: 900 });
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 6));
    expect(await folded(page)).toEqual(["meeting_booked"]);
    await expectColumnsAtLeast160(page, 6);
    await expectNoHorizontalOverflow(page);

    // A wide monitor: all seven.
    await page.setViewportSize({ width: 1920, height: 1000 });
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED);
    await expectNoHorizontalOverflow(page);

    // The narrowest computer window (lg, 1024 px): three columns and the rail, still not the list.
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 3));
    expect(await folded(page)).toEqual(DEFAULT_PINNED.slice(3));
    await expect(page.locator("#board-column")).toBeHidden();
    await expect(rail).toBeVisible();
    await expectColumnsAtLeast160(page, 3);
    await expectNoHorizontalOverflow(page);

    // Below lg it's a phone: the one-status list.
    await page.setViewportSize({ width: 1023, height: 900 });
    await expect(page.locator("#board-column")).toBeVisible();
    await expect(rail).toBeHidden();
    await expectNoHorizontalOverflow(page);

    // Folding changed nothing saved: the server still has the seven pins.
    expect(await (await page.request.get(board())).text()).toMatch(PINS_LABEL(7, 6));
  });

  test("a full load starts from the board's width last time; a first visit corrects the 1366 px guess on hydrating", async ({ browser }) => {
    const wide = await browser.newContext({ viewport: { width: 1920, height: 1000 } });
    try {
      const page = await wide.newPage();
      const errors = hydrationMessages(page);
      await signInAsAdmin(page);
      // No cookie yet: the server HTML assumes a 1366 px window.
      expect(await (await page.request.get(board())).text()).toContain('data-board-columns="5"');
      await page.goto(board());
      await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED);
      // The measured width is kept, so the next full load's HTML already has all seven.
      await expect
        .poll(async () => (await (await page.request.get(board())).text()).includes('data-board-columns="7"'))
        .toBe(true);
      await page.reload();
      await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED);
      await expectNoHorizontalOverflow(page);
      await page.waitForTimeout(300);
      expect(errors, errors.join("\n\n")).toEqual([]);
    } finally {
      await wide.close();
    }
  });

  test("opening a parked status folds one more pin while it's open; a folded pin opens too; never the list", async ({ page }, testInfo) => {
    await signInAsAdmin(page);
    const parkedLead = await createLead(page, { name: uniqueName(testInfo, "Parked open"), status: "nurture" });
    const foldedLead = await createLead(page, { name: uniqueName(testInfo, "Folded open"), status: "meeting_booked" });
    await page.goto(board());
    const nurture = column(page, "nurture");
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 5));
    const before = (await column(page, "new").boundingBox())!.width;

    // A parked status: opens beside the rail; Email requested folds while it's open so no column goes under 160 px.
    await railRow(page, "nurture").click();
    await expect(nurture).toBeVisible();
    await expect(railRow(page, "nurture")).toHaveAttribute("aria-expanded", "true");
    await expect(nurture.locator(`[data-lead-card="${parkedLead.leadId}"]`)).toBeVisible();
    await expect.poll(() => visibleColumns(page)).toEqual([...DEFAULT_PINNED.slice(0, 4), "nurture"]);
    expect(await folded(page)).toEqual(["email_requested", "interested", "meeting_booked"]);
    const open = (await nurture.boundingBox())!;
    const lastPinned = (await column(page, "callback_requested").boundingBox())!;
    const railBox = (await parkedRail(page).boundingBox())!;
    expect(open.x).toBeGreaterThan(lastPinned.x);
    expect(open.x + open.width).toBeLessThanOrEqual(railBox.x);
    expect((await column(page, "new").boundingBox())!.width).toBeLessThanOrEqual(before + 1);
    await expect(page.locator("#board-column")).toBeHidden();
    await expectColumnsAtLeast160(page, 5);
    await expectNoHorizontalOverflow(page);

    // One open at a time.
    await railRow(page, "closed_for_now").click();
    await expect(column(page, "closed_for_now")).toBeVisible();
    await expect(nurture).toBeHidden();
    await expect(railRow(page, "nurture")).toHaveAttribute("aria-expanded", "false");

    // Clicking the open row again collapses it, and Email requested comes back.
    await railRow(page, "closed_for_now").click();
    await expect(column(page, "closed_for_now")).toBeHidden();
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 5));
    await expectColumnsAtLeast160(page, 5);

    // A folded pin opens the same way, keeping its (now expanded) rail row; Email requested folds while it's open.
    const meeting = column(page, "meeting_booked");
    await railRow(page, "meeting_booked").click();
    await expect(meeting).toBeVisible();
    await expect(meeting.locator(`[data-lead-card="${foldedLead.leadId}"]`)).toBeVisible();
    await expect(railRow(page, "meeting_booked")).toHaveAttribute("aria-expanded", "true");
    await expect(railRow(page, "meeting_booked")).toHaveAttribute("data-folded", "");
    await expect.poll(() => visibleColumns(page)).toEqual([...DEFAULT_PINNED.slice(0, 4), "meeting_booked"]);
    await expectColumnsAtLeast160(page, 5);
    await expectNoHorizontalOverflow(page);
    // Its Close collapses it and puts focus back on its row, still folded.
    await meeting.getByRole("button", { name: "Close Meeting booked" }).click();
    await expect(meeting).toBeHidden();
    await expect(railRow(page, "meeting_booked")).toBeFocused();
    await expect(railRow(page, "meeting_booked")).toHaveAttribute("aria-expanded", "false");

    // Open a folded pin, then widen the window: it takes its own place as a column, no longer "open".
    await railRow(page, "meeting_booked").click();
    await expect(meeting).toBeVisible();
    await page.setViewportSize({ width: 1920, height: 1000 });
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED);
    await expect(railRow(page, "meeting_booked")).toHaveCount(0);
    await expect(meeting.getByRole("button", { name: "Close Meeting booked" })).toHaveCount(0);
    // Narrow again: it folds back, closed.
    await page.setViewportSize({ width: 1366, height: 900 });
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 5));
    await expect(railRow(page, "meeting_booked")).toHaveAttribute("aria-expanded", "false");

    // Keyboard: Move to works on a card in an opened parked column.
    await railRow(page, "nurture").press("Enter");
    await expect(nurture).toBeVisible();
    await nurture.getByRole("button", { name: `Move ${parkedLead.name} to another status` }).press("Enter");
    const dialog = page.getByRole("dialog", { name: `Move ${parkedLead.name}` });
    await dialog.getByRole("button", { name: "Voicemail" }).click();
    await expect(toasts(page)).toContainText(`Moved ${parkedLead.name} to Voicemail.`);
    await expect(column(page, "voicemail").locator(`[data-lead-card="${parkedLead.leadId}"]`)).toBeVisible();
  });

  test("dropping a card on a folded or a parked rail row moves the lead there without opening the row; counts follow the search", async ({
    page,
    browser,
  }, testInfo) => {
    await signInAsAdmin(page);
    const base = uniqueName(testInfo, "Rail drop");
    const toFolded = await createLead(page, { name: `${base} one`, status: "new" });
    const toParked = await createLead(page, { name: `${base} two`, status: "new" });

    // Another board on the same search, to see the moves and the counts live (rule 8).
    const other = await browser.newContext();
    try {
      const otherPage = await other.newPage();
      await signInAsAdmin(otherPage);
      await otherPage.goto(board(base));
      await expect(otherPage.locator('[data-live-state="live"]').first()).toBeAttached();
      await expect(railRow(otherPage, "interested")).toHaveAccessibleName("Interested, 0 leads, pinned, folded to fit the window");
      await expect(railRow(otherPage, "nurture")).toHaveAccessibleName("Nurture, 0 leads");

      await page.goto(board(base));
      // Counts reflect the search (rule 6): only these two leads; empty folded and parked statuses still show at 0.
      await expect(column(page, "new").getByLabel("2 leads")).toBeVisible();
      for (const status of DEFAULT_PARKED) await expect(railRow(page, status)).toHaveAccessibleName(/, 0 leads$/);
      await expect(railRow(page, "meeting_booked")).toHaveAccessibleName(/^Meeting booked, 0 leads, pinned/);

      // Onto a folded pin's row.
      const first = column(page, "new").locator(`[data-lead-card="${toFolded.leadId}"]`);
      await expect(first).toBeVisible();
      await dragTo(page, first, railRow(page, "interested"));
      await expect(toasts(page)).toContainText(`Moved ${toFolded.name} to Interested.`);
      await expect(railRow(page, "interested")).toHaveAccessibleName("Interested, 1 lead, pinned, folded to fit the window");
      await expect(railRow(page, "interested")).toHaveAttribute("aria-expanded", "false");
      await expect(column(page, "interested")).toBeHidden();
      await expect(column(page, "new").locator(`[data-lead-card="${toFolded.leadId}"]`)).toHaveCount(0);

      // Onto a parked status's row.
      const second = column(page, "new").locator(`[data-lead-card="${toParked.leadId}"]`);
      await dragTo(page, second, railRow(page, "nurture"));
      await expect(toasts(page)).toContainText(`Moved ${toParked.name} to Nurture.`);
      await expect(railRow(page, "nurture")).toHaveAccessibleName("Nurture, 1 lead");
      await expect(railRow(page, "nurture")).toHaveAttribute("aria-expanded", "false");
      await expect(column(page, "nurture")).toBeHidden();
      await expectNoHorizontalOverflow(page);

      // Live on the other board, no reload.
      await expect(railRow(otherPage, "interested")).toHaveAccessibleName("Interested, 1 lead, pinned, folded to fit the window");
      await expect(railRow(otherPage, "nurture")).toHaveAccessibleName("Nurture, 1 lead");
      await expect(otherPage.locator(`section[data-column="interested"] [data-lead-card="${toFolded.leadId}"]`)).toBeAttached();
      await expect(otherPage.locator(`section[data-column="nurture"] [data-lead-card="${toParked.leadId}"]`)).toBeAttached();
    } finally {
      await other.close();
    }

    // Saved, with its history.
    await page.reload();
    await railRow(page, "interested").click();
    const moved = column(page, "interested").locator(`[data-lead-card="${toFolded.leadId}"]`);
    await expect(moved).toBeVisible();
    await moved.getByRole("button", { name: toFolded.name, exact: true }).click();
    const timeline = page.getByRole("dialog", { name: toFolded.name }).getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(/moved it from New to\s*Interested/);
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
    // At 1366 px five of the seven pins fit: Meeting booked and the newly pinned Nurture fold; Voicemail is parked.
    await expect.poll(() => visibleColumns(page)).toEqual(["new", "no_answer", "callback_requested", "email_requested", "interested"]);
    expect(await folded(page)).toEqual(["meeting_booked", "nurture"]);
    await expect(column(page, "voicemail")).toBeHidden();
    await expect(railRow(page, "voicemail")).toBeVisible();
    await expect(railRow(page, "voicemail")).not.toHaveAttribute("data-folded");
    await expect(page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" })).toBeVisible();
    // The menu shows the real pins, folded ones ticked.
    await page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" }).click();
    await expect(menu.getByRole("checkbox", { name: "Nurture", exact: true })).toBeChecked();
    await expect(menu.getByRole("checkbox", { name: "Meeting booked", exact: true })).toBeChecked();
    await menu.getByRole("button", { name: "Done" }).click();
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
    const admin = await browser.newContext();
    try {
      const adminPage = await admin.newPage();
      await signInAsAdmin(adminPage);
      await adminPage.goto(board());
      await expect(column(adminPage, "voicemail")).toBeVisible();
      await expect(railRow(adminPage, "nurture")).toBeVisible();
    } finally {
      await admin.close();
    }

    // Four pins all fit at 1366 px; opening a parked status still leaves room, so nothing folds.
    await page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" }).click();
    for (const name of ["Nurture", "Email requested", "Interested"]) await menu.getByRole("checkbox", { name, exact: true }).uncheck();
    await menu.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("button", { name: "Columns: 4 pinned, 9 parked" })).toBeVisible();
    await expect.poll(() => visibleColumns(page)).toEqual(["new", "no_answer", "callback_requested", "meeting_booked"]);
    expect(await folded(page)).toEqual([]);
    await expectColumnsAtLeast160(page, 4);
    await railRow(page, "nurture").click();
    await expect.poll(() => visibleColumns(page)).toEqual(["new", "no_answer", "callback_requested", "meeting_booked", "nurture"]);
    expect(await folded(page)).toEqual([]);
    await expectColumnsAtLeast160(page, 5);
    await expectNoHorizontalOverflow(page);

    // Reset to default, kept after a reload.
    await page.getByRole("button", { name: "Columns: 4 pinned, 9 parked" }).click();
    await menu.getByRole("button", { name: "Reset to default" }).click();
    await expect(page.getByRole("button", { name: "Columns: 7 pinned, 6 parked" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Reset to default" })).toBeDisabled();
    // The menu's save runs in the background; wait for the server to have it before reloading.
    await expect.poll(async () => PINS_LABEL(7, 6).test(await (await page.request.get(board())).text())).toBe(true);
    await page.reload();
    await expect.poll(() => visibleColumns(page)).toEqual(DEFAULT_PINNED.slice(0, 5));
    expect(await folded(page)).toEqual(["interested", "meeting_booked"]);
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
    await expect(page.locator("[data-rail-status]").first()).toBeHidden();
    await expect(column(page, "new")).toBeVisible();
    for (const status of [...DEFAULT_PINNED.slice(1), ...DEFAULT_PARKED]) await expect(column(page, status)).toBeHidden();
    // Every status is still in the list, Do not call included, as before.
    await expect(page.locator("#board-column option")).toHaveCount(14);
    await page.locator("#board-column").selectOption("nurture");
    await expect(column(page, "nurture").locator(`[data-lead-card="${lead.leadId}"]`)).toBeVisible();
    await expect(column(page, "new")).toBeHidden();
    await expectNoHorizontalOverflow(page);
    // A phone's width isn't kept for the next full load (it would fold most pins on a computer).
    expect((await page.context().cookies()).map((c) => c.name)).not.toContain("board_w");
  });
});
