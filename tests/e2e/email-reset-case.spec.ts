import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { resetClock, setClock } from "./helpers/clock";

/**
 * Unit 8.5, check 5A (done rules docs/done/rep-workflow-fixes.md section 5;
 * second-walkthrough-runs.md R01-A): the email-reset case, through the real
 * application, on the fixed clock (src/lib/clock.ts for the server,
 * Playwright's clock for the browsers).
 *
 * Fixture (POST /api/test/email-reset, src/server/email-reset-scenario.ts):
 * fresh reps A and B and a fresh admin (tours off), and A's lead with a stale
 * December 4 cold call ("Cold call 2"), no working email, a 1:37 PM status
 * entry and the email request the engine started at 1:38 PM ET on
 * Thursday, December 31, 2026, due 1:53 PM.
 *
 * At 2:15 PM rep A changes the lead to New (More → New on the lead's panel)
 * and the admin transfers it to B (Organizations → select → Assign rep). At
 * 3:29 PM B sees exactly one blocked email, 96 minutes late, on Today, Sales
 * inbox → Emails due, Organizations and Interested Leads, and the panel's
 * Work and Tasks after a hard refresh; A's queue has lost it; no cold call is
 * offered (not a first call, not Never called).
 *
 * The server's clock is one value for the whole test server, so the
 * walkthrough runs in the desktop project only (the phone project would move
 * the same clock at the same time); the phone layout of the two changed
 * screens is checked inside it at 390 px.
 */

const DEFAULT_TEST_NOW = "2027-01-01T16:50:00.000Z"; // the Working rules' default test clock: Jan 1, 2027, 11:50 AM ET
const AT_215 = "2026-12-31T19:15:00.000Z"; // 2:15 PM ET
const CHECK_329 = "2026-12-31T20:29:00.000Z"; // 3:29 PM ET
const DUE_AT = "2026-12-31T18:53:00.000Z"; // 1:53 PM ET

interface Scenario {
  leadId: string;
  organizationName: string;
  taskId: string;
  dueAt: string;
  repA: { id: string; email: string; name: string };
  repB: { id: string; email: string; name: string };
  admin: { id: string; email: string; name: string };
}

/** A signed-in page for `email` in its own browser context, with the browser's clock fixed at `iso`. */
async function personAt(browser: Browser, email: string, iso: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(iso));
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);
  return page;
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

/** Opens the lead's panel (the slide-over) from Organizations, searched by name. */
async function openPanel(page: Page, name: string) {
  await page.goto(`/organizations?q=${encodeURIComponent(name)}`);
  await waitForLive(page);
  const sheet = page.getByRole("dialog", { name, exact: true });
  await expect(async () => {
    if (!(await sheet.isVisible())) await page.getByRole("button", { name, exact: true }).first().click({ timeout: 2_000 });
    await expect(sheet).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return sheet;
}

test("5A: an email request survives a status change to New and a transfer A → B; at 3:29 PM B has one blocked email, 96 minutes late, everywhere; A has none; no cold call", async ({
  browser,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "The server's test clock is shared: the walkthrough runs once, in the desktop project (390 px checked inside).");
  test.setTimeout(240_000);
  const tag = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const pages: Page[] = [];

  try {
    // The default test clock first; this is a deadline test, so each step below overrides it explicitly.
    await setClock(request, DEFAULT_TEST_NOW);
    const made = await request.post("/api/test/email-reset", { data: { tag } });
    expect(made.ok(), await made.text()).toBe(true);
    const s = (await made.json()) as Scenario;
    expect(s.dueAt).toBe(DUE_AT);
    const name = s.organizationName;

    // --- 2:15 PM: rep A changes the status to New; the admin transfers the lead to B. -------------------
    await setClock(request, AT_215);
    const a = await personAt(browser, s.repA.email, AT_215);
    pages.push(a);
    let sheet = await openPanel(a, name);
    const work = sheet.getByRole("region", { name: "Work" });
    // Before: the request is A's, 22 minutes late; the December 4 cold step is history only.
    await expect(work.locator('[data-work="next-step"]')).toHaveText("Email requested: Send the email within 15 min");
    await expect(work.locator('[data-work="due"]')).toHaveText("Email due 1:53 PM ET · 22 minutes late");
    await expect(work.locator('[data-work="saved-step"]')).toContainText("Cold call 2, dated Dec 4");
    const outcomes = sheet.locator(`[data-outcome-buttons="${s.leadId}"]`);
    await outcomes.locator('[data-outcome="more"]').click();
    await outcomes.locator('[data-outcome="new"]').click();
    await expect(toasts(a)).toContainText("New");
    await expect(sheet.getByRole("region", { name: "Status" })).toContainText("New");
    // The request is still there, still A's, still due 1:53 PM.
    await expect(work.locator('[data-work="next-step"]')).toHaveText("Email requested: Send the email within 15 min");
    await expect(work.locator('[data-work="due"]')).toHaveText("Email due 1:53 PM ET · 22 minutes late");

    const admin = await personAt(browser, s.admin.email, AT_215);
    pages.push(admin);
    await admin.goto(`/organizations?q=${encodeURIComponent(name)}`);
    await waitForLive(admin);
    await admin.getByRole("checkbox", { name: `Select ${name}` }).check();
    await admin.locator("#bulk-rep").selectOption({ label: s.repB.name });
    await admin.getByRole("button", { name: "Assign rep", exact: true }).click();
    await expect(toasts(admin)).toContainText(`to ${s.repB.name}.`);

    // --- 3:29 PM: B's view. -----------------------------------------------------------------------------
    await setClock(request, CHECK_329);
    const b = await personAt(browser, s.repB.email, CHECK_329);
    pages.push(b);

    // Today: one row, under Emails to send, the original deadline, 96 minutes late, blocked for the address.
    await expect(b.locator("[data-today-row]")).toHaveCount(1);
    const todayRow = b.locator(`[data-today-section="emails"] [data-lead-row="${s.leadId}"]`);
    await expect(todayRow).toHaveCount(1);
    await expect(todayRow.locator("[data-today-owed]")).toHaveText("Email requested: Send the email within 15 min");
    await expect(todayRow.locator("[data-today-due]")).toContainText("Due 1:53 PM ET · 96 minutes late");
    await expect(todayRow.locator("[data-today-blocker]")).toHaveText("No working email.");
    await expect(todayRow.getByRole("button", { name: "Add email" })).toBeVisible();
    await expect(b.locator(`[data-today-section="first_calls"] [data-lead-row="${s.leadId}"]`)).toHaveCount(0);
    await expect(b.locator("[data-today-overdue-count]")).toHaveAttribute("data-today-overdue-count", "1");
    // Not listed a second time under Today's tasks (the work row above already shows it).
    await expect(b.locator(`[data-task-id="${s.taskId}"]`)).toHaveCount(0);

    // Sales inbox → Emails due: one row, the request, blocked, Add email, owner B, 96 minutes late.
    await b.goto("/sales-inbox?tab=due");
    await expect(b.locator("[data-due-step]")).toHaveCount(1);
    const dueRow = b.locator(`[data-due-step="${s.taskId}"]`);
    await expect(dueRow).toHaveAttribute("data-due-promise", "request");
    await expect(dueRow).toHaveAttribute("data-due-blocker", "no_email");
    await expect(dueRow).toHaveAttribute("data-due-action", "add_email");
    await expect(dueRow.locator("[data-task-overdue]")).toHaveText("Overdue · 96 minutes late");
    await expect(dueRow.locator("[data-due-owner]")).toHaveText(`Owner: ${s.repB.name}`);
    await expect(dueRow).toContainText("1:53 PM ET");
    await expect(dueRow.getByRole("button", { name: "Add email" })).toBeVisible();

    // Organizations and Interested Leads: the lead, Email due, 1:53 PM ET · 96 minutes late, B's.
    for (const path of ["/organizations", "/interested"]) {
      await b.goto(`${path}?q=${encodeURIComponent(name)}`);
      const row = b.locator(`[data-lead-row="${s.leadId}"]`);
      await expect(row).toHaveCount(1);
      await expect(row.locator(`[data-obligation-due="${DUE_AT}"]`).first()).toHaveText("1:53 PM ET · 96 minutes late");
      await expect(row.locator('[data-lead-state="email_due"]').first()).toBeVisible();
      await expect(row.locator('[data-obligation-kind="email"]').first()).toContainText("Email requested: Send the email within 15 min");
    }

    // The panel (Work and Tasks), then again after a hard refresh.
    sheet = await openPanel(b, name);
    for (let pass = 0; pass < 2; pass++) {
      const bWork = sheet.getByRole("region", { name: "Work" });
      await expect(bWork.locator('[data-work="next-step"]')).toHaveText("Email requested: Send the email within 15 min");
      await expect(bWork.locator('[data-work="due"]')).toHaveText("Email due 1:53 PM ET · 96 minutes late");
      await expect(bWork.locator('[data-work="owner"]')).toHaveText(s.repB.name);
      await expect(bWork.locator('[data-work="blocker"]')).toContainText("No working email yet");
      await expect(bWork.locator("[data-work-add-email]")).toBeVisible();
      await expect(bWork.locator('[data-lead-state="email_due"]')).toBeVisible();
      await expect(bWork.locator('[data-work="saved-step"]')).toContainText("History only");
      const openTasks = sheet.locator('[data-lead-tasks] [data-task-status="open"]');
      await expect(openTasks).toHaveCount(1);
      const task = sheet.locator(`[data-lead-tasks] [data-task-id="${s.taskId}"]`);
      await expect(task.locator("[data-task-title]")).toHaveText("Email requested: Send the email within 15 min");
      await expect(task).toHaveAttribute("data-overdue", "true");
      await expect(task).toContainText("1:53 PM ET");
      await expect(task).toContainText(`For ${s.repB.name}`);
      if (pass === 0) {
        await b.reload();
        await waitForLive(b);
        sheet = b.getByRole("dialog", { name, exact: true });
        if (!(await sheet.isVisible())) sheet = await openPanel(b, name);
      }
    }

    // Phones (done rule all-features.md 3): Emails due and Today fit 390 px with the request on them.
    await b.setViewportSize({ width: 390, height: 844 });
    await b.goto("/sales-inbox?tab=due");
    await expect(b.locator(`[data-due-step="${s.taskId}"] [data-task-overdue]`)).toHaveText("Overdue · 96 minutes late");
    await expectNoHorizontalOverflow(b);
    await b.goto("/today");
    await expect(b.locator(`[data-lead-row="${s.leadId}"] [data-today-due]`)).toContainText("96 minutes late");
    await expectNoHorizontalOverflow(b);

    // --- 3:29 PM: A's queue has lost it. -----------------------------------------------------------------
    await a.clock.setFixedTime(new Date(CHECK_329));
    await a.goto("/today");
    await waitForLive(a);
    await expect(a.locator("[data-today-row]")).toHaveCount(0);
    await expect(a.locator("[data-today-overdue-count]")).toHaveAttribute("data-today-overdue-count", "0");
    await expect(a.locator(`[data-task-id="${s.taskId}"]`)).toHaveCount(0);
    await a.goto("/sales-inbox?tab=due");
    await expect(a.locator("[data-emails-due]")).toBeVisible();
    await expect(a.locator("[data-due-step]")).toHaveCount(0);
    for (const path of ["/organizations", "/interested"]) {
      await a.goto(`${path}?q=${encodeURIComponent(name)}`);
      await expect(a.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(a.locator(`[data-lead-row="${s.leadId}"]`)).toHaveCount(0);
    }

    // --- No cold call: not Never called (so not a first call) in the admin's whole-team views. -----------
    await admin.clock.setFixedTime(new Date(CHECK_329));
    await admin.goto(`/organizations?state=never_called&q=${encodeURIComponent(name)}`);
    await expect(admin.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(admin.locator(`[data-lead-row="${s.leadId}"]`)).toHaveCount(0);
    await admin.goto(`/organizations?state=email_due&q=${encodeURIComponent(name)}`);
    await expect(admin.locator(`[data-lead-row="${s.leadId}"]`)).toHaveCount(1);
    await admin.goto("/today?tasks=everyone");
    await expect(admin.locator(`[data-today-section="first_calls"] [data-lead-row="${s.leadId}"]`)).toHaveCount(0);
    const everyoneRow = admin.locator(`[data-lead-row="${s.leadId}"]`);
    await expect(everyoneRow).toHaveCount(1);
    await expect(everyoneRow.locator("[data-today-owner]")).toHaveText(`Owner: ${s.repB.name}`);
  } finally {
    await resetClock(request);
    for (const page of pages) await page.context().close();
  }
});
