import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.12, "Leaving outreach automatically", on a phone and on a desktop,
 * against the fake JustCall and fake Instantly (playwright.config.ts points
 * both there; never the real APIs).
 *
 * - A lead in JustCall and in an Instantly campaign is marked do not call
 *   from its record: within seconds, without a reload, the JustCall row says
 *   "Not in JustCall" and the Instantly row that it left the campaign; the
 *   timeline has the CRM's rows; the fakes received the deletes.
 * - When JustCall refuses the delete, the row says the removal failed (in
 *   red), the admin finds it on Review and on Settings → Leaving outreach,
 *   and Retry takes it out.
 * - Nothing scrolls sideways at any step.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type JustCallRequest = { method: string; path: string; query: Record<string, string> };
type InstantlyState = { requests: { method: string; path: string }[]; leads: { id: string; email: string; campaign: string | null }[] };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `849${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

/** A lead that was exported to JustCall and added to an Instantly campaign. */
async function leadInBoth(page: Page, testInfo: TestInfo, label: string, repEmail: string | null) {
  const tag = `Lvo${letters()}`;
  const project = testInfo.project.name;
  const phone = randomPhone();
  const email = `e2e.${label}.${tag}.${project}@example.org`.toLowerCase();
  const campaignName = `Leaving ${tag} ${project}`;
  const created = await page.request.post("/api/test/instantly/test/campaigns", { data: { campaigns: [{ name: campaignName }] } });
  expect(created.ok()).toBe(true);
  const [campaign] = ((await created.json()) as { campaigns: { id: string }[] }).campaigns;
  const added = await page.request.post("/api/test/instantly/test/leads", { data: { leads: [{ email, campaign: campaign.id }] } });
  expect(added.ok()).toBe(true);
  const contactResponse = await page.request.post("/api/test/justcall/test/contacts", {
    data: { first_name: "Test", last_name: "Contact", contact_number: `+1${phone}` },
  });
  expect(contactResponse.ok()).toBe(true);
  const { contact } = (await contactResponse.json()) as { contact: { id: number } };
  const response = await page.request.post("/api/test/fixtures", {
    data: {
      name: `${tag} ${label} ${project}`,
      status: "interested",
      phone,
      email,
      ...(repEmail ? { repEmail } : {}),
      justcallContactId: String(contact.id),
      instantlyCampaign: { id: campaign.id, name: campaignName },
    },
  });
  expect(response.ok()).toBe(true);
  const lead = (await response.json()) as Fixture;
  return { lead, contactId: contact.id, campaign: { id: campaign.id, name: campaignName }, email };
}

async function justCallDeletes(page: Page, contactId: number): Promise<JustCallRequest[]> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  const { requests } = (await response.json()) as { requests: JustCallRequest[] };
  return requests.filter((r) => r.method === "DELETE" && r.query.id === String(contactId));
}

async function instantlyState(page: Page): Promise<InstantlyState> {
  const response = await page.request.get("/api/test/instantly/test/state");
  expect(response.ok()).toBe(true);
  return (await response.json()) as InstantlyState;
}

async function markDoNotCall(page: Page, name: string) {
  await expect(async () => {
    await page.getByRole("button", { name: "Mark do not call" }).first().click({ timeout: 2_000 });
    await expect(page.getByRole("group", { name: `Mark ${name} do not call?` })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("group", { name: `Mark ${name} do not call?` }).getByRole("button", { name: "Mark do not call" }).click();
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
}

test("marking a lead do not call takes it out of JustCall and its Instantly campaign, live", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const repEmail = `lvo.rep.${testInfo.project.name}.${letters()}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: repEmail, role: "rep", status: "approved" } })).ok()).toBe(true);
  const { lead, contactId, campaign, email } = await leadInBoth(page, testInfo, "live", repEmail);

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const justcallRow = page.locator("[data-justcall-row]");
  const instantlyRow = page.locator("[data-instantly-row]");
  await expect(justcallRow).toContainText("In JustCall since");
  await expect(instantlyRow.locator(`[data-instantly-campaign="${campaign.id}"]`)).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await markDoNotCall(page, lead.name);

  // Within seconds, without a reload: both rows say it is out.
  await expect(justcallRow.locator('[data-removal-state="done"]')).toContainText(/Removed from JustCall on .+ ET: marked do not call\./, {
    timeout: 15_000,
  });
  await expect(justcallRow).toContainText("Not in JustCall");
  await expect(justcallRow).not.toContainText("In JustCall since");
  await expect(instantlyRow.locator('[data-removal-state="done"]')).toContainText(
    `Removed from Instantly campaign “${campaign.name}” on`,
    { timeout: 15_000 },
  );
  await expect(instantlyRow.locator(`[data-instantly-campaign="${campaign.id}"]`)).toHaveCount(0);
  await expect(instantlyRow.locator("[data-instantly-still-in]")).toHaveCount(0);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("CRM (automatic): Removed from JustCall: marked do not call.");
  await expect(timeline).toContainText(`CRM (automatic): Removed from Instantly campaign “${campaign.name}”: marked do not call.`);
  // Still do not call; a rep has no Retry (nothing failed anyway).
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(page.locator("[data-removal-retry]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The fakes received the deletes.
  expect(await justCallDeletes(page, contactId)).toHaveLength(1);
  const state = await instantlyState(page);
  expect(state.leads.filter((l) => l.email === email)).toEqual([]);
  expect(state.requests.filter((r) => r.method === "DELETE" && r.path.startsWith("leads/"))).not.toHaveLength(0);
});

test("a removal JustCall refuses shows as failed, goes on Review for an admin, and Retry takes it out", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const { lead, contactId } = await leadInBoth(page, testInfo, "failing", null);
  // JustCall refuses the delete three times (every attempt), then accepts.
  expect((await page.request.post("/api/test/justcall/test/fail-delete", { data: { id: contactId, times: 3 } })).ok()).toBe(true);

  await signInAsAdmin(page);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const justcallRow = page.locator("[data-justcall-row]");
  await expect(justcallRow).toContainText("In JustCall since");

  await markDoNotCall(page, lead.name);

  // The attempts are 2 and 5 seconds apart; then the row says it failed, in red, with Retry for an admin.
  const failed = justcallRow.locator('[data-removal-state="failed"]');
  await expect(failed).toContainText(/Removal from JustCall failed \(.+\); remove it in JustCall by hand\./, { timeout: 30_000 });
  await expect(justcallRow).toContainText("In JustCall since");
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("CRM (automatic): Removal from JustCall failed");
  await expectNoHorizontalOverflow(page);
  expect(await justCallDeletes(page, contactId)).toHaveLength(3);
  // Instantly's removal went through on its own.
  await expect(page.locator("[data-instantly-row] [data-removal-state='done']")).toBeVisible({ timeout: 15_000 });

  // Review (admins): the item, with what to do.
  await page.goto("/review?reason=removal_failed");
  const item = page.locator("li", { has: page.getByText(lead.name, { exact: true }) }).filter({ has: page.locator("[data-removal-failed]") });
  await expect(item).toBeVisible();
  await expect(item.locator('[data-removal-failed="justcall"]')).toHaveText("May still be in JustCall");
  await expect(item).toContainText("The CRM couldn't remove this lead from JustCall");
  await expectNoHorizontalOverflow(page);

  // Settings → Leaving outreach lists it as failed.
  await page.goto("/settings/outreach-removals");
  await expect(page.getByRole("heading", { level: 1, name: "Leaving outreach" })).toBeVisible();
  const listed = page.locator('[data-removal-row="failed"][data-removal-target="justcall"]', { hasText: lead.name });
  await expect(listed).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Retry from the record: it goes through, the row says so, and the Review item is settled.
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await justcallRow.getByRole("button", { name: "Retry" }).click();
  await expect(justcallRow.locator('[data-removal-state="done"]')).toContainText("Removed from JustCall on", { timeout: 15_000 });
  await expect(justcallRow).toContainText("Not in JustCall");
  await expectNoHorizontalOverflow(page);
  expect(await justCallDeletes(page, contactId)).toHaveLength(4);
  await page.goto("/review?reason=removal_failed");
  await expect(page.locator("li", { has: page.getByText(lead.name, { exact: true }) }).filter({ has: page.locator("[data-removal-failed]") })).toHaveCount(0);
});
