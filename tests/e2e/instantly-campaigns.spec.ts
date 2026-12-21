import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.8, Add to Instantly campaign, on a phone and on a desktop, against
 * the fake Instantly at /api/test/instantly (playwright.config.ts points
 * INSTANTLY_API_BASE_URL there; never the real API).
 *
 * - An admin assigns a campaign to a rep on Settings → Instantly.
 * - The rep adds a lead from the record: the record says "In Instantly
 *   campaign “X” since …" and the timeline "Added to Instantly campaign “X”
 *   by …"; the fake received the lead.
 * - A do-not-email lead's record has no Add button; selecting it in the bulk
 *   bar (which has no check of its own, so this is a direct attempt at the
 *   server) is refused with the reason, and the fake receives nothing about
 *   it, while the other selected lead is added and shows in the slide-over.
 * - Nothing scrolls sideways at any step, dialogs open included.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type FakeState = { requests: { method: string; path: string; body: unknown }[]; leads: { email: string; campaign: string | null }[] };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads, which would pause these.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function fakeState(page: Page): Promise<FakeState> {
  const response = await page.request.get("/api/test/instantly/test/state");
  expect(response.ok()).toBe(true);
  return (await response.json()) as FakeState;
}

async function adminContext(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext();
  const other = await context.newPage();
  await signInAsAdmin(other);
  return { page: other, close: () => context.close() };
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

async function pickCampaign(page: Page, campaignName: string) {
  const dialog = page.getByRole("dialog", { name: "Add to Instantly campaign" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: new RegExp(campaignName) }).check();
  await expectNoHorizontalOverflow(page);
  await dialog.getByRole("button", { name: "Add to campaign" }).click();
  await expect(dialog).toHaveCount(0);
}

test("an admin assigns a campaign; the rep adds leads from the record and the bulk bar; a do-not-email lead is refused", async ({
  page,
  browser,
}, testInfo: TestInfo) => {
  test.setTimeout(150_000);
  const tag = `Ixc${letters()}`;
  const project = testInfo.project.name;
  const campaignName = `E2E Campaign ${tag} ${project}`;
  const created = await page.request.post("/api/test/instantly/test/campaigns", { data: { campaigns: [{ name: campaignName }] } });
  expect(created.ok()).toBe(true);
  const [campaign] = ((await created.json()) as { campaigns: { id: string }[] }).campaigns;

  const repEmail = `ixc.rep.${project}.${letters()}@properlypr.com`;
  const repName = `Campaign Rep ${tag}`;
  expect((await page.request.post("/api/test/users", { data: { email: repEmail, name: repName, role: "rep", status: "approved" } })).ok()).toBe(true);
  const mail = (label: string) => `e2e.${label}.${tag}.${project}@example.org`.toLowerCase();
  const record = await fixture(page, { name: `${tag} Record ${project}`, repEmail, email: mail("record") });
  const bulk = await fixture(page, { name: `${tag} Bulk ${project}`, repEmail, email: mail("bulk") });
  const dne = await fixture(page, { name: `${tag} Unsubscribed ${project}`, repEmail, email: mail("dne"), doNotEmail: true });

  // The admin assigns the campaign to the rep on Settings → Instantly.
  const admin = await adminContext(browser);
  try {
    await admin.page.goto("/settings/instantly");
    await expect(admin.page.getByRole("heading", { level: 2, name: /^Campaigns/ })).toBeVisible();
    const row = admin.page.locator(`[data-instantly-campaign-row="${campaign.id}"]`);
    await expect(row).toContainText(campaignName);
    await expect(row.locator("[data-campaign-reps]")).toHaveText("No reps: admins only");
    await expectNoHorizontalOverflow(admin.page);
    await expect(async () => {
      await row.getByRole("button", { name: `Assign reps to ${campaignName}` }).click({ timeout: 2_000 });
      await expect(admin.page.getByRole("dialog", { name: `Reps for ${campaignName}` })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    const dialog = admin.page.getByRole("dialog", { name: `Reps for ${campaignName}` });
    await dialog.getByRole("checkbox", { name: repName }).check();
    await expectNoHorizontalOverflow(admin.page);
    await dialog.getByRole("button", { name: "Save reps" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.locator("[data-campaign-reps]")).toHaveText(`Rep: ${repName}`);
    await expectNoHorizontalOverflow(admin.page);
  } finally {
    await admin.close();
  }

  // The rep, on the lead's record.
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${record.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: record.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const instantlyRow = page.locator("[data-instantly-row]");
  await expect(instantlyRow).toContainText("In no Instantly campaign");
  await expectNoHorizontalOverflow(page);
  await expect(async () => {
    await instantlyRow.getByRole("button", { name: "Add to Instantly campaign" }).click({ timeout: 2_000 });
    await expect(page.getByRole("dialog", { name: "Add to Instantly campaign" })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  // The rep sees the campaign assigned to them.
  await expect(page.getByRole("dialog", { name: "Add to Instantly campaign" })).toContainText(campaignName);
  await pickCampaign(page, campaignName);
  await expect(toasts(page)).toContainText(`Added ${record.name} to “${campaignName}”.`);
  await expect(instantlyRow.locator(`[data-instantly-campaign="${campaign.id}"]`)).toContainText(
    new RegExp(`In Instantly campaign “${campaignName}” since [A-Z][a-z]{2} \\d{1,2}, \\d{4}, \\d{1,2}:\\d{2} [AP]M ET`),
  );
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Added to Instantly campaign “${campaignName}” by`);
  await expectNoHorizontalOverflow(page);
  let state = await fakeState(page);
  expect(state.leads.filter((l) => l.email === mail("record") && l.campaign === campaign.id)).toHaveLength(1);

  // Marked do not call after it was added: no Add button, and (unit 2.12) the
  // CRM takes it out of the campaign by itself, so no warning stays.
  await page.getByRole("button", { name: "Mark do not call" }).click();
  const confirm = page.getByRole("group", { name: `Mark ${record.name} do not call?` });
  await confirm.getByRole("button", { name: "Mark do not call" }).click();
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(instantlyRow).toContainText("Do not call: the CRM won't add it to a campaign.");
  await expect(instantlyRow.locator('[data-removal-state="done"]')).toContainText(
    `Removed from Instantly campaign “${campaignName}” on`,
  );
  await expect(instantlyRow.locator(`[data-instantly-campaign="${campaign.id}"]`)).toHaveCount(0);
  await expect(instantlyRow.locator("[data-instantly-still-in]")).toHaveCount(0);
  await expect(instantlyRow.getByRole("button")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await expect
    .poll(async () => (await fakeState(page)).leads.filter((l) => l.email === mail("record")).length, { timeout: 15_000 })
    .toBe(0);

  // A do-not-email record: the row says why, and there is no Add button.
  await page.goto(`/organizations/${dne.organizationId}`);
  await expect(page.locator("[data-instantly-row]")).toContainText("Do not email: the CRM won't add it to a campaign.");
  await expect(page.locator("[data-instantly-row]").getByRole("button")).toHaveCount(0);
  // It is in no campaign, so there is no warning about one.
  await expect(page.locator("[data-instantly-still-in]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The bulk bar: the do-not-email lead is refused by the server; the other is added.
  await page.goto(`/organizations?q=${tag}`);
  await expect(page.locator("[data-lead-row]")).toHaveCount(3);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const bar = page.getByRole("region", { name: "Selected leads" });
  await expect(async () => {
    await page.getByRole("checkbox", { name: `Select ${bulk.name}` }).check();
    await expect(bar).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("checkbox", { name: `Select ${dne.name}` }).check();
  await expect(bar).toContainText("2 leads selected");
  await bar.getByRole("button", { name: "Add to Instantly campaign" }).click();
  await pickCampaign(page, campaignName);
  const panel = page.getByRole("region", { name: "Add to Instantly campaign result" });
  await expect(panel).toContainText(`Added 1 to “${campaignName}”, skipped 1.`);
  await expect(panel.locator('[data-instantly-skipped="do_not_email"]')).toContainText(dne.name);
  await expect(panel.locator('[data-instantly-skipped="do_not_email"]')).toContainText("Do not email: it unsubscribed");
  await expectNoHorizontalOverflow(page);

  // Instantly received nothing about the do-not-email lead.
  state = await fakeState(page);
  expect(JSON.stringify(state.requests).toLowerCase()).not.toContain(mail("dne"));
  expect(state.leads.filter((l) => l.email === mail("dne"))).toEqual([]);
  expect(state.leads.filter((l) => l.email === mail("bulk") && l.campaign === campaign.id)).toHaveLength(1);
  const sent = state.requests.filter((r) => r.path === "leads/add" && JSON.stringify(r.body).includes(mail("bulk")));
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({
    campaign_id: campaign.id,
    leads: [
      {
        email: mail("bulk"),
        first_name: "Test",
        last_name: "Contact",
        company_name: bulk.name,
        custom_variables: { crm_status: "Interested", crm_link: expect.stringMatching(new RegExp(`/organizations/${bulk.organizationId}$`)) },
      },
    ],
  });

  // The slide-over of the added lead says so, with the timeline row.
  const sheet = page.getByRole("dialog", { name: bulk.name });
  await expect(async () => {
    await page.getByRole("button", { name: bulk.name, exact: true }).click({ timeout: 2_000 });
    await expect(sheet).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(sheet.locator("[data-instantly-row]")).toContainText(`In Instantly campaign “${campaignName}” since`);
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText(`Added to Instantly campaign “${campaignName}” by`);
  // Pressing again from the slide-over: already there, nothing added twice.
  await sheet.locator("[data-instantly-row]").getByRole("button", { name: "Add to Instantly campaign" }).click();
  await pickCampaign(page, campaignName);
  await expect(toasts(page)).toContainText(`${bulk.name} is already in “${campaignName}”.`);
  await expectNoHorizontalOverflow(page);
  state = await fakeState(page);
  expect(state.leads.filter((l) => l.email === mail("bulk"))).toHaveLength(1);
});

test("a rep with no campaign assigned is told so in the picker", async ({ page }, testInfo) => {
  const repEmail = `ixc.none.${testInfo.project.name}.${letters()}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: repEmail, role: "rep", status: "approved" } })).ok()).toBe(true);
  const lead = await fixture(page, { name: `Ixn${letters()} None ${testInfo.project.name}`, repEmail, email: `e2e.none.${letters()}@example.org` });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await expect(async () => {
    await page.locator("[data-instantly-row]").getByRole("button", { name: "Add to Instantly campaign" }).click({ timeout: 2_000 });
    await expect(page.getByRole("dialog", { name: "Add to Instantly campaign" })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const dialog = page.getByRole("dialog", { name: "Add to Instantly campaign" });
  await expect(dialog).toContainText("No campaigns are assigned to you yet. An admin assigns them on Settings → Instantly.");
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Add to campaign" })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
});
