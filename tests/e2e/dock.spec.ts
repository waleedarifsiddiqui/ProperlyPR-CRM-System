import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, pendingEmail, signInAs } from "./helpers/auth";

/**
 * Unit 2.14, the always-on dock for calling and email (docs/done/dock.md),
 * on a phone (Pixel 7) and a desktop, against the fakes only: the fake
 * JustCall dialer in the dock on the desktop (src/components/dialer/fake-dialer-client.ts),
 * the fake JustCall app link on the phone, and the fake Google
 * (GOOGLE_API_BASE_URL). Nothing reaches JustCall or Google.
 *
 * - From Today, with no lead open: part of an organization's name in the
 *   dialer's number field, pick the suggestion, Call: the number goes to the
 *   fake dialer (desktop) or the JustCall app link (phone) and the call is on
 *   the lead's timeline, with the 2.11 claim. A number no lead has is called
 *   too and shows in "My calls and emails".
 * - Email: a lead picked in To reaches the fake Gmail from the shared
 *   mailbox (unit 2.15; unit 3.23: `Hunza Khan <hunza.k@properlypr.com>`, connected by
 *   the "mailbox" setup project) and the lead's timeline names the rep; an
 *   address no lead has goes from the same mailbox and shows in the rep's
 *   "My calls and emails"; a
 *   do-not-call lead's address typed by hand is refused and Gmail gets
 *   nothing, and its suggestion is marked and can't be picked.
 * - Both pills are on every page, nothing at the end of a page is under them,
 *   the panels stack sanely at 640–1023 px and on a wide screen, and nothing
 *   scrolls sideways.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type Opened = { method: string; path: string; query: Record<string, string>; rawQuery?: string };
type FakeDialerWindow = Window & { __properlyprFakeDialer?: { dialed: string[] } };
type GoogleState = { sent: { account: string; to: string; from: string; subject: string; body: string }[] };

/** Unit 2.15: every email goes from here (src/lib/shared-sender.ts). */
const SHARED_EMAIL = "hunza.k@properlypr.com";
// Unit 3.23 (sender-identity.md 1): the shared sender's display name is Hunza Khan.
const SHARED_FROM = "Hunza Khan <hunza.k@properlypr.com>";

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `863${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

const isDesktop = (testInfo: TestInfo) => testInfo.project.name !== "phone";

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function makeRep(page: Page, label: string, testInfo: TestInfo) {
  const email = `dock.${label}.${testInfo.project.name[0]}${letters(5)}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } })).ok()).toBe(true);
  // The test sign-in names the session after the address's local part, so that is who the timeline shows.
  return { email, shown: email.split("@")[0] };
}

async function openedFor(page: Page, phone: string): Promise<Opened[]> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  const { requests } = (await response.json()) as { requests: Opened[] };
  return requests.filter(
    (r) =>
      (r.path === "dialer" || r.path === "app/call" || r.path === "sdk/dial") &&
      ((r.rawQuery ?? "").includes(phone) || (r.query.number ?? "").includes(phone)),
  );
}

async function googleState(page: Page): Promise<GoogleState> {
  const response = await page.request.get("/api/test/google/test/state");
  expect(response.ok()).toBe(true);
  return (await response.json()) as GoogleState;
}

async function dockDialed(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as FakeDialerWindow).__properlyprFakeDialer?.dialed ?? []);
}

/**
 * Clicks near the left edge. `next dev` draws its badge in the bottom-right
 * corner (next.config.ts), right where the dock's pills and a phone panel's
 * buttons are; production has no badge.
 */
async function tap(target: Locator) {
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  await target.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

const callPill = (page: Page) => page.locator("[data-dialer-pill]");
const emailPill = (page: Page) => page.locator("[data-email-pill]");
const numberField = (page: Page) => page.getByRole("combobox", { name: "Number or lead to call" });
const composer = (page: Page) => page.locator('[data-email-composer="open"]');
const toField = (page: Page) => composer(page).getByRole("combobox", { name: /^To:/ });
const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });

/** Opens the dialer from its pill (once the page is interactive) with the cursor in the number field. */
async function openDialer(page: Page, testInfo: TestInfo) {
  if (isDesktop(testInfo)) await expect(page.locator("[data-dialer-availability]")).toHaveAttribute("data-dialer-availability", "ready");
  await expect(async () => {
    await tap(callPill(page));
    await expect(numberField(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(numberField(page)).toBeFocused();
}

/** Opens a new email from the Email pill. */
async function openNewEmail(page: Page) {
  await expect(async () => {
    await tap(emailPill(page));
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test("from Today, call a lead picked by part of its name, then a number no lead has", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const desktop = isDesktop(testInfo);
  const tag = `Dkc${letters()}`;
  const rep = await makeRep(page, "call", testInfo);
  const phone = randomPhone();
  const stranger = randomPhone();
  // Unassigned: the rep's call claims it (unit 2.11), exactly as from the record.
  const lead = await fixture(page, { name: `${tag} Riverbend Pantry ${testInfo.project.name}`, phone, email: null });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.locator("[data-slide-over], dialog[open]")).toHaveCount(0);
  await openDialer(page, testInfo);
  await expectNoHorizontalOverflow(page);

  // Part of the organization's name: the suggestion, then the number filled in.
  await numberField(page).fill(`${tag} Riverbend`);
  const option = page.getByRole("option", { name: new RegExp(lead.name) });
  await expect(option).toBeVisible();
  await expect(option).toContainText(formatted(phone));
  await expectNoHorizontalOverflow(page);
  await option.click();
  await expect(numberField(page)).toHaveValue(formatted(phone));
  await expect(page.locator(`[data-dock-picked="${lead.leadId}"]`)).toContainText(lead.name);
  await tap(page.locator("[data-dock-call]"));

  const status = page.locator('[data-dock-call-status="calling"]');
  await expect(status).toContainText(`It's on ${lead.name}'s timeline.`);
  await expect.poll(async () => (await openedFor(page, phone)).length, { message: "JustCall got the number" }).toBeGreaterThan(0);
  const opened = await openedFor(page, phone);
  if (desktop) {
    expect(opened.at(-1)).toMatchObject({ method: "POST", path: "sdk/dial", query: { number: `+1${phone}` } });
    expect(await dockDialed(page)).toEqual([`+1${phone}`]);
    await expect(page.locator("[data-dialer-status]")).toContainText(`${lead.name}: number ready.`);
  } else {
    expect(opened.at(-1)).toMatchObject({ method: "GET", path: "app/call", rawQuery: `?number=+1${phone}` });
  }
  // Nothing opened in another window or tab.
  expect(page.context().pages()).toHaveLength(1);
  await expect(page).toHaveURL(/\/today$/);
  await expectNoHorizontalOverflow(page);

  // A number no lead has, typed and sent with Enter: allowed, and saved to My calls and emails.
  await numberField(page).fill(formatted(stranger));
  await numberField(page).press("Enter");
  await expect(status).toContainText("It isn't on any lead, so it's saved to My calls and emails.");
  await expect.poll(async () => (await openedFor(page, stranger)).length).toBeGreaterThan(0);
  if (desktop) expect(await dockDialed(page)).toEqual([`+1${phone}`, `+1${stranger}`]);
  expect(page.context().pages()).toHaveLength(1);

  await page.getByRole("link", { name: "My calls and emails" }).click();
  await expect(page).toHaveURL(/\/settings\/calls-and-emails$/);
  await expect(page.getByRole("heading", { level: 1, name: "My calls and emails" })).toBeVisible();
  const list = page.getByRole("list", { name: "Calls and emails" });
  await expect(list.locator('[data-outreach-log="call"]').filter({ hasText: formatted(stranger) })).toHaveCount(1);
  await expect(list).not.toContainText(formatted(phone));
  await expectNoHorizontalOverflow(page);

  // The lead's own timeline has the call and the claim, as if Call had been pressed on the record.
  await page.goto(`/organizations/${lead.organizationId}`);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Call started by ${rep.shown} through JustCall`);
  await expect(timeline).toContainText(`To ${formatted(phone)}.`);
  await expect(timeline).toContainText(`Assigned to ${rep.shown} by their call`);
});

test("refused numbers: a do-not-call lead's number typed by hand, and its marked suggestion can't be picked", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const desktop = isDesktop(testInfo);
  const tag = `Dkr${letters()}`;
  const rep = await makeRep(page, "refuse", testInfo);
  const phone = randomPhone();
  const dnc = await fixture(page, { name: `${tag} Quiet Harbor ${testInfo.project.name}`, status: "do_not_call", repEmail: rep.email, phone, email: null });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await openDialer(page, testInfo);
  await numberField(page).fill(`${tag} Quiet`);
  const option = page.getByRole("option", { name: new RegExp(dnc.name) });
  await expect(option).toHaveAttribute("aria-disabled", "true");
  await expect(option).toContainText("Do not call");
  // Disabled for Playwright too, so the click is forced: it must not pick.
  await option.click({ force: true });
  await expect(numberField(page)).toHaveValue(`${tag} Quiet`);

  // Typed by hand: the same lead is suggested by its digits; Escape closes the list (the dock stays open).
  await numberField(page).fill(phone);
  await expect(option).toBeVisible();
  await numberField(page).press("Escape");
  await expect(option).toHaveCount(0);
  await expect(numberField(page)).toBeVisible();
  await tap(page.locator("[data-dock-call]"));
  await expect(page.locator('[data-dock-call-status="error"]')).toHaveText("That number belongs to a do-not-call lead. The CRM won't call it.");
  expect(await openedFor(page, phone)).toEqual([]);
  if (desktop) expect(await dockDialed(page)).toEqual([]);
  expect(page.context().pages()).toHaveLength(1);
  await expectNoHorizontalOverflow(page);
  await page.goto(`/organizations/${dnc.organizationId}`);
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("Call started by");
});

test("email from the dock: a picked lead, an address no lead has, and a do-not-call lead's address refused", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const tag = `Dke${letters()}`;
  const rep = await makeRep(page, "mail", testInfo);
  const mail = (label: string) => `e2e.dock.${label}.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads, which would pause these.
  const lead = await fixture(page, { name: `${tag} Lantern Arts ${testInfo.project.name}`, repEmail: rep.email, phone: null, email: mail("pick") });
  const dnc = await fixture(page, { name: `${tag} Still Water ${testInfo.project.name}`, status: "do_not_call", phone: null, email: mail("dnc") });
  const stranger = `stranger.${tag}.${testInfo.project.name}@elsewhere.example.com`.toLowerCase();

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);

  // A new email: To is a field; part of the organization's name finds the lead.
  await openNewEmail(page);
  await expect(composer(page).getByRole("heading", { name: "New email" })).toBeVisible();
  await expect(toField(page)).toBeFocused();
  await expectNoHorizontalOverflow(page);
  await toField(page).fill(`${tag} Lantern`);
  const option = page.getByRole("option", { name: new RegExp(lead.name) });
  await expect(option).toContainText(mail("pick"));
  await option.click();
  await expect(composer(page)).toHaveAttribute("data-email-dock", "lead");
  await expect(composer(page).locator("[data-email-to]")).toContainText(mail("pick"));
  await expect(composer(page).getByRole("heading", { name: `Email to ${lead.name}` })).toBeVisible();

  // Unit 2.15: From is the shared mailbox (connected by the "mailbox" setup project); no Google step for a rep.
  const subject = `Spring program ${tag}`;
  await expect(composer(page).locator("[data-email-from-line]")).toHaveText(SHARED_FROM);
  await expect(composer(page).locator("[data-email-send]")).toBeEnabled();
  await composer(page).getByLabel("Subject").fill(subject);
  await composer(page).getByLabel("Message").fill("Hi,\n\nA quick note from the dock.");
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${mail("pick")} from ${SHARED_EMAIL}.`);
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  let state = await googleState(page);
  const toLead = state.sent.filter((m) => m.to.includes(mail("pick")));
  expect(toLead).toHaveLength(1);
  expect(toLead[0]).toMatchObject({ account: SHARED_EMAIL, from: SHARED_FROM, subject });

  // An address no lead has: from the shared mailbox, saved to the rep's own My calls and emails.
  await openNewEmail(page);
  await toField(page).fill(stranger);
  await expect(composer(page)).toHaveAttribute("data-email-dock", "address");
  await composer(page).getByLabel("Subject").fill(`Hello ${tag}`);
  await composer(page).getByLabel("Message").fill("Nice to meet you.");
  await composer(page).getByLabel("Message").press("Control+Enter");
  await expect(toasts(page)).toContainText(`Email sent to ${stranger} from ${SHARED_EMAIL}. It isn't on any lead, so it's saved to My calls and emails.`);
  state = await googleState(page);
  const toStranger = state.sent.filter((m) => m.to.includes(stranger));
  expect(toStranger).toHaveLength(1);
  expect(toStranger[0]).toMatchObject({ account: SHARED_EMAIL, from: SHARED_FROM });

  // A do-not-call lead's address typed by hand: its suggestion is marked and can't be picked; Send is refused.
  await openNewEmail(page);
  await toField(page).fill(mail("dnc"));
  const blocked = page.getByRole("option", { name: new RegExp(dnc.name) });
  await expect(blocked).toHaveAttribute("aria-disabled", "true");
  await expect(blocked).toContainText("Do not call");
  await blocked.click({ force: true });
  await expect(composer(page)).toHaveAttribute("data-email-dock", "address");
  await toField(page).press("Escape");
  await expect(composer(page)).toBeVisible();
  await composer(page).getByLabel("Subject").fill(`Should not go ${tag}`);
  await composer(page).getByLabel("Message").fill("This must be refused.");
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(composer(page).locator('[data-email-status="bad"]')).toContainText("That address belongs to a do-not-call lead. The CRM won't email it.");
  state = await googleState(page);
  expect(state.sent.filter((m) => m.to.includes(mail("dnc")))).toHaveLength(0);
  await expectNoHorizontalOverflow(page);

  // The timeline of the picked lead, and the rep's own history.
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Email sent by ${rep.shown}: “${subject}”`);
  await page.goto("/settings/calls-and-emails");
  const list = page.getByRole("list", { name: "Calls and emails" });
  await expect(list.locator('[data-outreach-log="email"]').filter({ hasText: stranger })).toContainText(`Hello ${tag}`);
  await expect(list).not.toContainText(mail("pick"));
  await expect(list).not.toContainText(mail("dnc"));
  await expectNoHorizontalOverflow(page);
});

/**
 * Whether `target` is the element on top near its left edge, where `tap`
 * clicks (nothing of ours covers it; `next dev`'s badge, bottom right, isn't in production).
 */
async function onTop(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + Math.min(8, box.width / 2), box.top + box.height / 2);
    return hit !== null && (hit === el || el.contains(hit));
  });
}

/** Controls in the page (not the dock) that sit under the dock's pills once the page is scrolled to the end. */
async function controlsUnderPills(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  return page.evaluate(() => {
    const pills = [...document.querySelectorAll("[data-dock-pills] > *")].map((p) => p.getBoundingClientRect());
    const covered: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>("main a, main button, main input, main select, main textarea")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      if (pills.some((p) => r.left < p.right && r.right > p.left && r.top < p.bottom && r.bottom > p.top)) {
        covered.push(el.textContent?.trim().slice(0, 40) || el.tagName);
      }
    }
    return covered;
  });
}

test("both pills are on every page, cover nothing at the end of a page, and nothing scrolls sideways", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const rep = await makeRep(page, "pages", testInfo);
  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  for (const path of ["/today", "/organizations", "/organizations?view=board", "/interested", "/calls", "/review", "/settings", "/settings/calls-and-emails"]) {
    await page.goto(path);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(callPill(page), path).toBeVisible();
    await expect(emailPill(page), path).toBeVisible();
    await expect(emailPill(page)).toHaveAttribute("data-email-pill", "new");
    expect(await controlsUnderPills(page), path).toEqual([]);
    await expectNoHorizontalOverflow(page);
  }

  // A page's own panel goes over the pills: on a phone a filter opens at the bottom of the screen, where they are.
  await page.goto("/calls");
  await page.getByRole("button", { name: "Rep", exact: true }).click();
  const done = page.getByRole("group", { name: "Rep" }).getByRole("button", { name: "Done" });
  await expect(done).toBeVisible();
  // Waits for the panel to finish rising, and for nothing to cover the button's middle.
  await done.click({ trial: true, timeout: 5_000 });
  expect(await onTop(done), "the filter's Done button is not under a pill").toBe(true);
  await done.click();
  await expect(page.getByRole("group", { name: "Rep" })).toBeHidden();
});

test("the suggestions route answers only people who are signed in and approved", async ({ browser }, testInfo) => {
  const anonymous = await browser.newContext();
  try {
    const response = await anonymous.request.get("/api/dock/search?q=shelter&channel=call");
    expect(response.status()).toBe(401);
    expect(await response.json()).not.toHaveProperty("suggestions");
  } finally {
    await anonymous.close();
  }

  const waiting = await browser.newContext();
  try {
    const page = await waiting.newPage();
    await signInAs(page, pendingEmail(`${testInfo.project.name}-dock`));
    await expect(page).toHaveURL(/\/pending$/);
    const response = await page.request.get("/api/dock/search?q=shelter&channel=email");
    expect(response.status()).toBe(401);
    expect(await response.json()).not.toHaveProperty("suggestions");
  } finally {
    await waiting.close();
  }
});

test.describe("the panels stack sanely on a computer", () => {
  test.skip(({ isMobile }) => isMobile, "Phones: see the next test.");

  for (const width of [800, 1366]) {
    test(`at ${width} px: dialer and email open together, both usable; c and e open them`, async ({ page }, testInfo) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const rep = await makeRep(page, `stack${width}`, testInfo);
      await signInAs(page, rep.email);
      await expect(page).toHaveURL(/\/today$/);
      await expect(page.locator("[data-dialer-availability]")).toHaveAttribute("data-dialer-availability", "ready");

      // The keyboard: "c" opens the dialer at its number field, Escape minimises it; "e" a new email.
      await expect(async () => {
        await page.locator("body").press("c");
        await expect(numberField(page)).toBeFocused({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await numberField(page).press("Escape");
      await expect(page.locator("[data-dialer-dock]")).toHaveAttribute("data-dialer-dock", "collapsed");
      await page.locator("body").press("e");
      await expect(composer(page)).toBeVisible();
      await expect(toField(page)).toBeFocused();

      // Both open: the email's Send and To are never covered; on a wide screen the dialer's Call isn't either.
      await openDialer(page, testInfo);
      await toField(page).click();
      await expect(composer(page)).toBeVisible();
      expect(await onTop(composer(page).locator("[data-email-send]"))).toBe(true);
      expect(await onTop(toField(page))).toBe(true);
      if (width >= 1024) expect(await onTop(page.locator("[data-dock-call]"))).toBe(true);
      await expectNoHorizontalOverflow(page);

      // Email minimised: its pill sits left of the open dialer, and the dialer's Call is usable.
      await toField(page).press("Escape");
      await expect(page.locator("[data-email-composer]")).toHaveAttribute("data-email-composer", "minimised");
      const pill = page.getByRole("button", { name: "New email (minimised): open" });
      await expect(pill).toBeVisible();
      expect(await onTop(pill)).toBe(true);
      expect(await onTop(page.locator("[data-dock-call]"))).toBe(true);
      const pillBox = (await pill.boundingBox())!;
      const dockBox = (await page.locator("[data-dialer-dock]").boundingBox())!;
      expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(dockBox.x);
      await expectNoHorizontalOverflow(page);
    });
  }
});

test("on a phone, the dialer and the email each fill the screen and their buttons are usable", async ({ page }, testInfo) => {
  test.skip(isDesktop(testInfo), "Computers: see the tests above.");
  test.setTimeout(120_000);
  const rep = await makeRep(page, "phonestack", testInfo);
  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await openDialer(page, testInfo);
  const panel = page.locator('[data-dialer-dock="open"]');
  await expect(panel).toHaveAttribute("data-dialer-availability", "app");
  expect(await onTop(page.locator("[data-dock-call]"))).toBe(true);
  // No JustCall frame on a phone.
  await expect(page.locator("[data-fake-justcall-dialer]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await panel.getByRole("button", { name: "Minimise the dialer" }).click();
  await expect(panel).toHaveCount(0);
  await openNewEmail(page);
  expect(await onTop(composer(page).locator("[data-email-send]"))).toBe(true);
  expect(await onTop(toField(page))).toBe(true);
  await expectNoHorizontalOverflow(page);
});
