import { expect, test, type APIRequestContext, type Browser, type Page, type TestInfo } from "@playwright/test";
import { callCompletedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.17, campaign contacts into the CRM, on a phone and on a desktop,
 * against the fake JustCall at /api/test/justcall (never the real API). Done
 * rules docs/done/campaign-import.md 1–3.
 *
 * - An admin imports a Sales Dialer campaign from Settings → JustCall: the
 *   numbers the CRM doesn't have become New leads with the import on their
 *   timeline, assigned to the campaign's agent; a number already here is only
 *   recorded as in the campaign; the result panel counts each. A call that was
 *   waiting on Review for one of the new numbers leaves Review and shows on the
 *   new lead.
 * - The rep who made a call that matched nothing creates a lead from it on
 *   Review: a New lead assigned to them, the call on it, the item gone. Another
 *   rep doesn't see the call at all.
 * - Nothing scrolls sideways at any step.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A ten-digit number no seeded or other test's lead has. */
function uniquePhone(): string {
  return `41378${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

async function createLead(page: Page, body: { name: string; phone: string }): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { ...body, status: "new" } });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A new approved rep of this test's own; the stub sign-in names them after the part before the @. */
async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<{ email: string; name: string }> {
  const name = `ci.${label}.${testInfo.project.name}.${letters()}`;
  const email = `${name}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return { email, name };
}

/** A campaign in the fake Sales Dialer, assigned in JustCall to these agents' emails. */
async function dialerCampaign(page: Page, name: string, agentEmails: string[]): Promise<{ id: number; name: string }> {
  const response = await page.request.post("/api/test/justcall/test/dialer-campaigns", { data: { campaigns: [{ name, agentEmails }] } });
  expect(response.ok()).toBe(true);
  const [campaign] = ((await response.json()) as { campaigns: { id: number; name: string }[] }).campaigns;
  return campaign;
}

/** A contact loaded into the campaign in JustCall directly. */
async function dialerContact(
  page: Page,
  campaignId: number,
  contact: { phone: string; name: string; company?: string; email?: string },
) {
  const response = await page.request.post("/api/test/justcall/test/dialer-contacts", { data: { campaignId, ...contact } });
  expect(response.ok()).toBe(true);
}

async function signedInContext(browser: Browser, email: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext();
  const other = await context.newPage();
  await signInAs(other, email);
  await expect(other).toHaveURL(/\/today$/);
  return { page: other, close: () => context.close() };
}

/** JustCall reports a finished call, signed, with no session. */
async function postCall(justcall: APIRequestContext, call: { phone: string; agentEmail: string; notes: string }) {
  const body = callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, {
    id: Math.floor(Math.random() * 1e9),
    contactNumber: `1${call.phone}`,
    agentEmail: call.agentEmail,
    direction: "Outgoing",
    notes: call.notes,
  });
  const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
  expect(response.status()).toBe(200);
}

function callItem(page: Page, phone: string) {
  return page.locator("[data-call-item]").filter({ hasText: formatted(phone) });
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

test("an admin imports a Sales Dialer campaign: new numbers become New leads, a known one is only recorded, and a waiting call goes to its new lead", async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const agent = await createRep(page, testInfo, "agent");
  const knownPhone = uniquePhone();
  const known = await createLead(page, { name: `Campaign known ${testInfo.project.name} ${letters()}`, phone: knownPhone });
  const waiting = uniquePhone();
  const fresh = uniquePhone();
  const waitingOrg = `Campaign waiting ${testInfo.project.name} ${letters()}`;
  const freshOrg = `Campaign fresh ${testInfo.project.name} ${letters()}`;
  const campaignName = `Import ${testInfo.project.name} ${letters()}`;

  // A call to a number no lead has: on Review, waiting.
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    await postCall(justcall, { phone: waiting, agentEmail: agent.email, notes: "Asked about the pricing." });
  } finally {
    await justcall.dispose();
  }

  // The campaign, loaded in JustCall directly: two new numbers and one the CRM has.
  const campaign = await dialerCampaign(page, campaignName, [agent.email]);
  await dialerContact(page, campaign.id, { phone: waiting, name: "Ann Lee", company: waitingOrg, email: "ann@example.org" });
  await dialerContact(page, campaign.id, { phone: fresh, name: "Bo Diaz", company: freshOrg });
  await dialerContact(page, campaign.id, { phone: knownPhone, name: "Someone else", company: "A different name" });

  await signInAsAdmin(page);
  await page.goto("/review?reason=unmatched_call");
  await expect(callItem(page, waiting)).toContainText(`matched no organization`);

  // Settings → JustCall.
  await page.goto("/settings");
  await page.getByRole("link", { name: /^JustCall/ }).click();
  await expect(page).toHaveURL(/\/settings\/justcall$/);
  await expect(page.getByRole("heading", { level: 1, name: "JustCall" })).toBeVisible();
  await expect(page.getByText("Running the import again adds only what's new.")).toBeVisible();
  const select = page.locator("[data-campaign-import-select]");
  await expect(async () => {
    await select.selectOption(String(campaign.id), { timeout: 2_000 });
    await expect(page.getByText(`JustCall assigns it to ${agent.name}.`)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expectNoHorizontalOverflow(page);

  await page.locator("[data-campaign-import-run]").click();
  const panel = page.locator("[data-campaign-import-result]");
  await expect(panel.locator("[data-campaign-import-summary]")).toHaveText("Created 2 leads, 1 already here, skipped 0.", {
    timeout: 60_000,
  });
  await expect(panel).toContainText(`New leads go to ${agent.name}`);
  await expect(panel.locator("[data-campaign-import-calls]")).toHaveAttribute("data-campaign-import-calls", "1");

  const created = panel.locator('[data-campaign-import-list="created"]');
  await created.locator("summary").click();
  await expect(created.locator('[data-campaign-import-item="created"]')).toHaveCount(2);
  const already = panel.locator('[data-campaign-import-list="already"]');
  await already.locator("summary").click();
  await expect(already.locator('[data-campaign-import-item="already"]')).toContainText(`Already in the CRM as “${known.name}”`);
  await expectNoHorizontalOverflow(page);

  // The new lead for the waiting number: New, assigned to the agent, the import and the call on it.
  await created.getByRole("link", { name: waitingOrg }).click();
  await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { level: 1, name: waitingOrg })).toBeVisible();
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Imported from Sales Dialer campaign “${campaignName}” by`);
  await expect(timeline).toContainText(`attached by the import of Sales Dialer campaign “${campaignName}”`);
  await expect(page.locator("[data-lead-calls]")).toContainText("Asked about the pricing.");
  await expectNoHorizontalOverflow(page);

  // On Organizations: both new leads New, the agent's.
  for (const phone of [waiting, fresh]) {
    await page.goto(`/organizations?q=${phone}`);
    const row = page.locator("[data-lead-row]").first();
    await expect(row.locator('[data-cell="status"]')).toHaveText("New");
    await expect(row).toContainText(agent.name);
  }

  // The known lead: unchanged, only recorded as in the campaign.
  await page.goto(`/organizations/${known.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: known.name })).toBeVisible();
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Found in Sales Dialer campaign “${campaignName}”`);

  // The waiting call left Review.
  await page.goto("/review?reason=unmatched_call");
  await expect(page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
  await expect(callItem(page, waiting)).toHaveCount(0);
});

test("the rep who made a call that matched nothing creates a lead from it on Review; another rep doesn't see the call", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const agent = await createRep(page, testInfo, "caller");
  const other = await createRep(page, testInfo, "other");
  const number = uniquePhone();

  const justcall = await playwright.request.newContext({ baseURL });
  try {
    await postCall(justcall, { phone: number, agentEmail: agent.email, notes: "Wants a callback on Monday." });
  } finally {
    await justcall.dispose();
  }

  // Another rep: not on their Review at all.
  const otherRep = await signedInContext(browser, other.email);
  try {
    await otherRep.page.goto("/review");
    await expect(otherRep.page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
    await expect(otherRep.page.getByText(formatted(number))).toHaveCount(0);
    // Settings → JustCall is for admins: a rep sees no import.
    await otherRep.page.goto("/settings/justcall");
    await expect(otherRep.page.getByRole("heading", { level: 2, name: "Admins only" })).toBeVisible();
    await expect(otherRep.page.locator("[data-campaign-import-run]")).toHaveCount(0);
  } finally {
    await otherRep.close();
  }

  // The rep who made the call, on this project's device.
  await signInAs(page, agent.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/review?reason=unmatched_call");
  const item = callItem(page, number);
  await expect(item.locator('[data-call-field="contact"]')).toHaveText("Pat Doe");
  await expectNoHorizontalOverflow(page);
  await item.locator("[data-create-lead-from-call]").click();
  await expect(toasts(page)).toContainText("Created Pat Doe from the call.");
  await expect(callItem(page, number)).toHaveCount(0);

  // The lead: New, the rep's, the call on it.
  await page.goto(`/organizations?q=${number}`);
  const row = page.locator("[data-lead-row]").first();
  await expect(row.locator('[data-cell="status"]')).toHaveText("New");
  await expect(row).toContainText("Pat Doe");
  await row.getByRole("link", { name: "Pat Doe" }).first().click();
  await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]+/);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Created from a JustCall call to ${formatted(number)} by ${agent.name}.`);
  await expect(page.locator("[data-lead-calls]")).toContainText("Wants a callback on Monday.");
  await expectNoHorizontalOverflow(page);
});
