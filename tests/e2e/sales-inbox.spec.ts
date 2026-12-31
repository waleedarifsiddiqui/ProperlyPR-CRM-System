import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { KARACHI } from "../../src/lib/time";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { fakeGoogleState, SHARED_EMAIL } from "./helpers/shared-mailbox";

/**
 * The Sales inbox (unit 5.1, docs/done/inbox-templates.md 1–4 and
 * all-features.md 3 and 4), on a phone and on a desktop, with the browser in
 * Karachi, against the fake Google's pretend inbox for hunza.k@properlypr.com
 * (`test/inbox`, as in email-replies.spec.ts). The e2e server has no timer;
 * each test reads the inbox when it wants to (POST /api/test/jobs).
 *
 * - A rep: a reply from their lead arrives in the open inbox without a reload
 *   (another rep's lead's email never shows); the row has the sender, the
 *   subject, the first line and the lead; opening it shows the whole text and
 *   marks it read; Mark unread; Reply (5.4's compose panel) goes into the same
 *   Gmail thread and the email turns "Answered" with the reply in the thread;
 *   the Unanswered filter and the search; Open the lead opens the slide-over.
 * - An admin: every lead's email, the rep filter; an email that matched no
 *   lead stays on Review and never in the inbox; the old /emails-due address
 *   (no longer in the sidebar, unit 5.1b) opens the inbox's Emails due tab,
 *   with a rep's overdue email step "For" them.
 * - Emails due for a rep: their step opens the compose panel with its
 *   template; sending it completes the step and it leaves the list.
 * - No sideways scrolling at any step, and at 320 px on the phone.
 */

test.use({ timezoneId: KARACHI });

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A rep; the test sign-in names people after their address, so `shown` is the address's first part. */
async function makeRep(page: Page, label: string, testInfo: TestInfo) {
  const shown = `inbox${label}${testInfo.project.name[0]}${letters(5)}`;
  const email = `${shown}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email, name: shown, role: "rep", status: "approved" } })).ok()).toBe(true);
  return { email, shown };
}

async function deliver(request: APIRequestContext, mail: Record<string, unknown>): Promise<{ id: string; threadId: string; messageId: string }> {
  const response = await request.post("/api/test/google/test/inbox", { data: { account: SHARED_EMAIL, ...mail } });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { id: string; threadId: string; messageId: string };
}

async function readInbox(request: APIRequestContext) {
  const response = await request.post("/api/test/jobs", { data: { name: "mailbox.poll" } });
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ ran: true, ok: true, result: { status: "checked" } });
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

function row(page: Page, subject: string): Locator {
  return page.locator("li[data-inbox-email]", { hasText: subject });
}

function openPane(page: Page): Locator {
  return page.locator("article[data-inbox-open]");
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** Clicks near a button's left edge (on a phone, `next dev` draws its badge in the bottom-right corner). */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

/** Presses a button until the compose panel is there (it may need hydration first). */
async function openComposeWith(page: Page, button: Locator) {
  await expect(async () => {
    await button.click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/** On the phone, also checks the narrowest phone (320 px) and goes back to the project's size. */
async function expectFits(page: Page, isMobile: boolean) {
  await expectNoHorizontalOverflow(page);
  if (!isMobile) return;
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: size.height });
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize(size);
}

test("a rep's inbox: a reply arrives live, opening marks it read, Mark unread, Reply answers it in its thread, filters and Open the lead", async ({
  page,
  isMobile,
}, testInfo) => {
  test.setTimeout(180_000);
  const tag = `Inb${letters()}`;
  const rep = await makeRep(page, "own", testInfo);
  const other = await makeRep(page, "other", testInfo);
  const address = `e2e.inbox.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const otherAddress = `e2e.inbox.other.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Inbox ${testInfo.project.name}`, repEmail: rep.email, email: address });
  await fixture(page, { name: `${tag} Other ${testInfo.project.name}`, repEmail: other.email, email: otherAddress });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/sales-inbox");
  await expect(page.getByRole("heading", { level: 1, name: "Sales inbox" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Sales inbox" }).getByRole("link", { name: /Inbox/ })).toHaveAttribute("aria-current", "page");
  await waitForLive(page);
  await page.evaluate(() => ((window as unknown as { __noReload?: boolean }).__noReload = true));

  // The lead writes to hunza.k; so does another rep's lead.
  // Long, so the list's rows must cut it rather than widen the page (all-features rule 3).
  const subject = `Spring feature ${tag}: the volunteer drive, the March gala and the newsletter for supporters`;
  const first = await deliver(page.request, {
    from: `Test Person <${address}>`,
    subject,
    text: `Yes please, ${tag}.\nCall me on Tuesday.`,
    attachments: ["brochure.pdf"],
  });
  await deliver(page.request, { from: `Someone Else <${otherAddress}>`, subject: `Not yours ${tag}`, text: "Hello." });
  await readInbox(page.request);

  // Rule 1: in the open inbox without a reload; unread; sender, subject, first line, the lead.
  const item = row(page, subject);
  await expect(item).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  await expect(item).toHaveAttribute("data-read", "false");
  await expect(item.locator("[data-inbox-sender]")).toContainText("Test Person");
  await expect(item.locator("[data-inbox-subject]")).toHaveText(subject);
  await expect(item.locator("[data-inbox-first-line]")).toHaveText(`Yes please, ${tag}.`);
  await expect(item.locator("[data-inbox-lead]")).toHaveText(lead.name);
  await expect(item.locator("[data-inbox-rep]")).toHaveText(rep.shown);
  await expect(row(page, `Not yours ${tag}`)).toHaveCount(0);
  await expectFits(page, isMobile);

  // Rule 2: opening shows the whole text and marks it read (for this rep).
  await item.getByRole("link").click();
  const pane = openPane(page);
  await expect(pane.locator("[data-inbox-open-subject]")).toHaveText(subject);
  await expect(pane.locator("[data-inbox-open-from]")).toHaveText(`From Test Person <${address}>`);
  await expect(pane.locator("[data-inbox-open-text]")).toHaveText(`Yes please, ${tag}.\nCall me on Tuesday.`);
  await expect(pane.locator("[data-inbox-open-attachments]")).toContainText("brochure.pdf");
  await expect(pane.locator("[data-inbox-answered]")).toHaveText("Not answered yet");
  if (isMobile) {
    // One pane at a time on a phone: the list is hidden while the email is open.
    await expect(page.locator("[data-inbox-list]")).toBeHidden();
    await expect(pane.locator("[data-inbox-back]")).toBeVisible();
  } else {
    await expect(item).toHaveAttribute("data-read", "true");
  }
  await expectFits(page, isMobile);

  // Mark unread: back to the list, unread again.
  await expect(async () => {
    await pane.locator("[data-inbox-mark-unread]").click({ timeout: 2_000 });
    await expect(openPane(page)).toHaveCount(0, { timeout: 3_000 });
  }).toPass({ timeout: 15_000 });
  await expect(row(page, subject)).toHaveAttribute("data-read", "false");

  // Open it again and Reply: 5.4's compose panel, into the same Gmail thread.
  await row(page, subject).getByRole("link").click();
  await openComposeWith(page, openPane(page).locator("[data-reply-to-email]"));
  const panel = composer(page);
  await expect(panel.locator("[data-email-to]")).toContainText(address);
  await expect(panel.getByLabel("Subject")).toHaveValue(`Re: ${subject}`);
  await expect(panel.locator("[data-email-send]")).toBeEnabled();
  await panel.getByLabel("Message").fill(`Great, details below. ${tag}`);
  await expectNoHorizontalOverflow(page);
  await tap(panel.getByRole("button", { name: "Send", exact: true }));
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  await expect.poll(async () => (await fakeGoogleState(page.request)).sent.filter((m) => m.subject === `Re: ${subject}`).length).toBe(1);
  const sent = (await fakeGoogleState(page.request)).sent.find((m) => m.subject === `Re: ${subject}`) as unknown as { threadId: string };
  expect(sent.threadId).toBe(first.threadId);

  // Answered: on the open email, in its thread, and on the row.
  await expect(openPane(page).locator("[data-inbox-answered]")).toHaveText(/^Answered .+ PKT$/);
  const thread = openPane(page).locator("[data-inbox-thread]");
  await expect(thread.locator('[data-thread-message="sent"]')).toContainText(`Sent by ${rep.shown} from the CRM`);
  await expect(thread.locator('[data-thread-message="sent"]')).toContainText(`Great, details below. ${tag}`);
  await expect(thread.locator('[data-thread-current="true"]')).toHaveCount(1);
  await expectFits(page, isMobile);
  if (isMobile) await openPane(page).locator("[data-inbox-back]").click();
  await expect(row(page, subject)).toHaveAttribute("data-answered", "true");
  await expect(row(page, subject).locator("[data-inbox-answered-chip]")).toBeVisible();

  // Filters: Unanswered hides it; the search finds it by sender address and by subject.
  await page.locator('[data-filter="unanswered"]').click();
  await expect(page).toHaveURL(/unanswered=1/);
  await expect(row(page, subject)).toHaveCount(0);
  await page.locator('[data-filter="unanswered"]').click();
  await expect(row(page, subject)).toBeVisible();
  await page.getByRole("searchbox", { name: "Search sender and subject" }).fill(address);
  await expect(page).toHaveURL(/q=/);
  await expect(page.locator("li[data-inbox-email]")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search sender and subject" }).fill(`nothing-${tag}`);
  await expect(page.locator("[data-inbox-empty]")).toContainText("No emails match these filters.");
  await page.getByRole("searchbox", { name: "Search sender and subject" }).fill(tag);
  await expect(row(page, subject)).toBeVisible();

  // Open the lead: the slide-over.
  await row(page, subject).getByRole("link").click();
  await expect(async () => {
    await openPane(page).locator("[data-inbox-open-lead-button]").click({ timeout: 2_000 });
    await expect(page.getByRole("dialog").getByRole("heading", { name: lead.name })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 15_000 });
  await expectNoHorizontalOverflow(page);
});

test("an admin sees every lead's email and filters by rep; mail on no lead stays on Review; Emails due shows a rep's overdue step", async ({
  page,
  isMobile,
}, testInfo) => {
  test.setTimeout(180_000);
  const tag = `Adm${letters()}`;
  const rep = await makeRep(page, "adm", testInfo);
  const address = `e2e.inbox.admin.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, {
    name: `${tag} Admin view ${testInfo.project.name}`,
    repEmail: rep.email,
    email: address,
    followUp: { kind: "email", step: 0, dueAt: new Date(Date.now() - 2 * 3_600_000).toISOString() },
  });
  const stranger = `newperson.${tag}.${testInfo.project.name}@example.net`.toLowerCase();
  await deliver(page.request, { from: `Lead Person <${address}>`, subject: `Rep's lead wrote ${tag}`, text: "Can we talk?" });
  await deliver(page.request, { from: `New Person <${stranger}>`, subject: `On no lead ${tag}`, text: `We'd like to talk, ${tag}.` });
  await readInbox(page.request);

  await signInAs(page, E2E_ADMIN_EMAIL);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/sales-inbox?q=${tag}`);
  await expect(row(page, `Rep's lead wrote ${tag}`)).toBeVisible();
  // Rule 4: the email that matched no lead is not in the inbox; it is on Review.
  await expect(row(page, `On no lead ${tag}`)).toHaveCount(0);

  // The rep filter: this rep's leads, then unassigned (none of these). A single choice closes the menu, so click, not check.
  await page.getByRole("button", { name: "Rep", exact: true }).click();
  await page.getByRole("group", { name: "Rep" }).getByLabel(rep.shown).click();
  await expect(page).toHaveURL(/rep=/);
  await expect(row(page, `Rep's lead wrote ${tag}`)).toBeVisible();
  await page.getByRole("button", { name: /^Rep: / }).click();
  await page.getByRole("group", { name: "Rep" }).getByLabel("Unassigned").click();
  await expect(page.locator("[data-inbox-empty]")).toBeVisible();
  await expectFits(page, isMobile);

  await page.goto("/review?reason=email_unmatched");
  await expect(page.locator("li[data-email-item]", { hasText: stranger })).toBeVisible();

  // /emails-due (saved links; the sidebar entry is gone, unit 5.1b) opens the inbox's Emails due tab; the rep's overdue step is there, for them.
  await page.goto("/emails-due");
  await expect(page).toHaveURL(/\/sales-inbox\?tab=due$/);
  await expect(page.getByRole("navigation", { name: "Sales inbox" }).getByRole("link", { name: /Emails due/ })).toHaveAttribute("aria-current", "page");
  if (!isMobile) {
    // The sidebar (always shown on a desktop) marks Sales inbox and has no Emails due (shell.spec.ts checks the phone's drawer).
    const sidebar = page.getByRole("navigation", { name: "Sections" });
    await expect(sidebar.getByRole("link", { name: "Sales inbox" })).toHaveAttribute("aria-current", "page");
    await expect(sidebar.getByRole("link", { name: /Emails due/ })).toHaveCount(0);
  }
  const step = page.locator("li[data-due-step]", { hasText: lead.name });
  await expect(step).toBeVisible();
  await expect(step).toHaveAttribute("data-due-channel", "email");
  await expect(step).toHaveAttribute("data-overdue", "true");
  await expect(step).toContainText(`For ${rep.shown}`);
  await expect(step.locator("[data-due-title]")).toHaveText("Email requested: Send the email within 15 min");
  await expect(step).toContainText("PKT");
  // The rep filter on Emails due.
  await page.getByRole("button", { name: "Rep", exact: true }).click();
  await page.getByRole("group", { name: "Rep" }).getByLabel(rep.shown).click();
  await expect(page).toHaveURL(/tab=due&rep=/);
  await expect(page.getByRole("heading", { name: `${rep.shown}'s emails due` })).toBeVisible();
  await expect(page.locator("li[data-due-step]")).toHaveCount(1);
  await expectFits(page, isMobile);
});

test("Emails due for a rep: the step opens the compose panel with its template, and sending it takes it off the list", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Due${letters()}`;
  const rep = await makeRep(page, "due", testInfo);
  const address = `e2e.inbox.due.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, {
    name: `${tag} Due ${testInfo.project.name}`,
    repEmail: rep.email,
    email: address,
    followUp: { kind: "email", step: 0, dueAt: new Date(Date.now() - 60_000).toISOString() },
  });
  const later = await fixture(page, {
    name: `${tag} Tomorrow ${testInfo.project.name}`,
    repEmail: rep.email,
    email: `later.${address}`,
    followUp: { kind: "email", step: 0, dueAt: new Date(Date.now() + 36 * 3_600_000).toISOString() },
  });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/sales-inbox?tab=due");
  await expect(page.getByRole("heading", { name: "Your emails due" })).toBeVisible();
  const step = page.locator("li[data-due-step]", { hasText: lead.name });
  await expect(step).toBeVisible();
  // A step due tomorrow isn't listed yet.
  await expect(page.locator("li[data-due-step]", { hasText: later.name })).toHaveCount(0);
  await expectFits(page, isMobile);

  await openComposeWith(page, step.getByRole("button", { name: "Email from template" }));
  const compose = composer(page);
  await expect(compose.locator("[data-email-step-title]")).toHaveText("Email requested: Send the email within 15 min");
  await expect(compose.locator("[data-email-complete-step]")).toBeChecked();
  const message = compose.getByLabel("Message");
  await expect(message).toHaveValue(/^Hi Test,/);
  // Unit 5.2: signed ProperlyPR with the company phone (company-phone.setup.ts), so nothing is left to fill.
  await expect(message).toHaveValue(/\nProperlyPR\n\(609\) 555-0142$/);
  await expect(compose.locator("[data-email-placeholders]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await tap(compose.getByRole("button", { name: "Send", exact: true }));
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  await expect.poll(async () => (await fakeGoogleState(page.request)).sent.filter((m) => m.to.includes(address)).length).toBe(1);
  // The step is done, so it leaves the list.
  await expect(page.locator("li[data-due-step]", { hasText: lead.name })).toHaveCount(0);
  await expect(page.locator("[data-no-emails-due]")).toBeVisible();
});
