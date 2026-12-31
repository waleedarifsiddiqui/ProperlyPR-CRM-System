import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAsAdmin } from "./helpers/auth";
import { chooseStatus } from "./helpers/status";

/**
 * Hydration of Today and the pipeline board (unit 1.8).
 *
 * The workspace shell (top bar, live signal, the live store) hydrates first
 * and opens the live stream; Today and the board stream in their own Suspense
 * boundaries and can hydrate later. A teammate's change that reaches the live
 * store in that window used to be laid over the page's leads while React was
 * still hydrating them, so the browser rendered different HTML from the
 * server's: React logged a hydration mismatch and threw the server HTML away.
 *
 * These tests open that window on purpose: they hold back the JavaScript of
 * the page's own client component, make a change from another browser, and
 * only then let the page hydrate. The console must stay free of hydration
 * errors, and the change must still show once the page is interactive.
 *
 * The Search buttons (the command palette) are in the shell's HTML before it
 * is hydrated; they stay unavailable until it is, so a tap is never lost.
 */

function uniqueName(testInfo: TestInfo, label: string): string {
  const suffix = Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `E2E ${label} ${testInfo.project.name} ${suffix}`;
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

/** How a development (Turbopack) chunk starts the definition of a module. */
function definesModule(chunk: string, modulePath: string): boolean {
  return chunk.includes(`"[project]/${modulePath} [app-client] (ecmascript)",((`);
}

/**
 * Holds back every client JavaScript chunk that defines `modulePath` until
 * `release()` is called. By default not one that also defines the live store,
 * so the shell can hydrate and open the stream; `holdShell` holds that too.
 */
async function holdClientModule(page: Page, modulePath: string, { holdShell = false } = {}) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  await page.route(/\/_next\/static\/chunks\/.*\.js(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    if (definesModule(body, modulePath) && (holdShell || !definesModule(body, "src/components/workspace/live.tsx"))) {
      held++;
      await gate;
    }
    await route.fulfill({ response, body });
  });
  return {
    release: async () => {
      release();
      await page.unrouteAll({ behavior: "wait" });
    },
    held: () => held,
  };
}

async function createLead(page: Page, body: Record<string, unknown>) {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { leadId: string; organizationId: string; name: string };
}

/** A teammate in another browser moves the lead to Interested from its slide-over. */
async function teammateMovesToInterested(other: BrowserContext, lead: { leadId: string; name: string }) {
  const page = await other.newPage();
  await signInAsAdmin(page);
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}&lead=${lead.leadId}`);
  const sheet = page.getByRole("dialog", { name: lead.name });
  await chooseStatus(sheet, "interested");
  await expect(page.getByRole("region", { name: "Notifications" })).toContainText(`Moved ${lead.name} to Interested.`);
}

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

test("Today hydrates without a mismatch when a teammate's change arrives first", async ({ page, browser }, testInfo) => {
  // Agreed for 12:05 AM today, so it is at the top of Today's day rail.
  const lead = await createLead(page, { name: uniqueName(testInfo, "Hydrate today"), status: "new", agreedTodayAt: "00:05" });
  const errors = hydrationMessages(page);
  const hold = await holdClientModule(page, "src/components/today/today-view.tsx");

  await page.goto("/today", { waitUntil: "commit" });
  // The shell is interactive and its live stream is open; Today is not hydrated yet.
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await expect(page.getByRole("button", { name: lead.name }).first()).toBeAttached();
  expect(hold.held(), "Today's client code was held back").toBeGreaterThan(0);

  const other = await browser.newContext();
  try {
    await teammateMovesToInterested(other, lead);
    // The event reaches this tab's live store before Today hydrates.
    await expect(page.locator('[data-live-state="live"]').first()).toContainText("Updated");
  } finally {
    await other.close();
  }

  await hold.release();
  // Once hydrated, Today shows the teammate's change without a reload.
  const rail = page.getByRole("list", { name: "Agreed times today" });
  await expect(rail.getByRole("button", { name: lead.name })).toContainText("Interested");
  await page.waitForTimeout(500);
  expect(errors, errors.join("\n\n")).toEqual([]);
  await expectNoHorizontalOverflow(page);
});

test("the board hydrates without a mismatch when a teammate's change arrives first", async ({ page, browser }, testInfo) => {
  const lead = await createLead(page, { name: uniqueName(testInfo, "Hydrate board"), status: "new" });
  const errors = hydrationMessages(page);
  const hold = await holdClientModule(page, "src/components/leads/pipeline-board.tsx");

  await page.goto(`/organizations?view=board&q=${encodeURIComponent(lead.name)}`, { waitUntil: "commit" });
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await expect(page.locator(`section[data-column="new"] [data-lead-card="${lead.leadId}"]`)).toBeAttached();
  expect(hold.held(), "the board's client code was held back").toBeGreaterThan(0);

  const other = await browser.newContext();
  try {
    await teammateMovesToInterested(other, lead);
    await expect(page.locator('[data-live-state="live"]').first()).toContainText("Updated");
  } finally {
    await other.close();
  }

  await hold.release();
  await expect(page.locator(`section[data-column="interested"] [data-lead-card="${lead.leadId}"]`)).toBeAttached();
  await expect(page.locator(`section[data-column="new"] [data-lead-card="${lead.leadId}"]`)).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(errors, errors.join("\n\n")).toEqual([]);
  await expectNoHorizontalOverflow(page);
});

test("Search can't be tapped before the workspace is hydrated, and works once it is", async ({ page, isMobile }) => {
  // The server's HTML: both Search buttons are there, unavailable.
  const html = await (await page.request.get("/today")).text();
  const buttons = html.match(/<button[^>]*(aria-label="Search"|aria-keyshortcuts="Control\+K Meta\+K \/")[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(2);
  for (const button of buttons) expect(button).toMatch(/\sdisabled=""/);

  // Held back before hydration, the button is visible but can't be used yet.
  const hold = await holdClientModule(page, "src/components/workspace/workspace-provider.tsx", { holdShell: true });
  await page.goto("/today", { waitUntil: "commit" });
  const search = page.getByRole("button", { name: isMobile ? "Search" : "Search or jump to", exact: isMobile });
  await expect(search).toBeVisible();
  await expect(search).toBeDisabled();
  await expect.poll(() => hold.held(), { message: "the workspace's client code was held back" }).toBeGreaterThan(0);
  await expect(search).toBeDisabled();
  await hold.release();
  await search.click();
  await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
});

test("Today and the board load with no hydration errors in the console", async ({ page }) => {
  const errors = hydrationMessages(page);
  for (const path of ["/today", "/organizations?view=board"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  }
  await page.waitForTimeout(500);
  expect(errors, errors.join("\n\n")).toEqual([]);
});
