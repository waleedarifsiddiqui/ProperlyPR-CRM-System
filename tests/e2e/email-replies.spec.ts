import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { fakeGoogleState, SHARED_EMAIL } from "./helpers/shared-mailbox";

/**
 * Replies into the CRM (unit 5.4, docs/done/email-replies.md), on a phone and
 * on a desktop, against the fake Google at /api/test/google, whose pretend
 * inbox for hunza.k@properlypr.com takes emails from the test
 * (`test/inbox`). The "mailbox" setup project has connected the shared
 * mailbox with both permissions (shared-mailbox.setup.ts checks Google was
 * asked for gmail.readonly and that Settings says replies are read). The e2e
 * server runs without the timer (DISABLE_SCHEDULED_JOBS=1); each test reads
 * the inbox when it wants to (POST /api/test/jobs), or with Run now.
 *
 * - A rep emails a lead from the CRM; the lead replies in that thread: the
 *   reply is on the open record's timeline without a reload ("Reply from …",
 *   the text without the quoted mail, the attachment by name), and the rep's
 *   bell counts "<name> replied". Reply opens the compose panel with To and
 *   "Re: …"; the fake Gmail receives it in the same thread.
 * - An email from an address on no lead is on Review for admins (not for a
 *   rep); attaching it to a lead puts it on that lead's timeline. Settings
 *   shows when the inbox was last checked and the jobs card's Run now works.
 * - Nothing scrolls sideways at any step.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function makeRep(page: Page, label: string, testInfo: TestInfo) {
  const email = `reply.${label}.${testInfo.project.name[0]}${letters(5)}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email, name: `Reply Rep ${letters(4)}`, role: "rep", status: "approved" } })).ok()).toBe(true);
  return { email, shown: email.split("@")[0] };
}

/** An email arriving in hunza.k@properlypr.com's inbox at the fake Gmail. */
async function deliver(request: APIRequestContext, mail: Record<string, unknown>): Promise<{ id: string; threadId: string; messageId: string }> {
  const response = await request.post("/api/test/google/test/inbox", { data: { account: SHARED_EMAIL, ...mail } });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { id: string; threadId: string; messageId: string };
}

/** The inbox poll, now (as the timer would run it). */
async function readInbox(request: APIRequestContext) {
  const response = await request.post("/api/test/jobs", { data: { name: "mailbox.poll" } });
  expect(response.ok()).toBe(true);
  const outcome = (await response.json()) as { ran: boolean; ok?: boolean; result?: { status: string } };
  expect(outcome).toMatchObject({ ran: true, ok: true, result: { status: "checked" } });
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

function bellCount(page: Page): Locator {
  return page.locator("[data-bell]:visible").locator("[data-bell-count]");
}

async function openRecord(page: Page, lead: Fixture) {
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** Clicks near a button's left edge (on a phone, `next dev` draws its badge in the bottom-right corner). */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

test("a reply to a CRM email is on the timeline live, the rep's bell counts it, and Reply goes into the same thread", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Rpl${letters()}`;
  const rep = await makeRep(page, "thread", testInfo);
  const address = `e2e.reply.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Replies ${testInfo.project.name}`, repEmail: rep.email, email: address });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await openRecord(page, lead);

  // The rep emails the lead from the CRM.
  const subject = `Spring feature ${tag}`;
  await expect(async () => {
    await page.locator("[data-email-compose]").first().click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(composer(page).locator("[data-email-send]")).toBeEnabled();
  await composer(page).getByLabel("Subject").fill(subject);
  await composer(page).getByLabel("Message").fill("Hi,\n\nWould you like a feature?");
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${address}`);
  const sent = (await fakeGoogleState(page.request)).sent.find((m) => m.subject === subject)!;
  expect(sent).toBeTruthy();
  const sentThread = (sent as unknown as { threadId: string }).threadId;
  const sentMessageId = sent.headers["message-id"];
  await expect(bellCount(page)).toHaveCount(0);

  // The lead replies in that thread, quoting the CRM's email, with an attachment.
  const reply = await deliver(page.request, {
    from: `Test Person <${address}>`,
    subject: `Re: ${subject}`,
    text: `Yes please, ${tag}.\nTest\n\nOn Mon, Dec 28, 2026 at 10:00 AM ProperlyPR <${SHARED_EMAIL}> wrote:\n> Hi,\n> Would you like a feature?`,
    inReplyTo: sentMessageId,
    references: sentMessageId,
    attachments: ["brochure.pdf"],
  });
  expect(reply.threadId).toBe(sentThread);
  await readInbox(page.request);

  // Rule 4: on the open record without a reload; the rep's bell counts it.
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Reply from Test Person <${address}>: 'Re: ${subject}'`, { timeout: 15_000 });
  const body = timeline.locator("[data-received-email]").first();
  await expect(body.locator("[data-received-email-text]")).toHaveText(`Yes please, ${tag}.\nTest`);
  await expect(body).not.toContainText("Would you like a feature?");
  await expect(body.locator("[data-received-email-attachments]")).toContainText("brochure.pdf");
  await expect(bellCount(page)).toHaveText("1", { timeout: 15_000 });
  await page.locator("[data-bell]:visible").click();
  const row = page.locator('dialog[data-bell-panel][open] li[data-notification-kind="email_reply"]');
  await expect(row).toContainText("Test Person replied");
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[data-bell-panel][open]")).toHaveCount(0);

  // Rule 5: Reply opens the compose panel with To and "Re: …", and it goes into the same Gmail thread.
  await expect(async () => {
    await page.locator("[data-reply-to-email]").first().click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const panel = composer(page);
  await expect(panel.getByRole("heading", { name: `Reply to ${lead.name}` })).toBeVisible();
  await expect(panel.locator("[data-email-to]")).toContainText(address);
  await expect(panel.getByLabel("Subject")).toHaveValue(`Re: ${subject}`);
  await expect(panel.locator("[data-email-send]")).toBeEnabled();
  await panel.getByLabel("Message").fill("Great, here are the details.");
  await expectNoHorizontalOverflow(page);
  await tap(panel.getByRole("button", { name: "Send", exact: true }));
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  const repliesSent = async () => (await fakeGoogleState(page.request)).sent.filter((m) => m.subject === `Re: ${subject}`);
  await expect.poll(async () => (await repliesSent()).length).toBe(1);
  const answered = await repliesSent();
  const threaded = answered[0] as unknown as { threadId: string; askedThreadId: string | null };
  expect(threaded.askedThreadId).toBe(sentThread);
  expect(threaded.threadId).toBe(sentThread);
  expect(answered[0].headers["in-reply-to"]).toBe(reply.messageId);
  expect(answered[0].to).toContain(address);
  await expect(timeline).toContainText(`Email sent by ${rep.shown}: “Re: ${subject}”`);
});

test("an email from an address on no lead is on Review for admins; attaching it puts it on the lead; Settings shows the inbox checks", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Rvw${letters()}`;
  const rep = await makeRep(page, "review", testInfo);
  const lead = await fixture(page, {
    name: `${tag} Attach ${testInfo.project.name}`,
    repEmail: rep.email,
    email: `e2e.attach.${tag}.${testInfo.project.name}@example.org`.toLowerCase(),
  });
  const stranger = `new.person.${tag}.${testInfo.project.name}@example.net`.toLowerCase();
  const subject = `About our charity ${tag}`;
  await deliver(page.request, { from: `New Person <${stranger}>`, subject, text: `We would like to talk, ${tag}.` });
  await readInbox(page.request);

  // A rep doesn't see it on Review.
  const repContext = await browser.newContext();
  try {
    const repPage = await repContext.newPage();
    await signInAs(repPage, rep.email);
    await expect(repPage).toHaveURL(/\/today$/);
    await repPage.goto("/review");
    await expect(repPage.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
    await expect(repPage.locator("[data-email-item]")).toHaveCount(0);
  } finally {
    await repContext.close();
  }

  await signInAs(page, E2E_ADMIN_EMAIL);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/review?reason=email_unmatched");
  const item = page.locator("li[data-email-item]", { hasText: stranger });
  await expect(item).toBeVisible();
  await expect(item).toContainText(`Email from New Person <${stranger}>: '${subject}'`);
  await expect(item.locator("[data-email-snippet]")).toHaveText(`We would like to talk, ${tag}.`);
  await expectNoHorizontalOverflow(page);

  await expect(async () => {
    await item.getByRole("button", { name: "Attach to lead" }).click({ timeout: 2_000 });
    await expect(item.getByLabel("Search organizations to attach the email to")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await item.getByLabel("Search organizations to attach the email to").fill(lead.name);
  await item.getByRole("button", { name: `Attach to ${lead.name}` }).click();
  await expect(toasts(page)).toContainText(`Attached the email to ${lead.name}.`);
  await expect(page.locator("li[data-email-item]", { hasText: stranger })).toHaveCount(0);

  await openRecord(page, lead);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Reply from New Person <${stranger}>: '${subject}'`);
  await expect(timeline).toContainText("Attached from Review by");
  await expect(timeline.locator("[data-received-email-text]").first()).toHaveText(`We would like to talk, ${tag}.`);
  await expectNoHorizontalOverflow(page);

  // Settings: when the inbox was last checked (PKT), and Run now on the jobs card.
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  const card = page.locator("section[data-shared-mailbox]");
  await expect(card.locator('[data-inbox-reading="on"]')).toBeVisible();
  await expect(card.locator("[data-inbox-last-checked]")).toHaveText(/^Inbox last checked [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} (AM|PM) PKT\.$/);
  const job = page.locator('[data-scheduled-jobs] li[data-job="mailbox.poll"]');
  await expect(job).toBeVisible();
  await expect(async () => {
    await job.getByRole("button", { name: "Run now" }).click({ timeout: 2_000 });
    await expect(toasts(page)).toContainText(`Read replies from ${SHARED_EMAIL}:`, { timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  await expect(job.locator("[data-job-last-run]")).toContainText("with Run now");
  await expectNoHorizontalOverflow(page);
});
