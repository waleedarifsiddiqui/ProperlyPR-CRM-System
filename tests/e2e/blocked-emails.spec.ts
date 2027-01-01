import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { fakeGoogleState } from "./helpers/shared-mailbox";

/**
 * Unit 8.3 (docs/done/rep-workflow-fixes.md section 3): a blocked email gets
 * one accurate explanation and action, in the browser, on a phone and a
 * desktop, as an ordinary rep, against the fakes (no Gmail or Calendar).
 *
 * - 3A, the rep walkthrough: a missed-meeting follow-up email due 5:27 AM ET,
 *   a published-only address, Email allowed = No. Today, Sales inbox → Emails
 *   due, the lead panel and its task, after a reload, each lead with the
 *   permission block and present the same blockers and resolution; the task's
 *   note no longer says "Use Write email". Confirming the published address
 *   leaves Email allowed No and the email blocked. Zero outbound requests.
 * - 3B, a repair in the browser: a permitted request with no working email
 *   offers Add email; once added, the address blocker is gone and the row
 *   offers Write email (or, with the shared mailbox not connected, says so);
 *   the owner and the original deadline are unchanged.
 * - 3C, a stale tab: an admin records Email allowed = No in another session;
 *   the rep's reloaded Emails due and panel lead with the permission and
 *   offer no send.
 *
 * The default test clock (Working rules) is January 1, 2027, 11:50 AM ET in
 * the browser; the fixture's times are fixed instants on that day.
 */

const NOW = new Date("2027-01-01T16:50:00Z");
const DUE_527 = "2027-01-01T10:27:00.000Z";

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function makeRep(page: Page, testInfo: TestInfo): Promise<string> {
  const email = `blocked.${testInfo.project.name[0]}${letters(6)}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } })).ok()).toBe(true);
  return email;
}

type Fixture = { leadId: string; organizationId: string; taskId: string; name: string };

async function blockedFixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures/blocked-email", { data: body });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as Fixture;
}

/**
 * The first-run tour card (unit 3.35) shows on each screen for a new person: skip it when it appears (only
 * that screen's tour is marked seen, so the shared e2e admin's other tours are left as they are).
 */
async function dismissTours(page: Page) {
  await page.addLocatorHandler(
    page.getByRole("button", { name: "Skip tour" }),
    async (button) => {
      // Behind an open dialog the card can't be clicked; it closes with the dialog, so don't wait for it.
      await button.click({ timeout: 2_000 }).catch(() => {});
    },
    { noWaitAfter: true },
  );
}

/** Signs in and skips Today's first-run tour (it would cover the screen). */
async function signIn(page: Page, email: string) {
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);
  await page
    .getByRole("button", { name: "Skip tour" })
    .click({ timeout: 10_000 })
    .catch(() => {});
}

/** `page.goto`, once more if a client-side navigation the page was still making (closing the slide-over) aborted it. */
async function go(page: Page, url: string) {
  try {
    await page.goto(url);
  } catch (error) {
    if (!String(error).includes("ERR_ABORTED")) throw error;
    await page.goto(url);
  }
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** What a notice says: each blocker's code, words and correction, in order. */
async function readNotice(notice: Locator) {
  await expect(notice).toBeVisible();
  // The sender and calendar join the lead's own blockers once the tab has read them (GET /api/email-system).
  await expect(notice).toHaveAttribute("data-email-system", "read");
  const items = notice.locator("[data-email-blocker]");
  const count = await items.count();
  const out: { code: string | null; rank: string | null; text: string; fix: string | null }[] = [];
  for (let i = 0; i < count; i++) {
    const item = items.nth(i);
    const fix = item.locator("[data-email-fix], [data-add-email]");
    out.push({
      code: await item.getAttribute("data-email-blocker"),
      rank: await item.getAttribute("data-email-blocker-rank"),
      text: ((await item.locator("p").first().textContent()) ?? "").replace(/\s+/g, " ").trim(),
      fix: (await fix.count()) ? ((await fix.first().textContent()) ?? "").trim() : null,
    });
  }
  return { primary: await notice.getAttribute("data-email-block"), action: await notice.getAttribute("data-email-action"), blockers: out };
}

function dueRow(page: Page, taskId: string): Locator {
  return page.locator(`li[data-due-step="${taskId}"]`);
}

async function openPanelFromToday(page: Page, fixture: Fixture): Promise<Locator> {
  await page.locator(`[data-today-row="task:${fixture.taskId}"]`).getByRole("button", { name: fixture.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: fixture.name, exact: true });
  await expect(sheet).toBeVisible();
  return sheet;
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await dismissTours(page);
});

test("3A: the permission block leads on Today, Emails due, the panel and its task, after a reload; confirming the address keeps it No; nothing is sent", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const rep = await makeRep(page, testInfo);
  const fixture = await blockedFixture(page, {
    name: `Blocked 3A ${letters(6)} Food Bank`,
    repEmail: rep,
    kind: "missed_meeting",
    step: 1,
    dueAt: DUE_527,
    emailAllowed: "no",
    email: null,
    publishedEmail: `info.${letters(5)}@fictional-food-bank.org`,
  });
  const sentBefore = (await fakeGoogleState(page.request)).sent.length;
  await signIn(page, rep);

  const read = async () => {
    // Today.
    await go(page, "/today");
    await waitForLive(page);
    const todayRow = page.locator(`[data-today-row="task:${fixture.taskId}"]`);
    await expect(todayRow.locator("[data-email-block]")).toHaveAttribute("data-email-block", "email_not_allowed");
    const today = await readNotice(todayRow.locator("[data-email-block]"));
    // No send control on the row while it is blocked.
    await expect(todayRow.getByRole("button", { name: "Write email" })).toHaveCount(0);
    await expect(todayRow.locator("[data-today-due]")).toContainText("5:27 AM");
    await expectNoHorizontalOverflow(page);

    // The lead panel: Work, and the step in its Tasks.
    const sheet = await openPanelFromToday(page, fixture);
    const work = await readNotice(sheet.locator('[data-work="blocker"] [data-email-block]'));
    const taskItem = sheet.locator(`[data-task-id="${fixture.taskId}"]`);
    const task = await readNotice(taskItem.locator("[data-email-block]"));
    await expect(taskItem.locator("[data-task-note]")).not.toContainText("Write email");
    await expect(taskItem.locator("[data-task-note]")).toContainText("It can't go from here yet: see why below.");
    await expect(taskItem.getByRole("button", { name: "Write email" })).toHaveCount(0);
    await expect(sheet.locator('[data-work="owner"]')).not.toHaveText("");
    await expect(sheet.locator('[data-work="due"]')).toContainText("5:27 AM");
    await expectNoHorizontalOverflow(page);
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toHaveCount(0);

    // Sales inbox → Emails due.
    await go(page, "/sales-inbox?tab=due");
    await waitForLive(page);
    const row = dueRow(page, fixture.taskId);
    const due = await readNotice(row.locator("[data-email-block]"));
    await expect(row.locator("[data-due-next]")).toHaveCount(0);
    await expect(row.locator("[data-due-owner]")).toContainText("Owner:");
    await expectNoHorizontalOverflow(page);
    return { today, work, task, due };
  };

  // Once, then again after a reload (the persisted state).
  for (const pass of [1, 2]) {
    const { today, work, task, due } = await read();
    for (const [surface, notice] of Object.entries({ today, work, task })) {
      expect(notice, `${surface} (pass ${pass})`).toEqual(due);
    }
    expect(due.primary).toBe("email_not_allowed");
    expect(due.action).toBe("none");
    expect(due.blockers[0]).toMatchObject({
      code: "email_not_allowed",
      rank: "primary",
      fix: "Review Email allowed",
      text: expect.stringMatching(/^Email allowed is No on this lead, so the email can't go\. Only the lead's rep or an admin can change it/),
    });
    expect(due.blockers[1]).toMatchObject({ code: "published_only", rank: "additional", fix: "Confirm this address" });
    await page.reload();
  }

  // On the lead panel, the task's "Review Email allowed" opens the lead's Edit details (where Email allowed is).
  await go(page, "/today");
  await waitForLive(page);
  const panel = await openPanelFromToday(page, fixture);
  await panel.locator(`[data-task-id="${fixture.taskId}"] [data-email-fix="edit_permission"]`).click();
  const permission = panel.getByRole("form", { name: "Edit details" }).getByLabel("Email allowed?");
  await expect(permission).toHaveValue("no");
  await expect(permission).toBeFocused();
  await panel.getByRole("button", { name: "Close" }).first().click();
  await expect(panel).toHaveCount(0);
  await go(page, "/sales-inbox?tab=due");
  await waitForLive(page);

  // Confirm the published address from Emails due: it becomes the working email; Email allowed stays No.
  const row = dueRow(page, fixture.taskId);
  await row.locator('[data-add-email="' + fixture.leadId + '"]').click();
  const dialog = page.getByRole("dialog", { name: "Confirm this address" });
  await expect(dialog.locator("[data-add-email-permission]")).toContainText("Email allowed stays No");
  await dialog.getByRole("button", { name: "Confirm and use it" }).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await waitForLive(page);
  const after = await readNotice(dueRow(page, fixture.taskId).locator("[data-email-block]"));
  expect(after.primary).toBe("email_not_allowed");
  expect(after.blockers.map((b) => b.code)).not.toContain("published_only");
  expect(after.action).toBe("none");
  await expect(dueRow(page, fixture.taskId).getByRole("button", { name: "Write email" })).toHaveCount(0);

  // Zero outbound requests: the fake Gmail recorded no send.
  expect((await fakeGoogleState(page.request)).sent.length).toBe(sentBefore);
});

test("3B: a permitted request with no working email: Add email, then the send is offered, with the owner and original deadline", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const rep = await makeRep(page, testInfo);
  const fixture = await blockedFixture(page, {
    name: `Blocked 3B ${letters(6)} Arts Council`,
    repEmail: rep,
    kind: "email",
    step: 0,
    dueAt: "2027-01-01T16:30:00.000Z",
    email: null,
  });
  await signIn(page, rep);
  await go(page, "/sales-inbox?tab=due");
  await waitForLive(page);
  const row = dueRow(page, fixture.taskId);
  const before = await readNotice(row.locator("[data-email-block]"));
  expect(before.blockers[0]).toMatchObject({ code: "no_email", rank: "primary", fix: "Add email" });

  await row.locator(`[data-add-email="${fixture.leadId}"]`).click();
  const dialog = page.getByRole("dialog", { name: "Add email" });
  await dialog.getByLabel("Email address").fill(`director.${letters(5)}@fictional-arts-council.org`);
  await dialog.getByRole("button", { name: "Save email" }).click();
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await waitForLive(page);
  const repaired = dueRow(page, fixture.taskId);
  await expect(repaired.locator('[data-email-blocker="no_email"]')).toHaveCount(0);
  // The mailbox setup project has connected the shared mailbox, so nothing blocks and the one action is Write email.
  await expect(repaired.locator("[data-email-block]")).toHaveCount(0);
  await expect(repaired.getByRole("button", { name: "Write email" })).toBeVisible();
  await expect(repaired.locator("[data-due-owner]")).toContainText("Owner:");
  await expect(repaired).toContainText("11:30 AM");
});

test("3C: permission revoked in another session: the reloaded tab leads with it and offers no send", async ({ page, browser }, testInfo) => {
  test.setTimeout(150_000);
  const rep = await makeRep(page, testInfo);
  const fixture = await blockedFixture(page, {
    name: `Blocked 3C ${letters(6)} Library`,
    repEmail: rep,
    kind: "email",
    step: 0,
    dueAt: "2027-01-01T16:30:00.000Z",
    email: `stale.${letters(5)}@fictional-library.org`,
  });
  const sentBefore = (await fakeGoogleState(page.request)).sent.length;
  await signIn(page, rep);
  await go(page, "/sales-inbox?tab=due");
  await waitForLive(page);
  await expect(dueRow(page, fixture.taskId).locator('[data-email-blocker="email_not_allowed"]')).toHaveCount(0);

  // An admin, in another session, records Email allowed = No.
  const adminContext = await browser.newContext();
  try {
    const adminPage = await adminContext.newPage();
    await adminPage.clock.setFixedTime(NOW);
    await dismissTours(adminPage);
    await signIn(adminPage, E2E_ADMIN_EMAIL);
    await go(adminPage, `/organizations/${fixture.organizationId}`);
    await waitForLive(adminPage);
    await adminPage.getByRole("button", { name: "Edit details" }).click();
    const form = adminPage.getByRole("form", { name: "Edit details" });
    await form.getByLabel("Email allowed?").selectOption("no");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(adminPage.getByRole("form", { name: "Edit details" })).toHaveCount(0);
  } finally {
    await adminContext.close();
  }

  await page.reload();
  await waitForLive(page);
  const row = dueRow(page, fixture.taskId);
  const notice = await readNotice(row.locator("[data-email-block]"));
  expect(notice.primary).toBe("email_not_allowed");
  expect(notice.action).toBe("none");
  await expect(row.getByRole("button", { name: "Write email" })).toHaveCount(0);
  await row.locator("[data-due-lead]").click();
  const sheet = page.getByRole("dialog", { name: fixture.name, exact: true });
  await expect(sheet.locator('[data-work="blocker"] [data-email-block]')).toHaveAttribute("data-email-block", "email_not_allowed");
  expect((await fakeGoogleState(page.request)).sent.length).toBe(sentBefore);
});
