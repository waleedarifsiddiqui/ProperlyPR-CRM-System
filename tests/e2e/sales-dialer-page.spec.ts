import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { E2E_ADMIN_EMAIL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.18, the Sales Dialer page (docs/done/sales-dialer-page.md 1–4 and
 * all-features.md 3 and 4), on a phone and on a desktop. Campaign rows are
 * made with the test fixtures in the shapes 2.16's Add to Sales Dialer, 2.17's
 * import and 2.12's removal write (the add and removal themselves are
 * covered by tests/e2e/sales-dialer.spec.ts and the unit tests).
 *
 * - An admin sees the campaign with its counts (in it now; removed, by
 *   reason; last added), opens it: each lead's organization, person, phone,
 *   who added it, status and last call outcome, removed ones apart with the
 *   reason; a lead row opens the slide-over, and Full record opens the record.
 * - A rep sees only campaigns holding their own leads, counted over their
 *   own leads, and only their own leads inside; another rep's campaign isn't
 *   found.
 * - The page has no Add to Sales Dialer, removal or call control (rule 3).
 * - Nothing scrolls sideways at any step.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A JustCall-style numeric campaign id no other test uses. */
function campaignId(): string {
  return String(7_000_000_000 + Math.floor(Math.random() * 1_000_000_000));
}

function randomPhone(): string {
  return `858${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function makeRep(page: Page, label: string, testInfo: TestInfo): Promise<{ email: string; name: string }> {
  const name = `Rep ${label} ${letters(4)}`;
  const email = `sdp.${label}.${testInfo.project.name}.${letters()}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, name, role: "rep", status: "approved" } });
  expect(response.ok()).toBe(true);
  return { email, name };
}

/** Two reps' leads in one campaign (and the other rep's in a second one), with calls and a removal. */
async function campaignSetup(page: Page, testInfo: TestInfo) {
  const project = testInfo.project.name;
  const tag = `Sdp${letters()}`;
  const mine = await makeRep(page, "mine", testInfo);
  const other = await makeRep(page, "other", testInfo);
  const shared = { id: campaignId(), name: `E2E Spring dialer ${tag} ${project}` };
  const othersOnly = { id: campaignId(), name: `E2E Other dialer ${tag} ${project}` };
  const phone = randomPhone();
  const inNow = await fixture(page, {
    name: `${tag} Calling ${project}`,
    repEmail: mine.email,
    phone,
    status: "callback_requested",
    dialerCampaigns: [{ ...shared, addedByEmail: mine.email, minutesAgo: 30 }],
    calls: [
      { disposition: "No answer", minutesAgo: 25 },
      { disposition: "Callback requested", minutesAgo: 10 },
    ],
  });
  const removed = await fixture(page, {
    name: `${tag} Stopped ${project}`,
    repEmail: mine.email,
    phone: randomPhone(),
    status: "do_not_call",
    dialerCampaigns: [{ ...shared, addedByEmail: E2E_ADMIN_EMAIL, minutesAgo: 60, removedReason: "do_not_call", removedMinutesAgo: 5 }],
  });
  const othersLead = await fixture(page, {
    name: `${tag} Elsewhere ${project}`,
    repEmail: other.email,
    phone: randomPhone(),
    dialerCampaigns: [
      { ...shared, addedByEmail: other.email, minutesAgo: 20 },
      { ...othersOnly, addedByEmail: other.email, minutesAgo: 15 },
    ],
  });
  return { tag, mine, other, shared, othersOnly, phone, inNow, removed, othersLead };
}

function campaignRow(page: Page, id: string) {
  return page.locator(`tr[data-dialer-campaign="${id}"]`);
}

function leadRow(page: Page, leadId: string) {
  return page.locator(`tr[data-dialer-lead="${leadId}"]`);
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

/** The page has nothing that adds, removes or calls (rule 3; rule 2: dialing stays in JustCall). */
async function expectReadOnly(page: Page) {
  const main = page.locator("main");
  await expect(main.getByRole("button", { name: /^(Add to Sales Dialer|Remove.*|Call|Call .*|Export.*)$/ })).toHaveCount(0);
  await expect(main.locator('a[href^="tel:"], a[href^="justcall:"]')).toHaveCount(0);
}

test("an admin sees each campaign's counts, opens one, and opens a lead from it", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  await signInAsAdmin(page);
  const s = await campaignSetup(page, testInfo);

  await page.goto("/sales-dialer");
  await expect(page.getByRole("heading", { level: 1, name: "Sales Dialer" })).toBeVisible();
  const row = campaignRow(page, s.shared.id);
  await expect(row).toContainText(s.shared.name);
  await expect(row.locator('[data-cell="in-now"]')).toContainText("2 leads");
  await expect(row.locator('[data-cell="removed"]')).toContainText("1: 1 do not call");
  await expect(row.locator('[data-cell="last-added"]')).toContainText("ET");
  await expect(campaignRow(page, s.othersOnly.id)).toContainText("1 lead");
  await expectNoHorizontalOverflow(page);
  await expectReadOnly(page);

  // Open the campaign.
  await row.getByRole("link", { name: s.shared.name }).click();
  await expect(page).toHaveURL(new RegExp(`/sales-dialer\\?campaign=${s.shared.id}$`));
  await expect(page.getByRole("heading", { level: 1, name: s.shared.name })).toBeVisible();
  await expect(page.locator('[data-count="in-now"]')).toHaveText("2 leads");
  await expect(page.locator('[data-count="removed"]')).toHaveText("1: 1 do not call");
  const nowTable = page.locator('[data-dialer-leads="in-now"]');
  await expect(nowTable.locator("tr[data-dialer-lead]")).toHaveCount(2);
  const lead = leadRow(page, s.inNow.leadId);
  await expect(lead.locator('[data-cell="organization"]')).toContainText(s.inNow.name);
  await expect(lead.locator('[data-cell="organization"]')).toContainText("Test Contact");
  await expect(lead.locator('[data-cell="phone"]')).toHaveText(formatted(s.phone));
  await expect(lead.locator('[data-cell="added"]')).toContainText(`by ${s.mine.name}`);
  await expect(lead.locator('[data-cell="status"]')).toContainText("Callback requested");
  await expect(lead.locator('[data-cell="last-call"]')).toContainText("Callback requested");
  await expect(leadRow(page, s.othersLead.leadId)).toBeVisible();
  // The removed lead, apart, with the reason.
  const removedTable = page.locator('[data-dialer-leads="removed"]');
  const gone = removedTable.locator(`tr[data-dialer-lead="${s.removed.leadId}"]`);
  await expect(gone.locator('[data-cell="removed"]')).toContainText("Do not call");
  await expect(gone.locator('[data-cell="last-call"]')).toContainText("No calls yet");
  await expect(nowTable.locator(`tr[data-dialer-lead="${s.removed.leadId}"]`)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await expectReadOnly(page);

  // A lead row opens the slide-over (full screen on a phone), retried until the page has hydrated.
  await expect(async () => {
    await lead.getByRole("button", { name: s.inNow.name }).click({ timeout: 2_000 });
    await expect(page.getByRole("dialog").getByRole("heading", { name: s.inNow.name })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await expect(page).toHaveURL(new RegExp(`lead=${s.inNow.leadId}`));
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Full record opens the organization's record.
  await lead.getByRole("link", { name: `Full record of ${s.inNow.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/organizations/${s.inNow.organizationId}$`));
  await expect(page.getByRole("heading", { level: 1, name: s.inNow.name })).toBeVisible();

  // Back to all campaigns.
  await page.goto(`/sales-dialer?campaign=${s.shared.id}`);
  await page.getByRole("link", { name: "All Sales Dialer campaigns" }).click();
  await expect(page).toHaveURL(/\/sales-dialer$/);
  await expect(campaignRow(page, s.shared.id)).toBeVisible();
});

test("a rep sees only campaigns holding their own leads, and only their own leads inside", async ({ page, browser }, testInfo) => {
  test.setTimeout(150_000);
  const setup = await browser.newContext();
  const adminPage = await setup.newPage();
  await signInAsAdmin(adminPage);
  const s = await campaignSetup(adminPage, testInfo);
  await setup.close();

  await signInAs(page, s.mine.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/sales-dialer");
  const row = campaignRow(page, s.shared.id);
  // Counted over this rep's own leads: one in it now (the other rep's isn't counted), one removed.
  await expect(row.locator('[data-cell="in-now"]')).toContainText("1 lead");
  await expect(row.locator('[data-cell="removed"]')).toContainText("1: 1 do not call");
  await expect(campaignRow(page, s.othersOnly.id)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(s.othersOnly.name);
  await expectNoHorizontalOverflow(page);

  await page.goto(`/sales-dialer?campaign=${s.shared.id}`);
  await expect(page.getByRole("heading", { level: 1, name: s.shared.name })).toBeVisible();
  await expect(leadRow(page, s.inNow.leadId)).toBeVisible();
  await expect(leadRow(page, s.removed.leadId)).toBeVisible();
  await expect(leadRow(page, s.othersLead.leadId)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(s.othersLead.name);
  await expectNoHorizontalOverflow(page);
  await expectReadOnly(page);

  // The other rep's campaign isn't found, and says nothing about it.
  await page.goto(`/sales-dialer?campaign=${s.othersOnly.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "Campaign not found" })).toBeVisible();
  await expect(page.locator("main")).not.toContainText(s.othersOnly.name);
  await expectNoHorizontalOverflow(page);
});

test("a rep with no lead in any campaign is told how leads get there", async ({ page }, testInfo) => {
  const rep = await makeRep(page, "empty", testInfo);
  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/sales-dialer");
  await expect(page.getByText("None of your leads are in a Sales Dialer campaign yet")).toBeVisible();
  await expect(page.getByText(/Use Add to Sales Dialer on a record/)).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
