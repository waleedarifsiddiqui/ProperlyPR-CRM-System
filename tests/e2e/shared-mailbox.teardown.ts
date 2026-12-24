import { expect, test as teardown, type Locator, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { devicePage, ensureSharedSenderUser, fakeGoogleState, NOT_CONNECTED, ONLY_HUNZA, SHARED_EMAIL } from "./helpers/shared-mailbox";

/**
 * Unit 2.15, the shared sender (docs/done/shared-sender.md), part 2: after
 * every email test (this is the "mailbox" project's teardown,
 * playwright.config.ts), because losing the shared mailbox stops everyone
 * sending. On a phone and on a desktop, against the fake Google.
 *
 * - A rep has an email open while hunza.k@properlypr.com disconnects on
 *   Settings: the rep's panel says "hunza.k@properlypr.com is not connected"
 *   and its Send goes, without a reload; another admin's Settings changes
 *   too; Google is asked to revoke the permission.
 * - hunza.k connects again, then removes the CRM at Google: the next send
 *   says the mailbox is not connected, nothing goes, and everyone's Settings
 *   says so.
 */

teardown.describe.configure({ mode: "serial" });

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

function card(page: Page): Locator {
  return page.locator("section[data-shared-mailbox]");
}

/** Clicks near a button's left edge (on a phone, `next dev` draws its badge in the bottom-right corner). */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

async function makeLead(page: Page, rep: string, label: string) {
  const tag = `Sht${letters()}`;
  const response = await page.request.post("/api/test/fixtures", {
    data: { name: `${tag} ${label}`, repEmail: rep, email: `e2e.${label.toLowerCase()}.${tag}@example.org`.toLowerCase(), phone: null, status: "interested" },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { leadId: string; organizationId: string; name: string };
}

async function makeRep(page: Page) {
  const rep = `mail.off.${letters(6)}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: rep, role: "rep", status: "approved" } })).ok()).toBe(true);
  return rep;
}

async function openCompose(page: Page, lead: { organizationId: string; name: string }) {
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await expect(async () => {
    await page.locator("[data-email-compose]").first().click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

async function openSettings(page: Page) {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

teardown("hunza.k disconnects: a rep's open email says not connected without a reload", async ({ browser }) => {
  teardown.setTimeout(150_000);
  const repSide = await devicePage(browser, "phone");
  const adminSide = await devicePage(browser, "desktop");
  const hunzaSide = await devicePage(browser, "desktop");
  try {
    await ensureSharedSenderUser(hunzaSide.page.request);
    const rep = await makeRep(repSide.page);
    const lead = await makeLead(repSide.page, rep, "Open");

    // The rep, on a phone, is writing to a lead; Send is there.
    await signInAs(repSide.page, rep);
    await expect(repSide.page).toHaveURL(/\/today$/);
    await openCompose(repSide.page, lead);
    const panel = composer(repSide.page);
    await expect(panel.locator('[data-email-gmail="connected"]')).toBeVisible();
    await expect(panel.locator('[data-email-send="send"]')).toBeVisible();
    await panel.getByLabel("Subject").fill("Written before the disconnect");
    await panel.getByLabel("Message").fill("Hello");

    // Another admin has Settings open.
    await signInAs(adminSide.page, E2E_ADMIN_EMAIL);
    await expect(adminSide.page).toHaveURL(/\/today$/);
    await openSettings(adminSide.page);
    await expect(card(adminSide.page)).toHaveAttribute("data-shared-mailbox", "connected");

    // hunza.k disconnects on Settings.
    await signInAs(hunzaSide.page, SHARED_EMAIL);
    await expect(hunzaSide.page).toHaveURL(/\/today$/);
    await openSettings(hunzaSide.page);
    const mine = card(hunzaSide.page);
    await expect(mine).toHaveAttribute("data-shared-mailbox", "connected");
    await mine.getByRole("button", { name: `Disconnect ${SHARED_EMAIL}` }).click();
    await mine.getByRole("group", { name: `Disconnect ${SHARED_EMAIL}?` }).getByRole("button", { name: "Disconnect", exact: true }).click();
    await expect(mine).toHaveAttribute("data-shared-mailbox", "not-connected");
    await expect(hunzaSide.page.getByRole("region", { name: "Notifications" })).toContainText(
      `Disconnected. Nobody can send email from the CRM until ${SHARED_EMAIL} is connected again.`,
    );
    await expect(mine.locator("[data-shared-mailbox-connect]")).toBeVisible();
    await expectNoHorizontalOverflow(hunzaSide.page);

    // The rep's open panel follows at once, with the draft kept and no Send; the admin's card too.
    await expect(panel.locator('[data-email-gmail="not-connected"]')).toBeVisible();
    await expect(panel.locator('[data-email-status="bad"]')).toContainText(NOT_CONNECTED);
    await expect(panel.locator("[data-email-send]")).toHaveCount(0);
    await expect(panel.getByLabel("Subject")).toHaveValue("Written before the disconnect");
    await expectNoHorizontalOverflow(repSide.page);
    await expect(card(adminSide.page)).toHaveAttribute("data-shared-mailbox", "not-connected");
    await expect(card(adminSide.page).locator("[data-shared-mailbox-status]")).toContainText(ONLY_HUNZA);

    const state = await fakeGoogleState(hunzaSide.page.request);
    expect(state.grants.filter((g) => g.email === SHARED_EMAIL).every((g) => g.revoked)).toBe(true);
  } finally {
    await repSide.context.close();
    await adminSide.context.close();
    await hunzaSide.context.close();
  }
});

teardown("a permission removed at Google: the next send says hunza.k@properlypr.com is not connected and nothing goes", async ({ browser }) => {
  teardown.setTimeout(150_000);
  const hunzaSide = await devicePage(browser, "phone");
  const repSide = await devicePage(browser, "desktop");
  try {
    await ensureSharedSenderUser(hunzaSide.page.request);
    // hunza.k connects again, on a phone this time.
    await signInAs(hunzaSide.page, SHARED_EMAIL);
    await expect(hunzaSide.page).toHaveURL(/\/today$/);
    await openSettings(hunzaSide.page);
    await card(hunzaSide.page).locator("[data-shared-mailbox-connect]").click();
    await expect(hunzaSide.page).toHaveURL(/\/settings$/, { timeout: 30_000 });
    await expect(card(hunzaSide.page)).toHaveAttribute("data-shared-mailbox", "connected");
    await expectNoHorizontalOverflow(hunzaSide.page);

    // A rep, on a desktop, writes an email.
    const rep = await makeRep(repSide.page);
    const lead = await makeLead(repSide.page, rep, "Revoked");
    await signInAs(repSide.page, rep);
    await expect(repSide.page).toHaveURL(/\/today$/);
    await openCompose(repSide.page, lead);
    const panel = composer(repSide.page);
    await expect(panel.locator('[data-email-send="send"]')).toBeEnabled();
    await panel.getByLabel("Subject").fill("After the revoke");
    await panel.getByLabel("Message").fill("Hello");

    // hunza.k removes the CRM at Google; the rep presses Send.
    expect((await repSide.page.request.post("/api/test/google/test/revoke", { data: { email: SHARED_EMAIL } })).ok()).toBe(true);
    const sentBefore = (await fakeGoogleState(repSide.page.request)).sent.length;
    await tap(panel.getByRole("button", { name: "Send", exact: true }));
    await expect(panel.locator('[data-email-status="bad"]')).toContainText(NOT_CONNECTED);
    await expect(panel.locator('[data-email-gmail="not-connected"]')).toBeVisible();
    await expect(panel.locator("[data-email-send]")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /connect/i })).toHaveCount(0);
    await expect(panel.getByLabel("Subject")).toHaveValue("After the revoke");
    await expectNoHorizontalOverflow(repSide.page);
    const state = await fakeGoogleState(repSide.page.request);
    expect(state.sent.length).toBe(sentBefore);
    expect(state.sent.filter((m) => m.subject === "After the revoke")).toHaveLength(0);
    await expect(repSide.page.getByRole("list", { name: "Timeline" })).not.toContainText("After the revoke");

    // The CRM forgot the permission: hunza.k's Settings says it isn't connected, live, and offers Connect.
    await expect(card(hunzaSide.page)).toHaveAttribute("data-shared-mailbox", "not-connected");
    await expect(card(hunzaSide.page).locator("[data-shared-mailbox-connect]")).toBeVisible();

    // Minimise and bring the kept draft back with the pill.
    await panel.getByLabel("Message").press("Escape");
    await expect(repSide.page.locator('[data-email-composer="minimised"]')).toBeAttached();
    await repSide.page.getByRole("button", { name: `Email to ${lead.name} (minimised): open` }).click();
    await expect(composer(repSide.page)).toBeVisible();
    await expect(composer(repSide.page).getByLabel("Subject")).toHaveValue("After the revoke");
  } finally {
    await hunzaSide.context.close();
    await repSide.context.close();
  }
});
