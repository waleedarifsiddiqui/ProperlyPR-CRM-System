import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { fakeGoogleState, SHARED_EMAIL, SHARED_FROM } from "./helpers/shared-mailbox";

/**
 * Email from the CRM (unit 2.10, docs/done/email.md), sent from the shared
 * mailbox (unit 2.15, docs/done/shared-sender.md), on a phone and on a
 * desktop, against the fake Google at /api/test/google (playwright.config.ts
 * points GOOGLE_API_BASE_URL there; nothing reaches Google). The "mailbox"
 * setup project has connected hunza.k@properlypr.com before these run
 * (shared-mailbox.setup.ts); the not-connected, disconnect and revoked cases
 * are there and in shared-mailbox.teardown.ts, since they stop everyone.
 *
 * - The record has an Email button and no mailto: link; it opens the CRM's
 *   own compose panel: From is always `ProperlyPR <hunza.k@properlypr.com>`,
 *   whoever is signed in, To the lead's working email, both fixed.
 * - A rep sends with no Google step of their own; the fake Gmail receives it
 *   from exactly that From, sent by hunza.k@properlypr.com's permission, with
 *   no Reply-To and no rep address; the timeline shows "Email sent by <rep>"
 *   live, "From hunza.k@properlypr.com to …".
 * - From the slide-over: the sheet closes, the panel opens, Ctrl+Enter sends.
 * - A rep's Settings offers no Connect and shows nothing about Gmail.
 * - A lead marked do not call while the email is being written is refused by
 *   the server and Gmail receives nothing; a do-not-email lead has no Email
 *   button; the panel minimises to a pill and comes back.
 * - Nothing scrolls sideways at any step.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads, which would pause these.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function makeRep(page: Page, label: string, testInfo: TestInfo) {
  // Short: the test sign-in shows the local part as the name, and the Interested table has a column for it.
  const email = `mail.${label}.${testInfo.project.name[0]}${letters(5)}@properlypr.com`;
  const name = `Mail Rep ${label} ${letters(4)}`;
  expect((await page.request.post("/api/test/users", { data: { email, name, role: "rep", status: "approved" } })).ok()).toBe(true);
  // The test sign-in names the session after the address's local part, so that is who the timeline shows.
  return { email, name, shown: email.split("@")[0] };
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

async function openRecord(page: Page, lead: Fixture) {
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** Presses Email until the panel is there (the button may need hydration first). */
async function openCompose(page: Page, scope: Page | Locator = page) {
  await expect(async () => {
    await scope.locator("[data-email-compose]").first().click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/**
 * Clicks a compose-panel button near its left edge. On a phone the panel fills
 * the screen, so its footer buttons sit in the bottom-right corner, where
 * `next dev` draws its own badge (next.config.ts, devIndicators); a click in
 * the middle of a short button such as Send lands on that badge, which
 * production doesn't have.
 */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

async function write(page: Page, subject: string, body: string) {
  const panel = composer(page);
  await expect(panel.locator("[data-email-send]")).toBeEnabled();
  await panel.getByLabel("Subject").fill(subject);
  await panel.getByLabel("Message").fill(body);
}

test("a rep emails a lead from the record and the slide-over, and it goes from ProperlyPR <hunza.k@properlypr.com>", async ({ page, browser }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Eml${letters()}`;
  const rep = await makeRep(page, "first", testInfo);
  const mail = (label: string) => `e2e.${label}.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const record = await fixture(page, { name: `${tag} Record ${testInfo.project.name}`, repEmail: rep.email, email: mail("record") });
  const sheetLead = await fixture(page, { name: `${tag} Sheet ${testInfo.project.name}`, repEmail: rep.email, email: mail("sheet") });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);

  // A rep's Settings: nothing about Gmail, no Connect.
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.locator("[data-shared-mailbox]")).toHaveCount(0);
  await expect(page.locator('a[href^="/api/gmail/connect"]')).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button", { name: /connect/i })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await openRecord(page, record);
  // Rule 1 of email.md: an Email button, never a mailto: link.
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  await expect(page.locator(`[data-email-compose="${record.leadId}"]`)).toBeVisible();
  await openCompose(page);
  const panel = composer(page);
  await expect(panel.locator("[data-email-to]")).toContainText(mail("record"));
  // Rule 1 of shared-sender.md: From is the shared sender, fixed; nothing of the rep's.
  await expect(panel.locator("[data-email-from-line]")).toHaveText(SHARED_FROM);
  await expect(panel.locator("[data-email-from]")).not.toContainText(rep.email);
  await expect(panel.locator('[data-email-gmail="connected"]')).toBeVisible();
  await expect(panel.locator('[data-email-status="plain"]')).toContainText(`Sends from ${SHARED_EMAIL}`);
  await expect(panel.getByRole("button", { name: /connect/i })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  const subject = `Spring newsletter ${tag}`;
  const body = `Hi Test,\n\nThanks for the call today.\n\n${rep.name}`;
  await write(page, subject, body);
  await tap(panel.getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${mail("record")} from ${SHARED_EMAIL}.`);
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  // Rule 4: the timeline says which rep sent it.
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Email sent by ${rep.shown}: “${subject}”`);
  await expect(timeline).toContainText(`From ${SHARED_EMAIL} to ${mail("record")}`);
  await expectNoHorizontalOverflow(page);
  let state = await fakeGoogleState(page.request);
  const sent = state.sent.filter((m) => m.to.includes(mail("record")));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ account: SHARED_EMAIL, from: SHARED_FROM, subject, body });
  expect(sent[0].to).toContain(`<${mail("record")}>`);
  expect(Object.keys(sent[0].headers).map((h) => h.toLowerCase())).not.toContain("reply-to");
  expect(JSON.stringify(sent[0].headers)).not.toContain(rep.email);

  // From the slide-over: the sheet closes, the panel opens, Ctrl+Enter sends.
  await page.goto(`/organizations?q=${encodeURIComponent(sheetLead.name)}`);
  await expect(async () => {
    await page.getByRole("button", { name: sheetLead.name, exact: true }).click({ timeout: 2_000 });
    await expect(page.getByRole("dialog", { name: sheetLead.name, exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const sheet = page.getByRole("dialog", { name: sheetLead.name, exact: true });
  await expect(sheet.locator('a[href^="mailto:"]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await openCompose(page, sheet);
  await expect(sheet).toHaveCount(0);
  await expect(composer(page).locator("[data-email-from-line]")).toHaveText(SHARED_FROM);
  await expect(composer(page).getByLabel("Subject")).toBeFocused();
  await write(page, `Following up ${tag}`, "One more thing.");
  await expectNoHorizontalOverflow(page);
  await composer(page).getByLabel("Message").press("Control+Enter");
  await expect(toasts(page)).toContainText(`Email sent to ${mail("sheet")} from ${SHARED_EMAIL}.`);
  state = await fakeGoogleState(page.request);
  const fromSheet = state.sent.filter((m) => m.to.includes(mail("sheet")));
  expect(fromSheet).toHaveLength(1);
  expect(fromSheet[0]).toMatchObject({ account: SHARED_EMAIL, from: SHARED_FROM, subject: `Following up ${tag}` });
  await openRecord(page, sheetLead);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Email sent by ${rep.shown}: “Following up ${tag}”`);

  // An admin's own send goes from the same mailbox, and the timeline names the admin.
  const context = await browser.newContext();
  try {
    const admin = await context.newPage();
    await signInAs(admin, E2E_ADMIN_EMAIL);
    await expect(admin).toHaveURL(/\/today$/);
    await openRecord(admin, record);
    await openCompose(admin);
    await expect(composer(admin).locator("[data-email-from-line]")).toHaveText(SHARED_FROM);
    await write(admin, `From the admin ${tag}`, "Hello again.");
    await tap(composer(admin).getByRole("button", { name: "Send", exact: true }));
    await expect(toasts(admin)).toContainText(`Email sent to ${mail("record")} from ${SHARED_EMAIL}.`);
    await expect(admin.getByRole("list", { name: "Timeline" })).toContainText(`Email sent by ${E2E_ADMIN_EMAIL.split("@")[0]}: “From the admin ${tag}”`);
    state = await fakeGoogleState(admin.request);
    const fromAdmin = state.sent.filter((m) => m.subject === `From the admin ${tag}`);
    expect(fromAdmin).toHaveLength(1);
    expect(fromAdmin[0]).toMatchObject({ account: SHARED_EMAIL, from: SHARED_FROM });
  } finally {
    await context.close();
  }
  // The rep's record shows the admin's email live, under the admin's name.
  await openRecord(page, record);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`From the admin ${tag}`);
});

test("the server refuses a lead marked do not call while the email is open; do-not-email has no button", async ({ page, browser }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Emd${letters()}`;
  const rep = await makeRep(page, "dnc", testInfo);
  const address = (label: string) => `e2e.${label}.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Marked ${testInfo.project.name}`, repEmail: rep.email, email: address("dnc") });
  const dne = await fixture(page, { name: `${tag} Unsubscribed ${testInfo.project.name}`, repEmail: rep.email, email: address("dne"), doNotEmail: true });
  const later = await fixture(page, { name: `${tag} Later ${testInfo.project.name}`, repEmail: rep.email, email: address("later") });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);

  // A do-not-email lead: no Email button at all.
  await openRecord(page, dne);
  await expect(page.locator("[data-email-compose]")).toHaveCount(0);

  // The rep starts writing; meanwhile an admin marks the lead do not call.
  await openRecord(page, lead);
  await openCompose(page);
  await write(page, "Before the mark", "Hello");
  const context = await browser.newContext();
  try {
    const admin = await context.newPage();
    await signInAs(admin, E2E_ADMIN_EMAIL);
    await expect(admin).toHaveURL(/\/today$/);
    await admin.goto(`/organizations/${lead.organizationId}`);
    await expect(admin.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await expect(async () => {
      await admin.getByRole("button", { name: "Mark do not call" }).click({ timeout: 2_000 });
      await expect(admin.getByRole("group", { name: `Mark ${lead.name} do not call?` })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await admin.getByRole("group", { name: `Mark ${lead.name} do not call?` }).getByRole("button", { name: "Mark do not call" }).click();
    await expect(admin.getByRole("note", { name: "Do not call" })).toBeVisible();
  } finally {
    await context.close();
  }
  // The record shows it live (the button goes); the open panel's Send is refused by the server.
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(page.locator("[data-email-compose]")).toHaveCount(0);
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(composer(page).locator('[data-email-status="bad"]')).toContainText("This lead is do-not-call. The CRM won't call, text, email or export it.");
  await expectNoHorizontalOverflow(page);
  const state = await fakeGoogleState(page.request);
  expect(state.sent.filter((m) => m.to.includes(address("dnc")))).toHaveLength(0);
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("Email sent by");
  await tap(composer(page).getByRole("button", { name: "Discard" }));
  await tap(composer(page).getByRole("group", { name: "Discard this email?" }).getByRole("button", { name: "Discard" }));
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);

  // Minimise and bring it back with the keyboard-friendly pill.
  await openRecord(page, later);
  await openCompose(page);
  await write(page, "Kept while minimised", "Hello");
  await composer(page).getByLabel("Message").press("Escape");
  await expect(page.locator('[data-email-composer="minimised"]')).toBeAttached();
  await page.getByRole("button", { name: `Email to ${later.name} (minimised): open` }).click();
  await expect(composer(page)).toBeVisible();
  await expect(composer(page).getByLabel("Subject")).toHaveValue("Kept while minimised");
  await expectNoHorizontalOverflow(page);
});
