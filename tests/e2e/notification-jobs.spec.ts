import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { addDays, easternDate, KARACHI } from "../../src/lib/time";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";

/**
 * Notifications, part 2 (unit 3.2b, done rules docs/done/notifications.md
 * 1(c), 5 and 9), on a phone and on a desktop, with the browser in Karachi:
 *
 * - 1(c): a lead of the rep's past its due date: the past-due job tells the
 *   rep live, once, "Past its due date", opening the lead;
 * - 9(a): a follow-up step reaches its due time; the step-due job runs (the
 *   e2e server has no timer: POST /api/test/jobs) and the rep's bell counts
 *   it live, without a reload; the row names the step and the lead and opens
 *   the lead;
 * - 9(b): the admin digest (run as Run now would) gives an admin a line for a
 *   rep with an overdue step, "<rep> has 1 overdue follow-up", which opens
 *   Today filtered to that rep;
 * - Settings: the four jobs on the Scheduled jobs card with Run now, and the
 *   Daily digest time saved;
 * - all-features rule 3: no sideways scrolling, at 320 px too on the phone.
 */

test.use({ timezoneId: KARACHI });

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function createUser(page: Page, testInfo: TestInfo, label: string, role: "rep" | "admin" = "rep"): Promise<{ email: string; name: string }> {
  // The test sign-in names people after their address, so the name is the address's first part.
  const name = `njob${label}${testInfo.project.name}${letters(6)}`;
  const email = `${name}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, name, role, status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return { email, name };
}

async function createLead(page: Page, body: Record<string, unknown>) {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as { leadId: string; organizationId: string; name: string };
}

async function runJob(request: APIRequestContext, data: { name: string; trigger?: "manual"; resetDigestDay?: boolean }) {
  const response = await request.post("/api/test/jobs", { data });
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ ran: true, ok: true });
}

function bell(page: Page): Locator {
  return page.locator("[data-bell]:visible");
}

function bellCount(page: Page): Locator {
  return bell(page).locator("[data-bell-count]");
}

function notificationsSection(page: Page): Locator {
  return page.locator("dialog[data-bell-panel][open]").locator('[data-bell-section="notifications"]');
}

function toasts(page: Page): Locator {
  return page.locator('section[aria-label="Notifications"][aria-live]');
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

const PKT_TIME = /[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} (AM|PM) PKT$/;

test("a follow-up step reaching its due time rings the rep's bell live, naming the step and the lead, and opens the lead", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const rep = await createUser(page, testInfo, "step");
  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await waitForLive(page);
  await expect(bellCount(page)).toHaveCount(0);
  await markNoReload(page);

  // The nurture track's 30-day check-in, due now (as the engine leaves it weeks after the outcome).
  const lead = await createLead(page, {
    name: `Step due ${testInfo.project.name} ${letters()}`,
    repEmail: rep.email,
    status: "nurture",
    followUp: { kind: "nurture", step: 0 },
  });
  await runJob(page.request, { name: "notifications.step_due" });

  // The notification and the step itself (overdue now) on the bell, without a reload.
  await expect(bellCount(page)).toHaveText("2", { timeout: 15_000 });
  expect(await wasNotReloaded(page), "the rep's page was reloaded").toBe(true);
  await bell(page).click();
  const row = notificationsSection(page).locator('li[data-notification-kind="step_due"]');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-read", "false");
  await expect(row).toContainText("Follow-up due: Call and email after 30 days");
  await expect(row).toContainText(lead.name);
  await expect(row.locator("[data-notification-byline]")).toHaveText(new RegExp(`^${PKT_TIME.source}`));
  await expectNoHorizontalOverflow(page);

  // A second run doesn't announce it again.
  await runJob(page.request, { name: "notifications.step_due" });
  await expect(row).toHaveCount(1);

  await row.getByRole("button", { name: /Open the lead\.$/ }).click();
  await expect(page.getByRole("dialog", { name: lead.name })).toBeVisible();
  await expect(bellCount(page)).toHaveText("1");
  if (testInfo.project.name === "phone") {
    await page.setViewportSize({ width: 320, height: 640 });
    await expectNoHorizontalOverflow(page);
  }
});

test("a lead past its due date tells its rep once, live, and the row opens the lead", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const rep = await createUser(page, testInfo, "due");
  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await waitForLive(page);
  await expect(bellCount(page)).toHaveCount(0);
  await markNoReload(page);

  // Due yesterday (Eastern): in the Overdue filter, as after the midnight rollover.
  const yesterday = addDays(easternDate(new Date()), -1);
  const lead = await createLead(page, { name: `Past due ${testInfo.project.name} ${letters()}`, repEmail: rep.email, dueDate: yesterday });
  await runJob(page.request, { name: "notifications.lead_overdue" });

  await expect(bellCount(page)).toHaveText("1", { timeout: 15_000 });
  expect(await wasNotReloaded(page), "the rep's page was reloaded").toBe(true);
  await bell(page).click();
  const row = notificationsSection(page).locator('li[data-notification-kind="lead_overdue"]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Past its due date");
  await expect(row).toContainText(lead.name);
  await expect(row.locator("[data-notification-byline]")).toHaveText(new RegExp(`^Was due [A-Z][a-z]{2} \\d{1,2} · ${PKT_TIME.source}`));
  await expectNoHorizontalOverflow(page);

  // Once per lead: another run adds nothing.
  await runJob(page.request, { name: "notifications.lead_overdue" });
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: /Open the lead\.$/ }).click();
  await expect(page.getByRole("dialog", { name: lead.name })).toBeVisible();
  await expect(bellCount(page)).toHaveCount(0);
});

test("the admin digest: a line for a rep with overdue follow-ups opens Today filtered to that rep", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const admin = await createUser(page, testInfo, "boss", "admin");
  const rep = await createUser(page, testInfo, "late");
  const lead = await createLead(page, {
    name: `Digest ${testInfo.project.name} ${letters()}`,
    repEmail: rep.email,
    status: "nurture",
    followUp: { kind: "nurture", step: 0, dueAt: new Date(Date.now() - 3 * 3_600_000).toISOString() },
  });
  // Another rep's task, which the filtered list leaves out.
  const other = await createUser(page, testInfo, "other");
  const otherLead = await createLead(page, {
    name: `Digest other ${testInfo.project.name} ${letters()}`,
    repEmail: other.email,
    tasks: [{ type: "call_back", ownerEmail: other.email }],
  });

  await signInAs(page, admin.email);
  await expect(page).toHaveURL(/\/today$/);
  await waitForLive(page);
  await markNoReload(page);
  // As Run now would, on a day whose digest may have gone in another test already.
  await runJob(page.request, { name: "notifications.overdue_digest", trigger: "manual", resetDigestDay: true });

  await expect(bellCount(page)).toBeVisible({ timeout: 15_000 });
  expect(await wasNotReloaded(page), "the admin's page was reloaded").toBe(true);
  await bell(page).click();
  const row = notificationsSection(page).locator('li[data-notification-kind="overdue_digest"]', { hasText: `${rep.name} has 1 overdue follow-up` });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(`${rep.name}'s tasks on Today`);
  await expect(row.locator("[data-notification-byline]")).toHaveText(new RegExp(`^Daily digest · ${PKT_TIME.source}`));
  await expectNoHorizontalOverflow(page);
  await row.getByRole("link", { name: /Open it on Today\.$/ }).click();

  await expect(page).toHaveURL(new RegExp(`/today\\?tasks=everyone&owner=`));
  const section = page.locator("section[data-today-tasks]");
  await expect(section.getByRole("heading", { name: `${rep.name}'s tasks` })).toBeVisible();
  await expect(section).toContainText(lead.name);
  await expect(section).toContainText("Nurture: Call and email after 30 days");
  await expect(section).not.toContainText(otherLead.name);
  await expect(section.getByRole("link", { name: "Everyone's tasks" })).not.toHaveAttribute("aria-current", "page");
  await expectNoHorizontalOverflow(page);
  if (testInfo.project.name === "phone") {
    await page.setViewportSize({ width: 320, height: 640 });
    await expectNoHorizontalOverflow(page);
  }
  // "Everyone's tasks" clears the filter.
  await section.getByRole("link", { name: "Everyone's tasks" }).click();
  await expect(page).toHaveURL(/\/today\?tasks=everyone$/);
  await expect(section.getByRole("heading", { name: "Everyone's tasks" })).toBeVisible();
});

test("Settings: the four notification jobs with Run now, and the Daily digest time", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const admin = await createUser(page, testInfo, "settings", "admin");
  await signInAs(page, admin.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();

  const card = page.locator("[data-scheduled-jobs]");
  for (const [name, label] of [
    ["notifications.lead_overdue", "Tell reps about leads past their due date"],
    ["notifications.step_due", "Tell reps when a follow-up step is due"],
    ["notifications.overdue_digest", "Send admins the daily digest of overdue follow-ups"],
    ["notifications.cleanup", "Delete read notifications after 30 days"],
  ]) {
    const job = card.locator(`li[data-job="${name}"]`);
    await expect(job).toContainText(label);
    await expect(job.getByRole("button", { name: "Run now" })).toBeVisible();
  }
  const cleanup = card.locator('li[data-job="notifications.cleanup"]');
  await expect(async () => {
    await cleanup.getByRole("button", { name: "Run now" }).click({ timeout: 2_000 });
    await expect(toasts(page)).toContainText("Delete read notifications after 30 days:", { timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  await expect(cleanup.locator("[data-job-last-run]")).toContainText("with Run now");
  await expect(cleanup.locator("[data-job-last-run]")).toContainText("older than 30 days.");

  const digest = page.locator("section[data-notification-digest]");
  await expect(digest.getByRole("heading", { name: "Daily digest" })).toBeVisible();
  const time = digest.getByLabel("Time (ET)");
  await expect(time).toHaveValue(/^\d{2}:\d{2}$/);
  await expect(digest.locator("[data-pkt-preview]")).toHaveText(/^\d{1,2}:\d{2} (AM|PM) PKT today$/);
  await expectNoHorizontalOverflow(page);
  // Saving it is one shared setting: done once (desktop), so the phone run can't change it in between.
  if (testInfo.project.name === "desktop") {
    // The card's controls are unavailable until it has hydrated.
    await expect(time).toBeEnabled();
    await time.fill("09:30");
    // 9:30 AM Eastern is 7:30 PM in Karachi in winter, 6:30 PM in summer.
    await expect(digest.locator("[data-pkt-preview]")).toHaveText(/^(7|6):30 PM PKT today$/);
    await digest.getByRole("button", { name: "Save time" }).click();
    await expect(toasts(page)).toContainText("Daily digest time saved: 9:30 AM ET.");
    await page.reload();
    const again = page.locator("section[data-notification-digest]");
    await expect(again.getByLabel("Time (ET)")).toHaveValue("09:30");
    // Back to the default for the other tests, once the reloaded card has hydrated.
    await expect(again.getByLabel("Time (ET)")).toBeEnabled();
    await again.getByLabel("Time (ET)").fill("09:00");
    await expect(again.locator("[data-pkt-preview]")).toHaveText(/^(7|6):00 PM PKT today$/);
    await again.getByRole("button", { name: "Save time" }).click();
    await expect(toasts(page)).toContainText("Daily digest time saved: 9:00 AM ET.");
  }
  if (testInfo.project.name === "phone") {
    await page.setViewportSize({ width: 320, height: 640 });
    await expectNoHorizontalOverflow(page);
  }
});
