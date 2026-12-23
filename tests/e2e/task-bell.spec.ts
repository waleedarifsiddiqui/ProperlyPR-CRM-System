import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { nextKarachiMidnight } from "../../src/lib/task-summary";
import { formatPkt } from "../../src/lib/tasks";
import { KARACHI } from "../../src/lib/time";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Tasks and reminders, part 2 (unit 3.1b, done rules docs/done/tasks.md 2's
 * Today half, 5 and 7), on a phone and on a desktop, with the browser in
 * Karachi where the reps are:
 *
 * - rule 2: a rep's open tasks on Today, overdue first and marked "Overdue"
 *   with how long, due times in PKT; completing one takes the row away at once;
 * - rule 4 (respected): a task on a do-not-call lead says why it has no Call
 *   or Email; a task on a lead in Trash is marked "In Trash";
 * - rule 5: the bell's number (overdue + due today + new) on first paint,
 *   live when an admin gives the rep a task and when a task is completed, the
 *   panel's lists, the number dropping once the panel was looked at, and the
 *   same number on a phone and a desktop at once; readable at 320 px;
 * - admins: "Everyone's tasks", grouped by owner;
 * - all-features rule 3: no sideways scrolling; no hydration warnings.
 */

test.use({ timezoneId: KARACHI });

type Fixture = { leadId: string; organizationId: string; name: string };

const PHONE = { width: 412, height: 839 };
const DESKTOP = { width: 1366, height: 900 };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Bell ${label} ${testInfo.project.name} ${letters()}`;
}

async function createLead(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function createRep(page: Page, email: string, name: string) {
  const response = await page.request.post("/api/test/users", { data: { email, name, role: "rep", status: "approved" } });
  expect(response.ok()).toBe(true);
}

/** Console errors and warnings about hydration. */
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

async function signedInPage(browser: Browser, email: string, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ timezoneId: KARACHI, viewport, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 });
  const page = await context.newPage();
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);
  return { context, page };
}

/** The bell this layout shows (the phone header's or the desktop top bar's). */
function bell(page: Page): Locator {
  return page.locator("[data-bell]:visible");
}

function bellCount(page: Page): Locator {
  return bell(page).locator("[data-bell-count]");
}

function tasksSection(page: Page): Locator {
  return page.locator("section[data-today-tasks]");
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

test("a rep's open tasks on Today (overdue first) and the bell, live on a phone and a desktop", async ({ page, browser }, testInfo) => {
  const now = Date.now();
  const toMidnight = nextKarachiMidnight(new Date(now)).getTime() - now;
  test.skip(toMidnight < 10 * 60_000, "too close to Karachi midnight for a task due later today");

  await signInAsAdmin(page);
  const repEmail = `bellrep${testInfo.project.name}${letters(6)}@properlypr.com`;
  // The test sign-in names people after their address.
  const repName = repEmail.split("@")[0];
  await createRep(page, repEmail, repName);

  const overdueAt = new Date(now - 2 * 3_600_000 - 5 * 60_000);
  const todayAt = new Date(now + Math.min(60 * 60_000, Math.floor(toMidnight / 2)));
  const laterAt = new Date(now + 3 * 86_400_000);
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Main"),
    repEmail,
    address: "500 Main St, Houston, TX 77002",
    tasks: [
      { type: "follow_up", dueAt: overdueAt.toISOString(), ownerEmail: repEmail },
      { type: "call_back", dueAt: todayAt.toISOString(), ownerEmail: repEmail },
      { type: "send_info", dueAt: laterAt.toISOString(), ownerEmail: repEmail },
    ],
  });
  const dnc = await createLead(page, {
    name: uniqueName(testInfo, "Dnc"),
    repEmail,
    doNotCall: true,
    tasks: [{ type: "custom", title: "Send the thank-you card", dueAt: new Date(now + 2 * 86_400_000).toISOString(), ownerEmail: repEmail }],
  });

  const rep = await signedInPage(browser, repEmail, testInfo.project.name === "phone" ? PHONE : DESKTOP);
  const hydration = hydrationMessages(rep.page);
  try {
    await rep.page.reload();
    const section = tasksSection(rep.page);
    await expect(section.getByRole("heading", { name: "Your tasks" })).toBeVisible();

    // Rule 2: overdue first, marked, with how long; then due today; then the next 7 days.
    await expect(section.locator("[data-task-title]")).toHaveText(["Follow up", "Call back", "Send the thank-you card", "Send info"]);
    const overdueRow = section.locator('[data-task-group="overdue"] li');
    await expect(overdueRow).toHaveCount(1);
    await expect(overdueRow).toHaveAttribute("data-overdue", "true");
    await expect(overdueRow.locator("[data-task-overdue]")).toHaveText("Overdue · 2 h");
    // Rule 7: PKT first, then the lead's own time.
    await expect(overdueRow.locator('[data-zone-time="pkt"]')).toHaveText(formatPkt(overdueAt));
    await expect(overdueRow.locator('[data-zone-time="lead"]')).toContainText("CT for the lead");
    await expect(overdueRow.locator("[data-task-lead]")).toHaveText(lead.name);
    await expect(section.locator('[data-task-group="today"] [data-task-title]')).toHaveText(["Call back"]);
    await expect(section.locator('[data-task-group="today"] [data-task-overdue]')).toHaveCount(0);

    // Rule 4: the do-not-call lead's task is shown, says why, and has no Call or Email.
    const dncRow = section.locator("li").filter({ hasText: dnc.name });
    await expect(dncRow.locator("[data-task-blocked]")).toHaveText("Do not call: no call or email from this task.");
    await expect(dncRow.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call], [data-email-compose]')).toHaveCount(0);
    await expect(dncRow.getByRole("button", { name: "Complete" })).toBeVisible();

    // The organization's name opens the slide-over.
    await overdueRow.locator("[data-task-lead]").click();
    await expect(rep.page.getByRole("dialog", { name: lead.name })).toBeVisible();
    await rep.page.keyboard.press("Escape");
    await expect(rep.page.getByRole("dialog", { name: lead.name })).toHaveCount(0);

    // Rule 5: overdue + due today on the bell, right after the page loads.
    await expect(bellCount(rep.page)).toHaveText("2");
    await expectNoHorizontalOverflow(rep.page);

    // An admin gives the rep a task: the bell counts it at once, without a reload.
    await page.goto(`/organizations/${lead.organizationId}`);
    await page.locator("[data-new-task]").click();
    const form = page.getByRole("region", { name: "Tasks", exact: true }).getByRole("form", { name: "New task" });
    await form.getByLabel("Task", { exact: true }).selectOption("custom");
    await form.getByLabel("Title").fill("Prepare the proposal");
    await form.getByRole("button", { name: "Next week" }).click();
    await form.getByLabel("For", { exact: true }).selectOption({ label: repName });
    await form.getByRole("button", { name: "Save task" }).click();
    await expect(toasts(page)).toContainText("Added the task Prepare the proposal");
    await expect(bellCount(rep.page)).toHaveText("3");

    // Opening the bell: the three lists, and the new task no longer counts once looked at.
    await bell(rep.page).click();
    const panel = rep.page.locator("dialog[data-bell-panel][open]");
    await expect(panel.getByRole("heading", { name: "Notifications" })).toBeVisible();
    await expect(panel.locator('[data-bell-section="assigned"]')).toContainText("Prepare the proposal");
    await expect(panel.locator('[data-bell-section="assigned"]')).toContainText("Assigned to you (1)");
    await expect(panel.locator('[data-bell-section="overdue"] [data-bell-item]')).toHaveCount(1);
    await expect(panel.locator('[data-bell-section="overdue"]')).toContainText("Follow up");
    await expect(panel.locator('[data-bell-section="today"]')).toContainText("Call back");
    await expect(bellCount(rep.page)).toHaveText("2");
    await expectNoHorizontalOverflow(rep.page);
    await panel.getByRole("button", { name: "Close" }).click();
    await expect(panel).toHaveCount(0);
    await bell(rep.page).click();
    await expect(panel.locator('[data-bell-section="assigned"]')).toHaveCount(0);
    // A row opens its lead.
    await panel.locator('[data-bell-section="overdue"] [data-bell-item] button').click();
    await expect(panel).toHaveCount(0);
    await expect(rep.page.getByRole("dialog", { name: lead.name })).toBeVisible();
    await rep.page.keyboard.press("Escape");

    // The same person on the other form factor sees the same number.
    const other = await signedInPage(browser, repEmail, testInfo.project.name === "phone" ? DESKTOP : PHONE);
    try {
      await expect(bellCount(other.page)).toHaveText("2");

      // Completing from Today: the row goes at once, and both badges drop without a reload.
      await section.locator('[data-task-group="overdue"] li').getByRole("button", { name: "Complete" }).click();
      await expect(section.locator('[data-task-group="overdue"]')).toHaveCount(0);
      await expect(toasts(rep.page)).toContainText("Completed: Follow up.");
      await expect(bellCount(rep.page)).toHaveText("1");
      await expect(bellCount(other.page)).toHaveText("1");
      await expect(section.locator("[data-task-title]")).toHaveText(["Call back", "Send the thank-you card", "Send info", "Prepare the proposal"]);

      // And from the other screen: nothing left on either bell.
      await tasksSection(other.page).locator('[data-task-group="today"] li').getByRole("button", { name: "Complete" }).click();
      await expect(bellCount(other.page)).toHaveCount(0);
      await expect(bellCount(rep.page)).toHaveCount(0);
      await expect(section.locator('[data-task-group="today"]')).toHaveCount(0);
    } finally {
      await other.context.close();
    }

    // Readable on the narrowest phone: nothing scrolls sideways, the bell sits inside the screen.
    if (testInfo.project.name === "phone") {
      await rep.page.setViewportSize({ width: 320, height: 640 });
      await expectNoHorizontalOverflow(rep.page);
      const box = await bell(rep.page).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    }
    expect(hydration).toEqual([]);
  } finally {
    await rep.context.close();
  }
});

test("an admin lists everyone's open tasks by owner; a task on a lead in Trash is marked and offers no call", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const repEmail = `bellowner${testInfo.project.name}${letters(6)}@properlypr.com`;
  const repName = repEmail.split("@")[0];
  await createRep(page, repEmail, repName);
  const soon = new Date(Date.now() + 86_400_000).toISOString();
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Owned"),
    repEmail,
    tasks: [{ type: "custom", title: "Rep's own check", dueAt: soon, ownerEmail: repEmail }],
  });
  const trashed = await createLead(page, {
    name: uniqueName(testInfo, "Trashed"),
    repEmail,
    deleted: true,
    tasks: [{ type: "follow_up", dueAt: soon, ownerEmail: repEmail }],
  });

  await page.goto("/today");
  const section = tasksSection(page);
  await expect(section.getByRole("heading", { name: "Your tasks" })).toBeVisible();
  await expect(section).not.toContainText(lead.name);
  await section.getByRole("link", { name: "Everyone's tasks" }).click();
  await expect(page).toHaveURL(/\/today\?tasks=everyone$/);
  await expect(section.getByRole("heading", { name: "Everyone's tasks" })).toBeVisible();
  const group = section.getByRole("region", { name: `Tasks for ${repName}` });
  await expect(group.getByRole("heading", { name: repName })).toBeVisible();
  await expect(group.locator("li").filter({ hasText: lead.name })).toContainText("Rep's own check");
  const inTrash = group.locator("li").filter({ hasText: trashed.name });
  await expect(inTrash.locator("[data-task-in-trash]")).toHaveText("In Trash");
  await expect(inTrash.locator("[data-task-blocked]")).toHaveText("In Trash: no call or email from this task.");
  await expect(inTrash.locator("button[data-task-lead]")).toHaveCount(0);
  await expect(inTrash.getByRole("button", { name: "Complete" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await section.getByRole("link", { name: "Mine" }).click();
  await expect(page).toHaveURL(/\/today$/);
  await expect(section.getByRole("heading", { name: "Your tasks" })).toBeVisible();
});
