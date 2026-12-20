import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.9, replies from Instantly campaigns, on a phone and on a desktop,
 * against the fake Instantly at /api/test/instantly (playwright.config.ts
 * points INSTANTLY_API_BASE_URL there; never the real API).
 *
 * - An admin connects the webhooks and assigns the campaign to a rep;
 *   Settings → Instantly shows the campaign's sending mailbox.
 * - The rep has the lead's record open. A reply_received delivery arrives:
 *   the Instantly conversation (the campaign's email and the lead's reply)
 *   appears live, without a reload.
 * - The rep presses Reply: the compose panel is From the campaign mailbox, To
 *   the lead's address, "Re: …"; Send goes to Instantly's reply endpoint with
 *   exactly that, and the reply shows in the conversation and the timeline.
 * - A second reply is written; meanwhile the lead unsubscribes. Send is
 *   refused by the server and Instantly receives nothing more; the Reply
 *   button is gone.
 * - A do-not-email lead's conversation (read with "Check Instantly") has no
 *   Reply button and says why.
 * - Nothing scrolls sideways at any step, the compose panel open included.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type FakeState = { requests: { method: string; path: string; body: unknown }[] };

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

async function deliver(page: Page, payload: Record<string, unknown>) {
  const response = await page.request.post("/api/test/instantly/test/deliver", { data: { payload } });
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { deliveries: { status: number; body: { ok?: boolean; outcome?: string } }[] };
  expect(body.deliveries.length, "the fake has a connected webhook").toBeGreaterThan(0);
  for (const d of body.deliveries) expect(d.status).toBe(200);
  return body.deliveries;
}

/** The campaign's first email and the lead's reply to it, in the fake Instantly. */
async function seedConversation(page: Page, campaignId: string, mailbox: string, address: string, replyText: string) {
  const thread = randomUUID();
  const first = new Date(Date.now() - 2 * 3600_000).toISOString();
  const second = new Date(Date.now() - 3600_000).toISOString();
  const response = await page.request.post("/api/test/instantly/test/emails", {
    data: {
      emails: [
        {
          thread_id: thread,
          campaign_id: campaignId,
          lead: address,
          eaccount: mailbox,
          from_address_email: mailbox,
          to_address_email_list: address,
          subject: "A grant for your food bank",
          body: { text: "Hello, we help food banks with press coverage." },
          ue_type: 1,
          step: 1,
          timestamp_email: first,
        },
        {
          thread_id: thread,
          campaign_id: campaignId,
          lead: address,
          eaccount: mailbox,
          from_address_email: address,
          to_address_email_list: mailbox,
          subject: "Re: A grant for your food bank",
          body: { text: `${replyText}\n\nOn Mon, outreach wrote:\n> Hello, we help food banks` },
          ue_type: 2,
          timestamp_email: second,
        },
      ],
    },
  });
  expect(response.ok()).toBe(true);
  const [, reply] = ((await response.json()) as { emails: { id: string }[] }).emails;
  return { replyId: reply.id };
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

/**
 * Clicks a compose-panel button near its left edge: on a phone the panel
 * fills the screen and its footer buttons sit in the bottom-right corner,
 * under the badge `next dev` draws there (as in email.spec.ts).
 */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

test("a reply shows live on the record; the rep replies through Instantly; a do-not-email lead can't be replied to", async ({
  page,
  browser,
}, testInfo: TestInfo) => {
  test.setTimeout(180_000);
  const tag = `Ixr${letters()}`;
  const project = testInfo.project.name;
  const mailbox = `outreach.${tag}.${project}@mail.example.org`.toLowerCase();
  const campaignName = `E2E Replies ${tag} ${project}`;
  const created = await page.request.post("/api/test/instantly/test/campaigns", {
    data: { campaigns: [{ name: campaignName, email_list: [mailbox] }] },
  });
  expect(created.ok()).toBe(true);
  const [campaign] = ((await created.json()) as { campaigns: { id: string }[] }).campaigns;

  const repEmail = `ixr.rep.${project}.${letters()}@properlypr.com`;
  const repName = `Reply Rep ${tag}`;
  expect((await page.request.post("/api/test/users", { data: { email: repEmail, name: repName, role: "rep", status: "approved" } })).ok()).toBe(true);
  const mail = (label: string) => `e2e.${label}.${tag}.${project}@example.org`.toLowerCase();
  const record = await fixture(page, { name: `${tag} Replies ${project}`, repEmail, email: mail("record") });
  const dne = await fixture(page, { name: `${tag} Unsubscribed ${project}`, repEmail, email: mail("dne"), doNotEmail: true });
  const { replyId } = await seedConversation(page, campaign.id, mailbox, mail("record"), "Yes, please send the details");
  await seedConversation(page, campaign.id, mailbox, mail("dne"), "Tell me more");

  // The admin: webhooks connected (or the other project's connection found), the campaign assigned to the rep.
  const admin = await adminContext(browser);
  try {
    await admin.page.goto("/settings/instantly");
    const connected = admin.page.locator('[data-instantly-connection="active"]');
    await expect(async () => {
      if (!(await connected.count())) {
        const connect = admin.page.getByRole("button", { name: "Connect webhooks" });
        if (await connect.count()) await connect.click();
        await admin.page.waitForTimeout(500);
        await admin.page.reload();
      }
      await expect(connected).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    const row = admin.page.locator(`[data-instantly-campaign-row="${campaign.id}"]`);
    await expect(row).toContainText(campaignName);
    // Unit 2.9: the campaign's sending mailbox, the one replies go out from.
    await expect(row.locator("[data-campaign-mailboxes]")).toHaveText(`Sends from: ${mailbox}`);
    await expectNoHorizontalOverflow(admin.page);
    await expect(async () => {
      await row.getByRole("button", { name: `Assign reps to ${campaignName}` }).click({ timeout: 2_000 });
      await expect(admin.page.getByRole("dialog", { name: `Reps for ${campaignName}` })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    const dialog = admin.page.getByRole("dialog", { name: `Reps for ${campaignName}` });
    await dialog.getByRole("checkbox", { name: repName }).check();
    await dialog.getByRole("button", { name: "Save reps" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.locator("[data-campaign-reps]")).toHaveText(`Rep: ${repName}`);
  } finally {
    await admin.close();
  }

  // The rep, on the lead's record, open and live.
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${record.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: record.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
  const conversation = page.locator(`[data-lead-conversation="${record.leadId}"]`);
  await expect(conversation).toContainText("No campaign emails with this lead yet.");
  await expectNoHorizontalOverflow(page);

  // Instantly delivers the reply: the conversation appears live, oldest first.
  const [delivered] = await deliver(page, {
    timestamp: new Date().toISOString(),
    event_type: "reply_received",
    workspace: randomUUID(),
    campaign_id: campaign.id,
    campaign_name: campaignName,
    lead_email: mail("record"),
    email_account: mailbox,
    email_id: replyId,
    reply_subject: "Re: A grant for your food bank",
    reply_text: "Yes, please send the details",
  });
  expect(delivered.body).toMatchObject({ ok: true, outcome: "processed" });
  const messages = conversation.locator("[data-conversation-message]");
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(0)).toHaveAttribute("data-conversation-kind", "campaign");
  await expect(messages.nth(0)).toContainText("Campaign email, step 1");
  await expect(messages.nth(0)).toContainText(`From ${mailbox} to ${mail("record")}`);
  const received = messages.nth(1);
  await expect(received).toHaveAttribute("data-conversation-kind", "reply");
  await expect(received).toContainText(`Reply from ${mail("record")}`);
  await expect(received.locator('[data-message-field="text"]')).toHaveText("Yes, please send the details");
  await expect(received.locator('[data-message-field="when"]')).toHaveText(/^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M ET$/);
  await expect(received).toContainText(`Campaign “${campaignName}”`);
  await expectNoHorizontalOverflow(page);

  // Reply: From the campaign mailbox, To the lead, "Re: …".
  await received.getByRole("button", { name: "Reply" }).click();
  const panel = page.locator('[data-email-composer="open"]');
  await expect(panel).toHaveAttribute("data-email-channel", "instantly");
  await expect(panel.getByRole("heading", { name: `Reply to ${record.name}` })).toBeVisible();
  await expect(panel.locator("[data-email-from]")).toContainText(mailbox);
  await expect(panel.locator("[data-email-from]")).toContainText("Instantly mailbox");
  await expect(panel.locator("[data-email-to]")).toContainText(mail("record"));
  await expect(panel.getByLabel("Subject")).toHaveValue("Re: A grant for your food bank");
  await expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
  await panel.getByRole("textbox", { name: "Message" }).fill("Hi,\nHere are the details.");
  await expectNoHorizontalOverflow(page);
  await tap(panel.getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Reply sent to ${mail("record")} from ${mailbox} through Instantly.`);
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);

  // Instantly received exactly the reply.
  let state = await fakeState(page);
  const sent = state.requests.filter((r) => r.path === "emails/reply" && (r.body as { reply_to_uuid?: string }).reply_to_uuid === replyId);
  expect(sent).toEqual([
    {
      method: "POST",
      path: "emails/reply",
      body: {
        reply_to_uuid: replyId,
        eaccount: mailbox,
        subject: "Re: A grant for your food bank",
        body: { text: "Hi,\nHere are the details.", html: "Hi,<br/>Here are the details." },
      },
    },
  ]);

  // The conversation and the timeline show it; the status is unchanged.
  await expect(messages).toHaveCount(3);
  await expect(messages.nth(2)).toHaveAttribute("data-conversation-kind", "crm_reply");
  await expect(messages.nth(2).locator('[data-message-field="heading"]')).toHaveText(/^Replied via Instantly by \S+/);
  await expect(messages.nth(2).locator('[data-message-field="text"]')).toHaveText("Hi,\nHere are the details.");
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(new RegExp(`Replied via Instantly \\(${mailbox.replace(/\./g, "\\.")}\\) by \\S+: “Re: A grant for your food bank”`));
  await expectNoHorizontalOverflow(page);

  // A second reply is written; meanwhile the lead unsubscribes. The server refuses the send.
  await received.getByRole("button", { name: "Reply" }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("textbox", { name: "Message" }).fill("One more thing");
  await deliver(page, {
    timestamp: new Date().toISOString(),
    event_type: "lead_unsubscribed",
    workspace: randomUUID(),
    campaign_id: campaign.id,
    campaign_name: campaignName,
    lead_email: mail("record"),
  });
  await expect(page.locator('[data-do-not-email="yes"]')).toBeVisible();
  await expect(received.getByRole("button", { name: "Reply" })).toHaveCount(0);
  await expect(conversation.locator("[data-conversation-blocked]")).toBeVisible();
  await tap(panel.getByRole("button", { name: "Send", exact: true }));
  await expect(panel.locator('[data-email-status="bad"]')).toContainText(/do not email|unsubscribed/i);
  state = await fakeState(page);
  expect(state.requests.filter((r) => r.path === "emails/reply" && (r.body as { reply_to_uuid?: string }).reply_to_uuid === replyId)).toHaveLength(1);
  await expectNoHorizontalOverflow(page);
  await tap(panel.getByRole("button", { name: "Discard", exact: true }));
  const confirm = page.getByRole("group", { name: "Discard this reply?" });
  if (await confirm.count()) await tap(confirm.getByRole("button", { name: "Discard", exact: true }));
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true), "the page was reloaded").toBe(true);

  // A do-not-email lead: its conversation (read with Check Instantly) has no Reply button and says why.
  await page.goto(`/organizations/${dne.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: dne.name })).toBeVisible();
  const dneConversation = page.locator(`[data-lead-conversation="${dne.leadId}"]`);
  await dneConversation.getByRole("button", { name: "Check Instantly" }).click();
  await expect(toasts(page)).toContainText("2 emails from Instantly added.");
  await expect(dneConversation.locator("[data-conversation-message]")).toHaveCount(2);
  await expect(dneConversation.locator('[data-conversation-kind="reply"]')).toContainText("Tell me more");
  await expect(dneConversation.getByRole("button", { name: "Reply" })).toHaveCount(0);
  await expect(dneConversation.locator("[data-conversation-blocked]")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  state = await fakeState(page);
  expect(state.requests.filter((r) => r.path === "emails/reply" && JSON.stringify(r.body).includes(mail("dne")))).toHaveLength(0);
});
