import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * The dynamic workspace (unit 1.2b): live updates across screens, the
 * pipeline board, the lead slide-over, the command palette and dark mode.
 *
 * Done rules (docs/done/dynamic-workspace.md):
 *   1. status changes show on other screens without refresh
 *   2. dragging a lead between columns saves it
 *
 * Each test creates leads of its own through the test-only fixtures route
 * (src/app/api/test/fixtures/route.ts), so parallel tests never share one.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

/**
 * A random suffix of letters, so names don't collide. (Until unit 1.8 the
 * search read any three digits in a term as a phone number, so digits here,
 * with the 2 of "E2E", could match a seeded lead's phone and put it first in
 * the palette. A term with letters now searches names only; the palette test
 * uses digits on purpose.)
 */
function uniqueName(testInfo: TestInfo, label: string): string {
  const suffix = Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `E2E ${label} ${testInfo.project.name} ${suffix}`;
}

async function createLead(
  page: Page,
  body: { name: string; status?: string; dueToday?: boolean; agreedTodayAt?: string; repEmail?: string },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** Waits until the page's live connection (server-sent events) is open. */
async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** Marks the document so a later check can prove the page never reloaded. */
async function markDocument(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
}

async function expectNotReloaded(page: Page) {
  expect(
    await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true),
    "the page was reloaded",
  ).toBe(true);
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

test.describe("done rule 1: status changes show on other screens without refresh", () => {
  test("a change in one window appears in another person's table and Today without reloading", async ({
    page,
    browser,
  }, testInfo) => {
    const lead = await createLead(page, { name: uniqueName(testInfo, "Live"), status: "new" });
    const search = `/organizations?q=${encodeURIComponent(lead.name)}`;

    // A second person, in a separate browser session, watching two screens.
    const other = await browser.newContext();
    try {
      const otherTable = await other.newPage();
      await signInAsAdmin(otherTable);
      await otherTable.goto(search);
      const otherRow = otherTable.locator(`[data-lead-row="${lead.leadId}"]`);
      await expect(otherRow.locator('[data-cell="status"]')).toHaveText("New");
      await waitForLive(otherTable);
      await markDocument(otherTable);

      const otherToday = await other.newPage();
      await otherToday.goto("/today");
      await expect(otherToday.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
      await waitForLive(otherToday);
      await markDocument(otherToday);

      // The first person changes the status in the lead's slide-over.
      await page.goto(search);
      await page.getByRole("button", { name: lead.name, exact: true }).click();
      const sheet = page.getByRole("dialog", { name: lead.name });
      await sheet.getByRole("combobox", { name: "Status" }).selectOption("interested");
      await expect(toasts(page)).toContainText(`Moved ${lead.name} to Interested.`);

      // Both of the other person's screens update without a reload.
      await expect(otherRow.locator('[data-cell="status"]')).toHaveText("Interested");
      await expect(otherTable.getByRole("status").filter({ hasText: /Updated/ }).first()).toBeAttached();
      const change = otherToday
        .getByRole("list", { name: "Changes today" })
        .getByRole("listitem")
        .filter({ hasText: lead.name })
        .filter({ hasText: "moved" });
      await expect(change).toContainText("Interested");
      await expectNotReloaded(otherTable);
      await expectNotReloaded(otherToday);
    } finally {
      await other.close();
    }
  });

  test("a move on the board shows on an open board in another window", async ({ page, browser, isMobile }, testInfo) => {
    const lead = await createLead(page, { name: uniqueName(testInfo, "Board live"), status: "new" });
    const board = `/organizations?view=board&q=${encodeURIComponent(lead.name)}`;

    // Unit 1.2c: the seven default columns need a window about 1816 px wide; narrower is the phone's list.
    const other = await browser.newContext(isMobile ? {} : { viewport: { width: 1920, height: 1000 } });
    try {
      const otherPage = await other.newPage();
      await signInAsAdmin(otherPage);
      await otherPage.goto(board);
      await expect(otherPage.locator(`section[data-column="new"] [data-lead-card="${lead.leadId}"]`)).toBeAttached();
      await waitForLive(otherPage);
      await markDocument(otherPage);

      await page.goto(board);
      await page.getByRole("button", { name: `Move ${lead.name} to another status` }).click();
      await page.getByRole("dialog", { name: `Move ${lead.name}` }).getByRole("button", { name: "Voicemail" }).click();
      await expect(toasts(page)).toContainText(`Moved ${lead.name} to Voicemail.`);

      await expect(
        otherPage.locator(`section[data-column="voicemail"] [data-lead-card="${lead.leadId}"]`),
      ).toBeAttached();
      await expect(otherPage.locator(`section[data-column="new"] [data-lead-card="${lead.leadId}"]`)).toHaveCount(0);
      if (isMobile) {
        await otherPage.locator("#board-column").selectOption("voicemail");
      }
      await expect(otherPage.locator(`[data-lead-card="${lead.leadId}"]`)).toBeVisible();
      await expectNotReloaded(otherPage);
    } finally {
      await other.close();
    }
  });
});

test.describe("done rule 2: dragging a lead between columns saves it", () => {
  test("dragging a card to another column saves the status and its history", async ({ page, isMobile }, testInfo) => {
    test.skip(isMobile, "Phones move cards with Move to; the next test covers it.");
    // Unit 1.2c: wide enough for the seven default columns (the 1366 px window gets the phone's list).
    await page.setViewportSize({ width: 1920, height: 1000 });
    const lead = await createLead(page, { name: uniqueName(testInfo, "Drag"), status: "new" });
    const board = `/organizations?view=board&q=${encodeURIComponent(lead.name)}`;
    await page.goto(board);

    const card = page.locator(`section[data-column="new"] [data-lead-card="${lead.leadId}"]`);
    const target = page.locator('section[data-column="no_answer"]');
    await expect(card).toBeVisible();
    const from = (await card.boundingBox())!;
    const to = (await target.boundingBox())!;

    await page.mouse.move(from.x + 40, from.y + 20);
    await page.mouse.down();
    await page.mouse.move(from.x + 60, from.y + 30, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 12 });
    await page.mouse.up();

    await expect(page.locator(`section[data-column="no_answer"] [data-lead-card="${lead.leadId}"]`)).toBeVisible();
    await expect(toasts(page)).toContainText(`Moved ${lead.name} to No answer.`);

    // Saved: still in the new column after a reload, with a history entry.
    await page.reload();
    const moved = page.locator(`section[data-column="no_answer"] [data-lead-card="${lead.leadId}"]`);
    await expect(moved).toBeVisible();
    await expect(page.locator(`section[data-column="new"] [data-lead-card="${lead.leadId}"]`)).toHaveCount(0);
    await moved.getByRole("button", { name: lead.name, exact: true }).click();
    const timeline = page.getByRole("dialog", { name: lead.name }).getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(/moved it from New to\s*No answer/);
  });

  test("Move to saves the status on a phone-sized board", async ({ page, isMobile }, testInfo) => {
    test.skip(!isMobile, "Desktop drags; the test above covers it.");
    const lead = await createLead(page, { name: uniqueName(testInfo, "Move"), status: "new" });
    const board = `/organizations?view=board&q=${encodeURIComponent(lead.name)}`;
    await page.goto(board);

    await expect(page.locator(`[data-lead-card="${lead.leadId}"]`)).toBeVisible();
    await page.getByRole("button", { name: `Move ${lead.name} to another status` }).click();
    const dialog = page.getByRole("dialog", { name: `Move ${lead.name}` });
    await expect(dialog.getByRole("button", { name: /New/ })).toBeDisabled();
    await dialog.getByRole("button", { name: "Voicemail" }).click();
    await expect(toasts(page)).toContainText(`Moved ${lead.name} to Voicemail.`);
    await expect(page.locator(`[data-lead-card="${lead.leadId}"]`)).toBeHidden();
    await expectNoHorizontalOverflow(page);

    await page.reload();
    // No waiting for hydration here: the board keeps its column select
    // disabled until it is hydrated, and selectOption waits for it to be enabled.
    await page.locator("#board-column").selectOption("voicemail");
    const moved = page.locator(`section[data-column="voicemail"] [data-lead-card="${lead.leadId}"]`);
    await expect(moved).toBeVisible();
    await moved.getByRole("button", { name: lead.name, exact: true }).click();
    const timeline = page.getByRole("dialog", { name: lead.name }).getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(/moved it from New to\s*Voicemail/);
  });
});

test("the slide-over changes the status, adds a note and keeps both after a reload", async ({ page }, testInfo) => {
  const lead = await createLead(page, { name: uniqueName(testInfo, "Sheet"), status: "new" });
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: lead.name, exact: true }).click();

  const sheet = page.getByRole("dialog", { name: lead.name });
  await expect(page).toHaveURL(new RegExp(`lead=${lead.leadId}`));
  await expectNoHorizontalOverflow(page);
  await sheet.getByRole("combobox", { name: "Status" }).selectOption("requested_more_info");
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Requested more info.`);
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText(/moved it from New to\s*Requested more info/);

  const note = `Wants the case studies before a meeting ${Date.now()}`;
  await sheet.getByLabel("Add a note").fill(note);
  await sheet.getByRole("button", { name: "Add note" }).click();
  await expect(toasts(page)).toContainText(`Added a note to ${lead.name}.`);
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText(note);
  await expect(sheet.getByLabel("Add a note")).toHaveValue("");

  // The table behind the sheet already shows the new status.
  await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="status"]`)).toHaveText(
    "Requested more info",
  );

  // The ?lead= address reopens the same record after a reload.
  await page.reload();
  const reopened = page.getByRole("dialog", { name: lead.name });
  await expect(reopened.getByRole("combobox", { name: "Status" })).toHaveValue("requested_more_info");
  await expect(reopened.getByRole("list", { name: "Timeline" })).toContainText(note);

  await reopened.getByRole("button", { name: "Close" }).click();
  await expect(reopened).toBeHidden();
  await expect(page).not.toHaveURL(/lead=/);
});

test("Undo in the toast puts the status back", async ({ page }, testInfo) => {
  const lead = await createLead(page, { name: uniqueName(testInfo, "Undo"), status: "new" });
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });
  await sheet.getByRole("combobox", { name: "Status" }).selectOption("voicemail");
  // The toast shows above the open slide-over, and its Undo can be clicked.
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Voicemail.`);
  await toasts(page).getByRole("button", { name: "Undo" }).click();
  await expect(toasts(page)).toContainText(`Moved ${lead.name} back to New.`);
  await expect(sheet.getByRole("combobox", { name: "Status" })).toHaveValue("new");
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText(/moved it from Voicemail to\s*New/);
});

test("the command palette finds an organization and opens it", async ({ page, isMobile }, testInfo) => {
  // Digits in the name on purpose: with the 2 of "E2E", "00900" used to be
  // searched as the phone "200900", which is in the seeded 101 INC's
  // (609) 520-0900; 101 INC sorts first, so Enter opened it instead (unit 1.8).
  const lead = await createLead(page, { name: uniqueName(testInfo, "Palette 00900"), status: "new" });
  await page.goto("/today");
  // No waiting for hydration: Search stays unavailable until the workspace is
  // hydrated, and click() waits for it to be enabled.
  await page.getByRole("button", { name: isMobile ? "Search" : "Search or jump to", exact: isMobile }).click();
  const palette = page.getByRole("dialog", { name: "Search" });
  await expect(palette).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await palette.getByRole("combobox", { name: "Search organizations, people and sections" }).fill(lead.name);
  await expect(palette.getByRole("option", { name: new RegExp(lead.name) })).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(palette).toBeHidden();
  await expect(page.getByRole("dialog", { name: lead.name })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`lead=${lead.leadId}`));
});

test("keyboard shortcuts move between sections and list themselves", async ({ page, isMobile }) => {
  test.skip(isMobile, "Phones have no keyboard shortcuts.");
  await page.goto("/today");
  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await page.locator("body").click({ position: { x: 5, y: 600 } });
  await page.keyboard.press("g");
  await page.keyboard.press("o");
  await expect(page).toHaveURL(/\/organizations$/);
  await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();

  await page.keyboard.press("?");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  await page.keyboard.press("/");
  const palette = page.getByRole("dialog", { name: "Search" });
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  // Ctrl/⌘ K opens the palette, and closes it again.
  await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(palette).toBeHidden();
});

test("dark mode stays on after a reload", async ({ page, isMobile }) => {
  await page.goto("/today");
  let account = page.getByRole("region", { name: "Account" });
  if (isMobile) {
    await page.getByRole("button", { name: "Menu" }).click();
    account = page.getByRole("dialog", { name: "Navigation" }).getByRole("region", { name: "Account" });
  }
  // The radios are visually hidden inside their labels; click the label.
  const appearance = account.getByRole("group", { name: "Appearance" });
  await appearance.getByText("Dark", { exact: true }).click();
  await expect(appearance.getByRole("radio", { name: "Dark" })).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(background).toBe("rgb(18, 21, 49)");

  // Back to the system setting so other tests see the default.
  if (isMobile) await page.getByRole("button", { name: "Menu" }).click();
  await appearance.getByText("System", { exact: true }).click();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", "dark");
});

test("a do-not-call lead has no call or email links and is left out of downloads", async ({ page }, testInfo) => {
  const prefix = uniqueName(testInfo, "DNC");
  const blocked = await createLead(page, { name: `${prefix} blocked`, status: "do_not_call" });
  const open = await createLead(page, { name: `${prefix} open`, status: "new" });

  await page.goto(`/organizations?q=${encodeURIComponent(prefix)}`);
  await expect(page.locator(`[data-lead-row="${open.leadId}"]`)).toBeVisible();
  await expect(page.locator(`[data-lead-row="${blocked.leadId}"]`)).toBeVisible();

  await page.getByRole("button", { name: blocked.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: blocked.name });
  await expect(sheet.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(sheet.locator('a[href^="tel:"], [data-click-to-call]')).toHaveCount(0);
  await expect(sheet.locator('a[href^="mailto:"], [data-email-compose]')).toHaveCount(0);
  await expect(page.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call], [data-email-compose]')).toHaveCount(0);
  // Phones mustn't turn the plain-text number into a tap-to-call link either.
  await expect(page.locator('meta[name="format-detection"]')).toHaveAttribute("content", /telephone=no/);

  // Moving it back to another status keeps it do-not-call.
  await sheet.getByRole("combobox", { name: "Status" }).selectOption("interested");
  await expect(toasts(page)).toContainText("It stays do-not-call.");
  await expect(sheet.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(sheet.locator('a[href^="tel:"], [data-click-to-call]')).toHaveCount(0);

  const download = await page.request.get(`/api/leads/export?q=${encodeURIComponent(prefix)}`);
  expect(download.ok()).toBe(true);
  expect(download.headers()["content-type"]).toContain("text/csv");
  expect(download.headers()["x-left-out-do-not-call"]).toBe("1");
  const csv = await download.text();
  expect(csv).toContain(open.name);
  expect(csv).not.toContain(blocked.name);
});

test("a rep sees their own and unassigned leads, not another rep's", async ({ browser }, testInfo) => {
  const prefix = uniqueName(testInfo, "Rep view");
  const rep = await browser.newContext();
  try {
    const page = await rep.newPage();
    // Sehar is an approved rep in the mock data (src/db/seed-data.ts).
    await signInAs(page, "sehar@properlypr.com");
    await expect(page).toHaveURL(/\/today$/);
    const mine = await createLead(page, { name: `${prefix} mine`, repEmail: "sehar@properlypr.com" });
    const open = await createLead(page, { name: `${prefix} open` });
    const theirs = await createLead(page, { name: `${prefix} theirs`, repEmail: "eman@properlypr.com" });

    await page.goto(`/organizations?q=${encodeURIComponent(prefix)}`);
    await expect(page.locator(`[data-lead-row="${mine.leadId}"]`)).toBeVisible();
    await expect(page.locator(`[data-lead-row="${open.leadId}"]`)).toBeVisible();
    await expect(page.locator(`[data-lead-row="${theirs.leadId}"]`)).toHaveCount(0);
    // Reps don't get the Assign menu.
    await page.getByRole("checkbox", { name: `Select ${mine.name}` }).check();
    await expect(page.getByRole("region", { name: "Selected leads" })).toBeVisible();
    await expect(page.locator("#bulk-rep")).toHaveCount(0);

    // Another rep's lead can't be opened by address, and the CSV leaves it out.
    await page.goto(`/organizations?lead=${theirs.leadId}`);
    await expect(page.getByRole("dialog")).toContainText("no longer exists or isn't yours to see");
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveCount(0);
    const csv = await (await page.request.get(`/api/leads/export?q=${encodeURIComponent(prefix)}`)).text();
    expect(csv).toContain(mine.name);
    expect(csv).not.toContain(theirs.name);
  } finally {
    await rep.close();
  }
});

test("the live stream refuses visitors who are not signed in", async ({ browser }) => {
  const anonymous = await browser.newContext();
  try {
    const response = await anonymous.request.get("/api/events");
    expect(response.status()).toBe(401);
    const lead = await anonymous.request.get("/api/search?q=shelter");
    expect(lead.status()).toBe(401);
  } finally {
    await anonymous.close();
  }
});

test("the workspace views fit the screen without sideways scrolling", async ({ page }) => {
  test.setTimeout(120_000);
  for (const path of ["/today", "/organizations", "/organizations?view=board", "/interested"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  }

  // With a filter menu open and with rows selected.
  await page.goto("/organizations");
  const statusFilter = page.getByRole("button", { name: "Status", expanded: false });
  await statusFilter.click();
  await expect(page.getByRole("button", { name: "Status", expanded: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press("Escape");
  await page.getByRole("checkbox", { name: /^Select (?!all)/ }).first().check();
  await expect(page.getByRole("region", { name: "Selected leads" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
