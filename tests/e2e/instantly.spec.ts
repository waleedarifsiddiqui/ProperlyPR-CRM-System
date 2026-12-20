import { randomUUID } from "node:crypto";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.7: Instantly's events in the CRM, on a phone and on desktop, against
 * the fake Instantly at /api/test/instantly (playwright.config.ts points
 * INSTANTLY_API_BASE_URL there).
 *
 * - An admin opens Settings → Instantly and connects the webhooks; the fake
 *   keeps the secret header the CRM gave it and sends it with each delivery,
 *   as Instantly does.
 * - With the lead's record open, a reply moves the status to Email requested
 *   and lands on the timeline as Instantly, without a reload.
 * - An unsubscribe marks the lead do not email: the Email button (the
 *   CRM's own compose panel since unit 2.10; never a mailto: link) disappears and the record says why, live; the address is removed from the
 *   fake's campaigns. The admin can clear the mark with a reason.
 * - A rep sees "Admins only" on Settings → Instantly.
 * - Nothing scrolls sideways at any step.
 *
 * The phone and desktop projects run in parallel against one fake with one
 * connection, so the connect step accepts a connection the other made.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

/** Short words with spaces: the organization's name shows in tables shared with other tests. */
function suffix(testInfo: TestInfo): string {
  return `${testInfo.project.name} ${Date.now().toString(36)} ${Math.floor(Math.random() * 1296).toString(36)}`;
}

async function fixture(page: Page, name: string, email: string): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads, which would pause this one.
  const response = await page.request.post("/api/test/fixtures", { data: { name, status: "new", email, phone: null } });
  expect(response.ok()).toBe(true);
  return (await response.json()) as Fixture;
}

async function deliver(page: Page, payload: Record<string, unknown>) {
  const response = await page.request.post("/api/test/instantly/test/deliver", { data: { payload } });
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { deliveries: { status: number; body: { ok?: boolean; outcome?: string } }[] };
  expect(body.deliveries.length, "the fake has a connected webhook").toBeGreaterThan(0);
  for (const d of body.deliveries) expect(d.status).toBe(200);
  return body.deliveries;
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

test("an admin connects Instantly; a reply and an unsubscribe land live on the open record", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const tag = suffix(testInfo);
  const email = `e2e.instantly.${tag.replace(/ /g, ".")}@example.org`.toLowerCase();
  const campaign = randomUUID();
  const org = await fixture(page, `Instantly Target ${tag}`, email);
  // The same address is a lead in one of Instantly's campaigns.
  const seeded = await page.request.post("/api/test/instantly/test/leads", { data: { leads: [{ email, campaign }] } });
  expect(seeded.ok()).toBe(true);

  await signInAsAdmin(page);
  await page.goto("/settings");
  await page.getByRole("link", { name: /^Instantly/ }).click();
  await expect(page).toHaveURL(/\/settings\/instantly$/);
  await expect(page.getByRole("heading", { level: 1, name: "Instantly" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Connect (or find the connection the other project's run made).
  const connected = page.locator('[data-instantly-connection="active"]');
  await expect(async () => {
    if (!(await connected.count())) {
      const connect = page.getByRole("button", { name: "Connect webhooks" });
      if (await connect.count()) await connect.click();
      await page.waitForTimeout(500);
      await page.reload();
    }
    await expect(connected).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(connected).toContainText("Active in Instantly");
  await expect(connected).toContainText("/api/instantly/webhook");
  await expect(page.getByRole("list", { name: "Events" })).toContainText("lead_unsubscribed");
  await expectNoHorizontalOverflow(page);

  // The lead's record, open and live.
  await page.goto(`/organizations/${org.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: org.name })).toBeVisible();
  await waitForLive(page);
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
  // Unit 2.10: the Email button opens the CRM's own compose panel; there is no mailto: link at all.
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  const mailto = page.locator("[data-email-compose]");
  await expect(mailto).toHaveCount(1);
  await expect(page.locator('[data-do-not-email="no"]')).toBeVisible();

  // A reply: Email requested, and the timeline names Instantly.
  const base = { workspace: randomUUID(), campaign_id: campaign, campaign_name: `E2E campaign ${tag}`, lead_email: email };
  const replyPayload = {
    ...base,
    timestamp: new Date().toISOString(),
    event_type: "reply_received",
    step: 1,
    variant: 1,
    reply_text_snippet: "Sounds good, send me the details",
    reply_text: "Sounds good, send me the details\n\nOn Mon, someone wrote:\n> hello",
  };
  const [reply] = await deliver(page, replyPayload);
  expect(reply.body).toMatchObject({ ok: true, outcome: "processed" });
  const statusRegion = page.getByRole("region", { name: "Status and work" });
  await expect(statusRegion).toContainText("Email requested");
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("Instantly moved it from New to");
  await expect(timeline).toContainText("Replied: Sounds good, send me the details");

  // The same delivery again is logged as a repeat and changes nothing.
  const [repeat] = await deliver(page, replyPayload);
  expect(repeat.body).toMatchObject({ ok: true, outcome: "ignored" });

  // An open: a timeline entry only.
  await deliver(page, { ...base, timestamp: new Date().toISOString(), event_type: "email_opened", step: 1, variant: 1 });
  await expect(timeline).toContainText("Instantly: Email opened");

  // An unsubscribe: do not email, no Email button, live.
  const [unsubscribe] = await deliver(page, { ...base, timestamp: new Date().toISOString(), event_type: "lead_unsubscribed" });
  expect(unsubscribe.body).toMatchObject({ ok: true, outcome: "processed" });
  await expect(page.locator('[data-do-not-email="yes"]')).toContainText(/^Do not email · unsubscribed on /);
  await expect(mailto).toHaveCount(0);
  await expect(timeline).toContainText("Instantly: Unsubscribed");
  await expect(statusRegion).toContainText("Email requested");
  // Calls aren't affected: no do-not-call banner.
  await expect(page.getByRole("note", { name: "Do not call" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true), "the page was reloaded").toBe(true);

  // Instantly was asked to remove the address from its campaigns.
  await expect
    .poll(
      async () => {
        const state = (await (await page.request.get("/api/test/instantly/test/state")).json()) as { leads: { email: string }[] };
        return state.leads.filter((l) => l.email === email).length;
      },
      { timeout: 15_000 },
    )
    .toBe(0);

  // The admin clears it, with a reason; the Email button comes back.
  await page.getByRole("button", { name: "Clear do not email" }).click();
  await page.getByLabel("Reason (required)").fill("They wrote back asking for the brochure");
  await expectNoHorizontalOverflow(page);
  await page.getByRole("button", { name: "Clear do not email" }).click();
  await expect(page.locator('[data-do-not-email="no"]')).toBeVisible();
  await expect(mailto).toHaveCount(1);
  await expect(timeline).toContainText("cleared do not email");

  // The deliveries are in the log on Settings → Instantly.
  await page.goto("/settings/instantly");
  await expect(page.getByRole("list", { name: "Latest deliveries" })).toContainText(email);
  await expectNoHorizontalOverflow(page);
});

test("a rep sees Admins only on Settings → Instantly", async ({ page }, testInfo) => {
  const email = `e2e.instantlyrep.${testInfo.project.name}.${Date.now().toString(36)}@properlypr.com`;
  const created = await page.request.post("/api/test/users", { data: { email, name: "Ivy Rep" } });
  expect(created.ok()).toBe(true);
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);

  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Instantly/ })).toHaveCount(0);

  await page.goto("/settings/instantly");
  await expect(page.getByRole("heading", { level: 2, name: "Admins only" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect webhooks" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Latest deliveries" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
