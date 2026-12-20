import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";

/**
 * Unit 2.10, email from the CRM through the rep's own Google Workspace
 * mailbox (docs/done/email.md), on a phone and on a desktop, against the fake
 * Google at /api/test/google (playwright.config.ts points
 * GOOGLE_API_BASE_URL there; nothing reaches Google).
 *
 * - The record has an Email button and no mailto: link; it opens the CRM's
 *   own compose panel: From is the rep's own address, To the lead's working
 *   email, both fixed.
 * - The first send: "Connect Google" goes to Google's consent (the fake),
 *   asking for gmail.send incrementally and offline for the rep's own
 *   address, and comes back to the same record with the draft kept; Send
 *   sends it from the rep's Gmail; the timeline shows "Email sent by …"
 *   live and the fake Gmail got exactly that message.
 * - From the slide-over: the sheet closes, the panel opens, Ctrl+Enter sends.
 * - Settings shows the rep connected; the admin sees it on Settings → Users;
 *   Disconnect revokes it at Google.
 * - Another Google account is refused and nothing is stored.
 * - A lead marked do not call while the email is being written is refused by
 *   the server and Gmail receives nothing; a do-not-email lead has no Email
 *   button; a permission removed at Google asks the rep to connect again.
 * - Nothing scrolls sideways at any step.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type FakeState = {
  sent: { account: string; to: string; from: string; subject: string; body: string }[];
  grants: { email: string; scopes: string[]; revoked: boolean }[];
  requests: { method: string; path: string; params: Record<string, string> }[];
};

const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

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
  const response = await page.request.get("/api/test/google/test/state");
  expect(response.ok()).toBe(true);
  return (await response.json()) as FakeState;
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
  await expect(panel.locator('[data-email-send]')).toBeEnabled();
  await panel.getByLabel("Subject").fill(subject);
  await panel.getByLabel("Message").fill(body);
}

test("a rep connects Gmail on the first send, emails a lead from the record and the slide-over, and disconnects", async ({ page, browser }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Eml${letters()}`;
  const rep = await makeRep(page, "first", testInfo);
  const mail = (label: string) => `e2e.${label}.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const record = await fixture(page, { name: `${tag} Record ${testInfo.project.name}`, repEmail: rep.email, email: mail("record") });
  const sheetLead = await fixture(page, { name: `${tag} Sheet ${testInfo.project.name}`, repEmail: rep.email, email: mail("sheet") });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await openRecord(page, record);
  // Rule 1: an Email button, never a mailto: link.
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  await expect(page.locator(`[data-email-compose="${record.leadId}"]`)).toBeVisible();
  await openCompose(page);
  const panel = composer(page);
  await expect(panel.locator("[data-email-to]")).toContainText(mail("record"));
  await expect(panel.locator("[data-email-from]")).toContainText(rep.email);
  await expect(panel.locator('[data-email-gmail="not-connected"]')).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("Google asks you once");
  await expectNoHorizontalOverflow(page);

  const subject = `Spring newsletter ${tag}`;
  const body = `Hi Test,\n\nThanks for the call today.\n\n${rep.name}`;
  await write(page, subject, body);
  await expect(panel.getByRole("button", { name: "Connect Google" })).toBeVisible();
  await tap(panel.getByRole("button", { name: "Connect Google" }));

  // Google's consent (the fake) and back: the same record, the draft kept, the panel open again.
  await expect(page).toHaveURL(new RegExp(`/organizations/${record.organizationId}$`), { timeout: 30_000 });
  await expect(composer(page)).toBeVisible();
  await expect(composer(page).locator('[data-email-status="good"]')).toContainText("Your Gmail is connected");
  await expect(composer(page).getByLabel("Subject")).toHaveValue(subject);
  await expect(composer(page).getByLabel("Message")).toHaveValue(body);
  await expect(composer(page).locator('[data-email-gmail="connected"]')).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Google was asked for gmail.send, incrementally and offline, for the rep's own address, with PKCE.
  let state = await fakeState(page);
  const asked = state.requests.filter((r) => r.path === "o/oauth2/v2/auth" && r.params.login_hint === rep.email);
  expect(asked).toHaveLength(1);
  expect(asked[0].params).toMatchObject({
    access_type: "offline",
    include_granted_scopes: "true",
    hd: "properlypr.com",
    code_challenge_method: "S256",
    redirect_uri: "http://localhost:3100/api/auth/callback/google",
  });
  expect(asked[0].params.scope.split(" ")).toEqual(["openid", "email", SEND_SCOPE]);
  expect(asked[0].params.state).toMatch(/^gmail\./);
  expect(state.sent.filter((m) => m.account === rep.email)).toHaveLength(0);

  // Send.
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${mail("record")} from your Gmail.`);
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Email sent by ${rep.shown}: “${subject}”`);
  await expect(timeline).toContainText(`From ${rep.email} to ${mail("record")}`);
  await expectNoHorizontalOverflow(page);
  state = await fakeState(page);
  const sent = state.sent.filter((m) => m.account === rep.email);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ subject, body });
  expect(sent[0].from).toContain(`<${rep.email}>`);
  expect(sent[0].to).toContain(`<${mail("record")}>`);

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
  await expect(composer(page).locator('[data-email-gmail="connected"]')).toBeVisible();
  await expect(composer(page).getByLabel("Subject")).toBeFocused();
  await write(page, `Following up ${tag}`, "One more thing.");
  await expectNoHorizontalOverflow(page);
  await composer(page).getByLabel("Message").press("Control+Enter");
  await expect(toasts(page)).toContainText(`Email sent to ${mail("sheet")} from your Gmail.`);
  await openRecord(page, sheetLead);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Email sent by ${rep.shown}: “Following up ${tag}”`);

  // The admin sees who has connected.
  const context = await browser.newContext();
  try {
    const admin = await context.newPage();
    await signInAs(admin, E2E_ADMIN_EMAIL);
    await expect(admin).toHaveURL(/\/today$/);
    await admin.goto("/settings/users");
    await expect(admin.locator(`[data-user-row="${rep.email}"] [data-gmail-status]`)).toHaveText(/^Gmail connected /);
    await expectNoHorizontalOverflow(admin);
  } finally {
    await context.close();
  }

  // Settings: connected; Disconnect revokes it at Google.
  await page.goto("/settings");
  const card = page.locator("[data-gmail-connection]");
  await expect(card).toHaveAttribute("data-gmail-connection", "connected");
  await expect(card).toContainText(rep.email);
  await expectNoHorizontalOverflow(page);
  await card.getByRole("button", { name: "Disconnect Gmail" }).click();
  await card.getByRole("group", { name: "Disconnect your Gmail?" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(card).toHaveAttribute("data-gmail-connection", "not-connected");
  await expect(toasts(page)).toContainText("Disconnected. The CRM can no longer send from your Gmail.");
  state = await fakeState(page);
  expect(state.grants.filter((g) => g.email === rep.email).every((g) => g.revoked)).toBe(true);
  await expectNoHorizontalOverflow(page);
});

test("another Google account is refused, and nothing is stored or sent", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const tag = `Emw${letters()}`;
  const rep = await makeRep(page, "wrong", testInfo);
  const lead = await fixture(page, { name: `${tag} Wrong ${testInfo.project.name}`, repEmail: rep.email, email: `e2e.wrong.${tag}@example.org`.toLowerCase() });
  // On Google's screen the rep picks another properlypr.com account.
  const other = `someone.else.${letters()}@properlypr.com`;
  expect((await page.request.post("/api/test/google/test/consent", { data: { loginHint: rep.email, as: other } })).ok()).toBe(true);

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await openRecord(page, lead);
  await openCompose(page);
  await write(page, "Hello", "Body");
  await tap(composer(page).getByRole("button", { name: "Connect Google" }));
  await expect(page).toHaveURL(new RegExp(`/organizations/${lead.organizationId}$`), { timeout: 30_000 });
  await expect(composer(page).locator('[data-email-status="bad"]')).toContainText("That wasn't the Google account you signed in to the CRM with");
  await expect(composer(page).locator('[data-email-gmail="not-connected"]')).toBeVisible();
  await expect(composer(page).getByLabel("Subject")).toHaveValue("Hello");
  await expectNoHorizontalOverflow(page);
  const state = await fakeState(page);
  // The other account's grant was revoked at once; nothing was sent from anyone for this lead.
  expect(state.grants.filter((g) => g.email === other).every((g) => g.revoked)).toBe(true);
  expect(state.sent.filter((m) => m.account === other || m.account === rep.email)).toHaveLength(0);
  await page.goto("/settings");
  await expect(page.locator("[data-gmail-connection]")).toHaveAttribute("data-gmail-connection", "not-connected");
});

test("the server refuses a lead marked do not call while the email is open; do-not-email has no button; a removed permission asks to reconnect", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Emd${letters()}`;
  const rep = await makeRep(page, "dnc", testInfo);
  const address = (label: string) => `e2e.${label}.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Marked ${testInfo.project.name}`, repEmail: rep.email, email: address("dnc") });
  const dne = await fixture(page, { name: `${tag} Unsubscribed ${testInfo.project.name}`, repEmail: rep.email, email: address("dne"), doNotEmail: true });
  const later = await fixture(page, { name: `${tag} Later ${testInfo.project.name}`, repEmail: rep.email, email: address("later") });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  // Connect from Settings this time.
  await page.goto("/settings");
  await page.locator("[data-gmail-connection]").getByRole("link", { name: "Connect now" }).click();
  await expect(page).toHaveURL(/\/settings$/, { timeout: 30_000 });
  await expect(toasts(page)).toContainText("Your Gmail is connected");
  await expect(page.locator("[data-gmail-connection]")).toHaveAttribute("data-gmail-connection", "connected");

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
  let state = await fakeState(page);
  expect(state.sent.filter((m) => m.to.includes(address("dnc")))).toHaveLength(0);
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("Email sent by");
  await tap(composer(page).getByRole("button", { name: "Discard" }));
  await tap(composer(page).getByRole("group", { name: "Discard this email?" }).getByRole("button", { name: "Discard" }));
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);

  // The rep removed the CRM at Google: the next send asks to connect again, and nothing goes.
  expect((await page.request.post("/api/test/google/test/revoke", { data: { email: rep.email } })).ok()).toBe(true);
  await openRecord(page, later);
  await openCompose(page);
  await write(page, "After the revoke", "Hello");
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(composer(page).locator('[data-email-status="bad"]')).toContainText("Google no longer lets the CRM send from your Gmail");
  await expect(composer(page).getByRole("button", { name: "Connect Google again" })).toBeVisible();
  await expect(composer(page).getByRole("button", { name: "Connect Google", exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  state = await fakeState(page);
  expect(state.sent.filter((m) => m.account === rep.email)).toHaveLength(0);

  // Minimise and bring it back with the keyboard-friendly pill.
  await composer(page).getByLabel("Message").press("Escape");
  await expect(page.locator('[data-email-composer="minimised"]')).toBeAttached();
  await page.getByRole("button", { name: `Email to ${later.name} (minimised): open` }).click();
  await expect(composer(page)).toBeVisible();
  await expect(composer(page).getByLabel("Subject")).toHaveValue("After the revoke");
});

