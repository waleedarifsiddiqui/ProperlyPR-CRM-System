import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.16, "Add to Sales Dialer", on a phone and on a desktop, against the
 * fake JustCall at /api/test/justcall (playwright.config.ts points the CRM
 * there; never the real API). Done rules docs/done/sales-dialer.md 1–6.
 *
 * - A rep adds a lead that isn't in JustCall yet from the slide-over, to the
 *   campaign JustCall assigns to them: it is exported first, then added; the
 *   slide-over's JustCall row and timeline say so, and an admin's open record
 *   of the lead updates without a reload. Pressing again: already there.
 * - A rep with no campaign assigned in JustCall is told so in the picker.
 * - An admin adds three leads from Interested's bulk bar, one of them do not
 *   call: two are added (exported first), the do-not-call one is listed as
 *   skipped in the result panel, and the fake receives nothing about it.
 * - An admin adds a lead from the record, then marks it do not call: the fake
 *   receives the campaign removal, and the JustCall row and the timeline say
 *   it was removed.
 * - Rule 5: a signed `sd.call_completed` for a lead the CRM added to a
 *   campaign lands on its record (the timeline and Calls), matched by phone.
 * - Nothing scrolls sideways at any step, dialogs open included.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type SentRequest = { method: string; path: string; query: Record<string, string>; body: Record<string, unknown> | null };
type FakeDialerCampaign = { id: number; name: string; phones: string[] };

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `857${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A campaign in the fake Sales Dialer, assigned in JustCall to these agents' emails. */
async function dialerCampaign(page: Page, name: string, agentEmails: string[]): Promise<{ id: number; name: string }> {
  const response = await page.request.post("/api/test/justcall/test/dialer-campaigns", { data: { campaigns: [{ name, agentEmails }] } });
  expect(response.ok()).toBe(true);
  const [campaign] = ((await response.json()) as { campaigns: { id: number; name: string }[] }).campaigns;
  return campaign;
}

async function fakeState(page: Page): Promise<{ requests: SentRequest[]; dialerCampaigns: FakeDialerCampaign[] }> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  return (await response.json()) as { requests: SentRequest[]; dialerCampaigns: FakeDialerCampaign[] };
}

async function phonesIn(page: Page, campaignId: number): Promise<string[]> {
  return (await fakeState(page)).dialerCampaigns.find((c) => c.id === campaignId)?.phones ?? [];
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

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** Opens the picker from `button` (retried until the page has hydrated). */
async function openPicker(page: Page, button: Locator) {
  await expect(async () => {
    await button.click({ timeout: 2_000 });
    await expect(page.getByRole("dialog", { name: "Add to Sales Dialer" })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  return page.getByRole("dialog", { name: "Add to Sales Dialer" });
}

async function pickCampaign(page: Page, dialog: Locator, campaignName: string) {
  await dialog.getByRole("radio", { name: new RegExp(campaignName) }).check();
  await expectNoHorizontalOverflow(page);
  await dialog.getByRole("button", { name: "Add to campaign" }).click();
  await expect(dialog).toHaveCount(0);
}

async function openRecord(page: Page, lead: Fixture) {
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await waitForLive(page);
}

/** On the record, an admin adds the lead to the campaign; `toast` is what it should say. */
async function addFromRecord(page: Page, campaignName: string, toast: string) {
  const row = page.locator("[data-justcall-row]");
  const dialog = await openPicker(page, row.getByRole("button", { name: "Add to Sales Dialer" }));
  await expect(dialog).toContainText(campaignName);
  await pickCampaign(page, dialog, campaignName);
  await expect(toasts(page)).toContainText(toast);
  return row;
}

test("a rep adds a lead from the slide-over: exported first, then in the campaign, live on an admin's record", async ({
  page,
  browser,
}, testInfo: TestInfo) => {
  test.setTimeout(150_000);
  const project = testInfo.project.name;
  const tag = `Sdl${letters()}`;
  const repEmail = `sdl.rep.${project}.${letters()}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: repEmail, role: "rep", status: "approved" } })).ok()).toBe(true);
  const campaignName = `E2E Dialer ${tag} ${project}`;
  // JustCall assigns the campaign to the rep's email (in another case: it matches regardless of case).
  const campaign = await dialerCampaign(page, campaignName, [repEmail.toUpperCase()]);
  const otherName = `E2E Dialer other ${tag} ${project}`;
  await dialerCampaign(page, otherName, ["someone.else@properlypr.com"]);
  const phone = randomPhone();
  const email = `e2e.dialer.${tag}.${project}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Slide ${project}`, repEmail, phone, email });

  const admin = await adminContext(browser);
  try {
    // An admin has the lead's record open.
    await openRecord(admin.page, lead);
    const adminRow = admin.page.locator("[data-justcall-row]");
    await expect(adminRow).toContainText("Not in JustCall yet");
    await admin.page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });

    // The rep, on Interested, opens the slide-over.
    await signInAs(page, repEmail);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/interested?q=${tag}`);
    await expect(page.locator(`[data-lead-row="${lead.leadId}"]`)).toBeVisible();
    await waitForLive(page);
    const sheet = page.getByRole("dialog", { name: lead.name });
    await expect(async () => {
      await page.getByRole("button", { name: lead.name, exact: true }).click({ timeout: 2_000 });
      await expect(sheet).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    const row = sheet.locator("[data-justcall-row]");
    await expect(row).toContainText("Not in JustCall yet");
    await expectNoHorizontalOverflow(page);

    const dialog = await openPicker(page, row.getByRole("button", { name: "Add to Sales Dialer" }));
    // Only the campaign JustCall assigns to the rep.
    await expect(dialog).toContainText(campaignName);
    await expect(dialog).not.toContainText(otherName);
    await pickCampaign(page, dialog, campaignName);
    await expect(toasts(page)).toContainText(`Exported ${lead.name} to JustCall and added it to “${campaignName}”.`);

    // The slide-over's JustCall row and timeline.
    await expect(row.locator(`[data-dialer-campaign="${campaign.id}"]`)).toContainText(
      new RegExp(`In Sales Dialer campaign “${campaignName}” since [A-Z][a-z]{2} \\d{1,2}, \\d{4}, \\d{1,2}:\\d{2} [AP]M ET`),
    );
    await expect(row).toContainText("In JustCall since");
    const timeline = sheet.getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(`Added to Sales Dialer campaign “${campaignName}” by`);
    await expect(timeline).toContainText("Exported to JustCall by");
    await expectNoHorizontalOverflow(page);

    // The admin's record, without a reload.
    await expect(adminRow.locator(`[data-dialer-campaign="${campaign.id}"]`)).toContainText(`In Sales Dialer campaign “${campaignName}” since`);
    await expect(adminRow).toContainText("In JustCall since");
    await expect(admin.page.getByRole("list", { name: "Timeline" })).toContainText(`Added to Sales Dialer campaign “${campaignName}” by`);
    expect(await admin.page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true), "the page was reloaded").toBe(true);
    await expectNoHorizontalOverflow(admin.page);

    // What JustCall received: the contact, then the number in the campaign.
    const state = await fakeState(page);
    expect(state.dialerCampaigns.find((c) => c.id === campaign.id)?.phones).toEqual([`+1${phone}`]);
    const adds = state.requests.filter((r) => r.method === "POST" && r.path === "v2.1/sales_dialer/campaigns/contact" && r.body?.campaign_id === campaign.id);
    expect(adds.map((r) => r.body)).toEqual([{ campaign_id: campaign.id, phone_number: `+1${phone}`, name: `Test Contact (${lead.name})`, email }]);
    const created = state.requests.findIndex((r) => r.method === "POST" && r.path === "v2.1/contacts" && JSON.stringify(r.body).includes(phone));
    expect(created).toBeGreaterThanOrEqual(0);
    expect(created).toBeLessThan(state.requests.indexOf(adds[0]));

    // Again: already there, nothing added twice.
    await pickCampaign(page, await openPicker(page, row.getByRole("button", { name: "Add to Sales Dialer" })), campaignName);
    await expect(toasts(page)).toContainText(`${lead.name} is already in “${campaignName}”.`);
    expect(await phonesIn(page, campaign.id)).toEqual([`+1${phone}`]);
    const again = (await fakeState(page)).requests.filter((r) => r.method === "POST" && r.path === "v2.1/sales_dialer/campaigns/contact" && r.body?.campaign_id === campaign.id);
    expect(again).toHaveLength(1);
    await expectNoHorizontalOverflow(page);
  } finally {
    await admin.close();
  }
});

test("a rep with no campaign assigned in JustCall is told so in the picker", async ({ page }, testInfo) => {
  const repEmail = `sdl.none.${testInfo.project.name}.${letters()}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: repEmail, role: "rep", status: "approved" } })).ok()).toBe(true);
  await dialerCampaign(page, `E2E Dialer not theirs ${letters()} ${testInfo.project.name}`, ["someone.else@properlypr.com"]);
  const lead = await fixture(page, { name: `Sdn${letters()} None ${testInfo.project.name}`, repEmail, phone: randomPhone() });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await openRecord(page, lead);
  const dialog = await openPicker(page, page.locator("[data-justcall-row]").getByRole("button", { name: "Add to Sales Dialer" }));
  await expect(dialog.locator("[data-dialer-none]")).toHaveText("No Sales Dialer campaigns are assigned to you in JustCall");
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Add to campaign" })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
});

test("an admin adds three leads from Interested's bulk bar; the do-not-call one is skipped and never sent", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const project = testInfo.project.name;
  const tag = `Sdb${letters()}`;
  const campaignName = `E2E Dialer bulk ${tag} ${project}`;
  const campaign = await dialerCampaign(page, campaignName, []);
  const phones = { a: randomPhone(), b: randomPhone(), dnc: randomPhone() };
  const a = await fixture(page, { name: `${tag} Alpha ${project}`, phone: phones.a });
  const b = await fixture(page, { name: `${tag} Bravo ${project}`, phone: phones.b });
  const dnc = await fixture(page, { name: `${tag} Charlie ${project}`, phone: phones.dnc, doNotCall: true });

  await signInAsAdmin(page);
  await page.goto(`/interested?q=${tag}`);
  await expect(page.locator("[data-lead-row]")).toHaveCount(3);
  await waitForLive(page);
  const bar = page.getByRole("region", { name: "Selected leads" });
  await expect(async () => {
    await page.getByRole("checkbox", { name: `Select ${a.name}` }).check({ timeout: 2_000 });
    await expect(bar).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("checkbox", { name: `Select ${b.name}` }).check();
  await page.getByRole("checkbox", { name: `Select ${dnc.name}` }).check();
  await expect(bar).toContainText("3 leads selected");
  const dialog = await openPicker(page, bar.getByRole("button", { name: "Add to Sales Dialer" }));
  await pickCampaign(page, dialog, campaignName);

  const panel = page.getByRole("region", { name: "Add to Sales Dialer result" });
  await expect(panel).toContainText(`Added 2 to “${campaignName}”, skipped 1.`);
  await expect(panel.locator("[data-dialer-exported]")).toHaveText("2 leads weren't in JustCall and were exported first.");
  await expect(panel.locator('[data-dialer-skipped="do_not_call"]')).toContainText(dnc.name);
  await expect(panel.locator('[data-dialer-skipped="do_not_call"]')).toContainText("Do not call: never added to the Sales Dialer");
  await expect(panel.locator("[data-dialer-skipped]")).toHaveCount(1);
  await expectNoHorizontalOverflow(page);
  // The added leads' rows are marked as in JustCall at once.
  await expect(page.locator(`[data-lead-row="${a.leadId}"] [data-justcall-mark]`)).toBeVisible();

  const state = await fakeState(page);
  expect([...(state.dialerCampaigns.find((c) => c.id === campaign.id)?.phones ?? [])].sort()).toEqual([`+1${phones.a}`, `+1${phones.b}`].sort());
  // Nothing about the do-not-call lead reached JustCall.
  expect(state.requests.filter((r) => JSON.stringify(r).includes(phones.dnc))).toEqual([]);
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toHaveCount(0);
});

test("marking a lead do not call takes it out of its Sales Dialer campaign, live", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const project = testInfo.project.name;
  const tag = `Sdr${letters()}`;
  const campaignName = `E2E Dialer leaving ${tag} ${project}`;
  const campaign = await dialerCampaign(page, campaignName, []);
  const phone = randomPhone();
  const contact = await page.request.post("/api/test/justcall/test/contacts", {
    data: { first_name: "Test", last_name: "Contact", contact_number: `+1${phone}` },
  });
  expect(contact.ok()).toBe(true);
  const { contact: made } = (await contact.json()) as { contact: { id: number } };
  const lead = await fixture(page, { name: `${tag} Leaving ${project}`, phone, justcallContactId: String(made.id) });

  await signInAsAdmin(page);
  await openRecord(page, lead);
  // Already in JustCall: only added.
  const row = await addFromRecord(page, campaignName, `Added ${lead.name} to “${campaignName}”.`);
  await expect(row.locator(`[data-dialer-campaign="${campaign.id}"]`)).toBeVisible();
  expect(await phonesIn(page, campaign.id)).toEqual([`+1${phone}`]);
  await expectNoHorizontalOverflow(page);

  await expect(async () => {
    await page.getByRole("button", { name: "Mark do not call" }).first().click({ timeout: 2_000 });
    await expect(page.getByRole("group", { name: `Mark ${lead.name} do not call?` })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("group", { name: `Mark ${lead.name} do not call?` }).getByRole("button", { name: "Mark do not call" }).click();
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();

  // Within seconds, without a reload: out of the campaign, and the row and the timeline say so.
  await expect(row.locator('[data-removal-target="sales_dialer"][data-removal-state="done"]')).toContainText(
    new RegExp(`Removed from Sales Dialer campaign “${campaignName}” on .+ ET: marked do not call\\.`),
    { timeout: 15_000 },
  );
  await expect(row.locator("[data-dialer-campaign]")).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Add to Sales Dialer" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(
    `CRM (automatic): Removed from Sales Dialer campaign “${campaignName}”: marked do not call.`,
  );
  await expectNoHorizontalOverflow(page);

  const state = await fakeState(page);
  const removals = state.requests.filter((r) => r.method === "DELETE" && r.path === "v2.1/sales_dialer/campaigns/contact" && r.query.campaign_id === String(campaign.id));
  expect(removals).toHaveLength(1);
  expect(removals[0].query.remove_all).toBeUndefined();
  expect(state.dialerCampaigns.find((c) => c.id === campaign.id)?.phones).toEqual([]);
});

test("a Sales Dialer call (signed sd.call_completed) lands on the record of the lead the CRM added, matched by phone", async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const project = testInfo.project.name;
  const tag = `Sdw${letters()}`;
  const campaignName = `E2E Dialer calls ${tag} ${project}`;
  const campaign = await dialerCampaign(page, campaignName, []);
  const phone = randomPhone();
  const lead = await fixture(page, { name: `${tag} Called ${project}`, phone });

  await signInAsAdmin(page);
  await openRecord(page, lead);
  // Not in JustCall yet: exported first.
  await addFromRecord(page, campaignName, `Exported ${lead.name} to JustCall and added it to “${campaignName}”.`);
  expect(await phonesIn(page, campaign.id)).toEqual([`+1${phone}`]);
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });

  // JustCall's Sales Dialer reports the call: a plain client, no session, signed as JustCall signs.
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const callId = Math.floor(Math.random() * 1e9);
    const body = {
      request_id: `sd-${callId}-completed`,
      webhook_url: E2E_JUSTCALL_WEBHOOK_URL,
      type: "sd.call_completed",
      data: {
        campaign: { id: campaign.id, name: campaignName, type: "PowerDial" },
        call_id: callId,
        call_sid: `CA${callId}`,
        contact_number: `1${phone}`,
        sales_dialer_number: "12135660199",
        agent_email: "sales.dialer.agent@properlypr.com",
        agent_name: "Dialer Agent",
        call_date: "2026-12-19",
        call_time: "15:00:00",
        call_info: { direction: "Outgoing", type: "Outgoing human answered", duration: 40, disposition: "Not interested", notes: "Has a provider.", recording: "" },
      },
    };
    const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, outcome: "processed" });
  } finally {
    await justcall.dispose();
  }

  // The open record shows it without a reload: the status change by JustCall on the timeline, and the call.
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("JustCall moved it from Interested to Not interested", { timeout: 15_000 });
  await expect(page.locator("[data-lead-calls]")).toContainText("Has a provider.");
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true), "the page was reloaded").toBe(true);
  await expectNoHorizontalOverflow(page);
});
