import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { easternDate, easternInstant } from "../../src/lib/time";
import { E2E_ADMIN_EMAIL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";

/**
 * Units 2.6 and 2.6b, click-to-call through JustCall, on a phone (Pixel 7)
 * and on a desktop (done rule 3: each screen is checked for sideways
 * scrolling on both). The e2e server opens a fake instead of JustCall
 * (playwright.config.ts: JUSTCALL_DIALER_URL / JUSTCALL_APP_CALL_URL), which
 * records what the browser opened; GET /api/test/justcall/requests lists it.
 *
 * - Phone project: Call opens the JustCall app link (path `app/call`); there
 *   is no dialer dock.
 * - Desktop project: JustCall's dialer is docked inside the CRM page (unit
 *   2.6b). The tests can't load app.justcall.io, so the dock runs the fake
 *   dialer (src/components/dialer/fake-dialer-client.ts), which records each
 *   number it is handed (path `sdk/dial`, and `window.__properlyprFakeDialer.dialed`)
 *   and lets a test fire JustCall's call events. When the dock can't be used
 *   (failed to load, not signed in to JustCall, turned off), Call opens
 *   JustCall's web dialer window (path `dialer`) as in unit 2.6.
 *
 * - Today's Next up, the organization record and the slide-over have a Call
 *   button for a lead that may be called; the number stays as plain text and
 *   there is no tel: link. Calling hands JustCall the number, says
 *   "Calling through JustCall…", and the timeline gets "Call started by …
 *   through JustCall". A lead with no phone has no Call button.
 * - Desktop: the call's state (Ringing…, On a call, Call ended) shows in the
 *   dock and on the lead, and the dock and its call survive moving between pages.
 * - A do-not-call lead and a paused lead have no Call button anywhere, and
 *   nothing is ever dialled or opened for their numbers; a lead marked do not
 *   call while its page is open is refused by the server when Call is pressed,
 *   and nothing is dialled (done rules 2 and 5).
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type Opened = { method: string; path: string; query: Record<string, string>; rawQuery?: string };
type FakeDialerWindow = Window & {
  __properlyprFakeDialer?: { dialed: string[]; emit: (name: string, data: unknown) => void; login: () => void; logout: () => void };
  __properlyprFakeDialerMode?: string;
  __properlyprFakeDialerCreated?: number;
};

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `862${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

/**
 * Today's Next up is the first agreed time today no more than 15 minutes
 * before the browser's clock. The test rep also sees unassigned leads (the
 * seed's agreed times run 9:30 AM to 5:30 PM ET; other specs add unassigned
 * fixtures at 00:05 and 15:30), so with the real clock the test lead's 23:59
 * slot is only Next up late in the day. The browser's clock starts at 11:50 PM
 * ET today instead and runs on from there, so 23:59 is the next agreed time
 * at whatever hour the suite runs. The server's data and the ordering are
 * untouched.
 */
async function clockBeforeTestLead(page: Page) {
  await page.clock.install({ time: easternInstant(easternDate(), 23, 50) });
}

async function createLead(
  page: Page,
  body: {
    name: string;
    status?: string;
    repEmail?: string;
    phone: string | null;
    agreedTodayAt?: string;
    review?: { reason: string };
  },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `jcc.${label}.${testInfo.project.name}.${letters(8)}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return email;
}

/** What the browser opened in "JustCall" (the fake), or handed to the docked dialer, for this number. */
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

const isDesktop = (testInfo: TestInfo) => testInfo.project.name !== "phone";

/** The docked dialer (desktop only). */
const dock = (page: Page) => page.getByRole("region", { name: "JustCall dialer", includeHidden: true });
const dockStatus = (page: Page) => page.locator("[data-dialer-status]");

/** Waits for the dock to be up and signed in, so Call goes to it. */
async function dockReady(page: Page) {
  await expect(dock(page)).toHaveAttribute("data-dialer-availability", "ready");
}

/** The numbers the fake docked dialer was handed in this page. */
async function dockDialed(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as FakeDialerWindow).__properlyprFakeDialer?.dialed ?? []);
}

async function emit(page: Page, name: string, data: unknown) {
  await page.evaluate(([n, d]) => (window as FakeDialerWindow).__properlyprFakeDialer!.emit(n as string, d), [name, data] as const);
}

/** Closes the dialer windows the desktop project opened. */
async function closeDialers(page: Page) {
  for (const other of page.context().pages()) if (other !== page) await other.close();
}

/**
 * Taps Call in `scope` until the page answers (the button only works once the
 * page is interactive), then checks JustCall got the number: the docked
 * dialer on the desktop (`sdk/dial`), the app link on the phone (`app/call`).
 */
async function callThrough(page: Page, scope: Locator, phone: string, testInfo: TestInfo, opts: { inSlideOver?: boolean } = {}) {
  const desktop = isDesktop(testInfo);
  if (desktop) await dockReady(page);
  const before = (await openedFor(page, phone)).length;
  const dialledBefore = desktop ? (await dockDialed(page)).length : 0;
  await expect(async () => {
    await scope.getByRole("button", { name: "Call", exact: true }).click({ timeout: 2_000 });
    if (opts.inSlideOver && desktop) {
      // The slide-over (a modal) would cover the dock, so it closes once the number is in the dock.
      await expect(scope).toHaveCount(0, { timeout: 3_000 });
    } else {
      await expect(scope.locator('[data-call-status="calling"]')).toContainText("Calling through JustCall…", { timeout: 3_000 });
    }
  }).toPass({ timeout: 20_000 });
  await expect
    .poll(async () => (await openedFor(page, phone)).length, { message: "JustCall got the number" })
    .toBeGreaterThan(before);
  const opened = await openedFor(page, phone);
  if (desktop) {
    expect(opened.at(-1)).toMatchObject({ method: "POST", path: "sdk/dial", query: { number: `+1${phone}` } });
    expect((await dockDialed(page)).slice(dialledBefore)).toEqual([`+1${phone}`]);
    // No pop-up window: the dialer is in the page, open.
    expect(page.context().pages()).toHaveLength(1);
    await expect(dock(page)).toHaveAttribute("data-dialer-dock", "open");
    await expect(dockStatus(page)).toContainText("number ready. Press call in the dialer.");
  } else {
    expect(opened.at(-1)).toMatchObject({ method: "GET", path: "app/call", rawQuery: `?number=+1${phone}` });
  }
  if (!(opts.inSlideOver && desktop)) {
    // The fallback link to JustCall's web dialer, built by the server.
    await expect(scope.getByRole("link", { name: "Open JustCall's dialer" })).toHaveAttribute(
      "href",
      `http://localhost:3100/api/test/justcall/dialer?numbers=+1${phone}`,
    );
  }
  await closeDialers(page);
}

test("Call on Today's Next up, the record and the slide-over hands JustCall the number and is on the timeline", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const desktop = isDesktop(testInfo);
  const repEmail = await createRep(page, testInfo, "rep");
  const tag = `Jcc${letters(8)}`;
  const phone = randomPhone();
  const lead = await createLead(page, {
    name: `${tag} Callme ${testInfo.project.name}`,
    status: "interested",
    repEmail,
    phone,
    agreedTodayAt: "23:59",
  });
  const noPhone = await createLead(page, { name: `${tag} Nophone ${testInfo.project.name}`, repEmail, phone: null });

  await clockBeforeTestLead(page);
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);

  // Today's Next up: the number as text, a Call button, no tel: link.
  const nextUp = page.getByRole("region", { name: "Next up" });
  await expect(nextUp).toContainText(lead.name);
  await expect(nextUp.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  if (!desktop) {
    // Phones keep the JustCall app: no embedded JustCall dialer. Since unit 2.14 the dock's pill is
    // there too (it opens a number field that also opens the app), but no dialer frame and no open dock.
    await expect(page.locator("[data-fake-justcall-dialer], [data-dialer-dock]")).toHaveCount(0);
    await expect(page.locator("[data-dialer-pill]")).toHaveAttribute("data-dialer-pill", "app");
  }
  await expectNoHorizontalOverflow(page);
  await callThrough(page, nextUp, phone, testInfo);
  await expectNoHorizontalOverflow(page);

  if (desktop) {
    // JustCall's events: the dock's status line and the lead's own line follow the call.
    const created = await page.evaluate(() => (window as FakeDialerWindow).__properlyprFakeDialerCreated);
    await emit(page, "call-ringing", { direction: "outbound", from: "+17325550100", to: `+1${phone}`, call_sid: "CA-e2e-1" });
    await expect(dockStatus(page)).toHaveText(`${lead.name} · Ringing…`);
    await expect(nextUp.locator('[data-call-status="live"]')).toHaveText("Ringing…");
    await emit(page, "call-answered", { call_sid: "CA-e2e-1", direction: "outbound", answered_status: "answered" });
    await expect(nextUp.locator('[data-call-status="live"]')).toHaveText(/^On a call 0:0\d$/);
    await expect(dockStatus(page)).toContainText(`${lead.name} · On a call 0:0`);
    // The dock can't be turned off during a call.
    await expect(dock(page).getByRole("button", { name: "Turn off the dialer" })).toBeDisabled();
    await expectNoHorizontalOverflow(page);

    // Moving to another page (in-app navigation) keeps the same dock and its call.
    await page.locator("aside").getByRole("link", { name: "Organizations", exact: true }).click();
    await expect(page).toHaveURL(/\/organizations/);
    await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();
    await expect(dockStatus(page)).toContainText(`${lead.name} · On a call`);
    expect(await page.evaluate(() => (window as FakeDialerWindow).__properlyprFakeDialerCreated)).toBe(created);
    expect(await dockDialed(page)).toEqual([`+1${phone}`]);
    await emit(page, "call-ended", { call_sid: "CA-e2e-1", direction: "outbound", duration: 63 });
    await expect(dockStatus(page)).toHaveText(`${lead.name} · Call ended, 1:03`);
    // After the call it can be turned off again.
    await expect(dock(page).getByRole("button", { name: "Turn off the dialer" })).toBeEnabled();

    // Minimised: a pill with the call's state; the dialer stays loaded.
    await dock(page).getByRole("button", { name: "Minimise the dialer" }).click();
    const pill = page.locator("[data-dialer-pill]");
    await expect(pill).toContainText("Call ended, 1:03");
    await expect(dock(page)).toHaveAttribute("data-dialer-dock", "collapsed");
    await expect(dock(page)).toBeHidden();
    await expectNoHorizontalOverflow(page);
    await pill.click();
    await expect(dock(page)).toBeVisible();
    await page.locator("aside").getByRole("link", { name: "Today", exact: true }).click();
    await expect(nextUp.locator('[data-call-status="live"]')).toHaveText("Call ended, 1:03");
    expect(await page.evaluate(() => (window as FakeDialerWindow).__properlyprFakeDialerCreated)).toBe(created);
  }

  // The record.
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  const contact = page.getByRole("region", { name: "Contact", exact: true });
  await expect(contact.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  // The call from Today is already on the timeline.
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(/Call started by jcc\.rep\.\S+ through JustCall/);
  await expect(timeline).toContainText(`To ${formatted(phone)}.`);
  await expectNoHorizontalOverflow(page);
  const rowsBefore = await timeline.getByRole("listitem").filter({ hasText: /Call started by/ }).count();
  await callThrough(page, contact, phone, testInfo);
  await expect.poll(() => timeline.getByRole("listitem").filter({ hasText: /Call started by/ }).count()).toBeGreaterThan(rowsBefore);
  await expectNoHorizontalOverflow(page);

  // A lead with no phone: no Call button.
  await page.goto(`/organizations/${noPhone.organizationId}`);
  await expect(page.getByRole("region", { name: "Contact", exact: true })).toContainText("No phone number");
  await expect(page.locator("[data-click-to-call]")).toHaveCount(0);

  // The slide-over, from the list.
  await page.goto(`/organizations?q=${tag}`);
  await expect(page.locator("[data-lead-row]")).toHaveCount(2);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const sheet = page.getByRole("dialog", { name: lead.name });
  const openSheet = async () => {
    await expect(async () => {
      await page.getByRole("button", { name: lead.name, exact: true }).click({ timeout: 2_000 });
      await expect(sheet).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  };
  await openSheet();
  const sheetContact = sheet.getByRole("region", { name: "Contact" });
  await expect(sheetContact.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
  await expect(sheet.locator('a[href^="tel:"]')).toHaveCount(0);
  const sheetTimeline = sheet.getByRole("list", { name: "Timeline" });
  const sheetRowsBefore = await sheetTimeline.getByRole("listitem").filter({ hasText: /Call started by/ }).count();
  await callThrough(page, desktop ? sheet : sheetContact, phone, testInfo, { inSlideOver: true });
  if (desktop) {
    // The slide-over closed so the dock can be used; reopened, it has the new row.
    await expect(dockStatus(page)).toContainText(`${lead.name}: number ready.`);
    await openSheet();
  }
  await expect.poll(() => sheetTimeline.getByRole("listitem").filter({ hasText: /Call started by/ }).count()).toBeGreaterThan(sheetRowsBefore);
  await expectNoHorizontalOverflow(page);
});

test("do-not-call and paused leads have no Call button anywhere, and nothing is dialled or opened for them", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await createRep(page, testInfo, "blocked");
  const tag = `Jcd${letters(8)}`;
  const phones = { dnc: randomPhone(), paused: randomPhone() };
  const dnc = await createLead(page, { name: `${tag} Dnc ${testInfo.project.name}`, status: "do_not_call", repEmail, phone: phones.dnc });
  const paused = await createLead(page, {
    name: `${tag} Paused ${testInfo.project.name}`,
    status: "interested",
    repEmail,
    phone: phones.paused,
    agreedTodayAt: "23:59",
    review: { reason: "dnc_phone" },
  });

  await clockBeforeTestLead(page);
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  // On the desktop the dock is up and ready, so it isn't what stops a call.
  if (isDesktop(testInfo)) await dockReady(page);

  // Today's Next up: the paused lead says why, with no Call button.
  const nextUp = page.getByRole("region", { name: "Next up" });
  await expect(nextUp).toContainText(paused.name);
  await expect(nextUp.getByRole("link", { name: "Outreach paused: see Review" })).toBeVisible();
  await expect(nextUp.locator("[data-click-to-call]")).toHaveCount(0);
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The do-not-call record: the banner, the number as text, no Call.
  await page.goto(`/organizations/${dnc.organizationId}`);
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(page.locator('[data-contact="phone"]')).toHaveText(formatted(phones.dnc));
  await expect(page.locator('[data-click-to-call], a[href^="tel:"]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The paused record and both slide-overs.
  await page.goto(`/organizations/${paused.organizationId}`);
  await expect(page.getByRole("note", { name: "Outreach paused" })).toBeVisible();
  await expect(page.locator('[data-click-to-call], a[href^="tel:"]')).toHaveCount(0);
  await page.goto(`/organizations?q=${tag}`);
  await expect(page.locator("[data-lead-row]")).toHaveCount(2);
  for (const lead of [dnc, paused]) {
    const sheet = page.getByRole("dialog", { name: lead.name });
    await expect(async () => {
      await page.getByRole("button", { name: lead.name, exact: true }).click({ timeout: 2_000 });
      await expect(sheet).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await expect(sheet.getByRole("region", { name: "Contact" })).toContainText(formatted(lead === dnc ? phones.dnc : phones.paused));
    await expect(sheet.locator('[data-click-to-call], a[href^="tel:"]')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toHaveCount(0);
  }

  // Nothing was ever dialled or opened in JustCall for either number, and no call is on their timelines.
  expect(await openedFor(page, phones.dnc)).toEqual([]);
  expect(await openedFor(page, phones.paused)).toEqual([]);
  if (isDesktop(testInfo)) expect(await dockDialed(page)).toEqual([]);
  await page.goto(`/organizations/${paused.organizationId}`);
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("Call started by");
});

/** Signs an admin in in a browser of their own and marks the lead do not call from its record. */
async function markDoNotCallElsewhere(browser: Browser, organizationId: string, name: string) {
  const context = await browser.newContext();
  try {
    const admin = await context.newPage();
    await signInAs(admin, E2E_ADMIN_EMAIL);
    await expect(admin).toHaveURL(/\/today$/);
    await admin.goto(`/organizations/${organizationId}`);
    await expect(admin.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(async () => {
      await admin.getByRole("button", { name: "Mark do not call" }).click({ timeout: 2_000 });
      await expect(admin.getByRole("group", { name: `Mark ${name} do not call?` })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await admin.getByRole("group", { name: `Mark ${name} do not call?` }).getByRole("button", { name: "Mark do not call" }).click();
    await expect(admin.getByRole("note", { name: "Do not call" })).toBeVisible();
  } finally {
    await context.close();
  }
}

test("a lead marked do not call while its page is open: Call is refused by the server and nothing is dialled or opened", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await createRep(page, testInfo, "stale");
  const phone = randomPhone();
  const lead = await createLead(page, { name: `Jcs${letters(8)} Stale ${testInfo.project.name}`, status: "interested", repEmail, phone });

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  // This page hears nothing live, so its Call button stays after the lead is marked elsewhere.
  await page.route("**/api/events", (route) => route.abort());
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  const contact = page.getByRole("region", { name: "Contact", exact: true });
  await expect(contact.locator("[data-click-to-call]")).toHaveCount(1);
  if (isDesktop(testInfo)) await dockReady(page);

  await markDoNotCallElsewhere(browser, lead.organizationId, lead.name);

  // The stale button is pressed: the server refuses, and the browser dials and opens nothing.
  await expect(async () => {
    await contact.getByRole("button", { name: "Call", exact: true }).click({ timeout: 2_000 });
    await expect(contact.locator('[data-call-status="error"]')).toHaveText(
      "This lead is do-not-call. The CRM won't call, text, email or export it.",
      { timeout: 3_000 },
    );
  }).toPass({ timeout: 20_000 });
  expect(await openedFor(page, phone)).toEqual([]);
  if (isDesktop(testInfo)) {
    expect(await dockDialed(page)).toEqual([]);
    await expect(dockStatus(page)).not.toContainText("number ready");
  }
  expect(page.context().pages()).toHaveLength(1);
  await expect(page).toHaveURL(new RegExp(`/organizations/${lead.organizationId}$`));
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("Call started by");
  await expectNoHorizontalOverflow(page);
});

test.describe("when the dock can't be used, Call opens JustCall's window as before (desktop)", () => {
  test.skip(({ isMobile }) => isMobile, "Phones have no dock; they open the JustCall app.");

  async function setUp(page: Page, testInfo: TestInfo, mode: string | null) {
    if (mode) {
      await page.addInitScript((m) => {
        (window as FakeDialerWindow).__properlyprFakeDialerMode = m;
      }, mode);
    }
    const repEmail = await createRep(page, testInfo, "fallback");
    const phone = randomPhone();
    const lead = await createLead(page, { name: `Jcf${letters(8)} Fallback ${testInfo.project.name}`, status: "interested", repEmail, phone });
    await signInAs(page, repEmail);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    return { lead, phone, contact: page.getByRole("region", { name: "Contact", exact: true }) };
  }

  /** Call through JustCall's own window (unit 2.6's path), and nothing handed to the dock. */
  async function callThroughWindow(page: Page, contact: Locator, phone: string) {
    const before = (await openedFor(page, phone)).length;
    await expect(async () => {
      await contact.getByRole("button", { name: "Call", exact: true }).click({ timeout: 2_000 });
      await expect(contact.locator('[data-call-status="calling"]')).toContainText("Place the call in JustCall's dialer window.", {
        timeout: 3_000,
      });
    }).toPass({ timeout: 20_000 });
    await expect.poll(async () => (await openedFor(page, phone)).length).toBeGreaterThan(before);
    const opened = await openedFor(page, phone);
    expect(opened.at(-1)).toMatchObject({ method: "GET", path: "dialer", rawQuery: `?numbers=+1${phone}` });
    expect(opened.filter((r) => r.path === "sdk/dial")).toEqual([]);
    expect(page.context().pages().length).toBeGreaterThan(1);
    await closeDialers(page);
  }

  test("the dialer fails to load", async ({ page }, testInfo) => {
    const { contact, phone } = await setUp(page, testInfo, "unavailable");
    await expect(page.locator("[data-dialer-pill]")).toHaveAttribute("data-dialer-pill", "unavailable");
    await expect(page.locator("[data-dialer-pill]")).toContainText("Unavailable");
    await page.locator("[data-dialer-pill]").click();
    await expect(dockStatus(page)).toHaveText("JustCall's dialer couldn't load here. Call opens JustCall in its own window.");
    await expect(dock(page).getByRole("button", { name: "Try again" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await callThroughWindow(page, contact, phone);
  });

  test("JustCall's frame never answers", async ({ page }, testInfo) => {
    await page.clock.install();
    const { contact, phone } = await setUp(page, testInfo, "silent");
    await expect(dock(page)).toHaveAttribute("data-dialer-availability", "checking");
    await page.clock.fastForward(9_000);
    await expect(dock(page)).toHaveAttribute("data-dialer-availability", "unavailable");
    await callThroughWindow(page, contact, phone);
  });

  test("not signed in to JustCall in the dock, then signing in there", async ({ page }, testInfo) => {
    const { contact, phone } = await setUp(page, testInfo, "signed-out");
    await expect(page.locator("[data-dialer-pill]")).toContainText("Sign in to JustCall");
    await page.locator("[data-dialer-pill]").click();
    await expect(dockStatus(page)).toHaveText(
      "Sign in to JustCall below to call from here. Until then, Call opens JustCall in its own window.",
    );
    await expect(dock(page).locator("[data-fake-justcall-dialer]")).toContainText("Sign in to JustCall.");
    await callThroughWindow(page, contact, phone);

    // Signed in inside the dock: the next Call goes there.
    await page.evaluate(() => (window as FakeDialerWindow).__properlyprFakeDialer!.login());
    await dockReady(page);
    await callThrough(page, contact, phone, testInfo);
  });

  test("turned off, it stays off across a reload until turned back on", async ({ page }, testInfo) => {
    const { contact, phone } = await setUp(page, testInfo, null);
    await dockReady(page);
    await page.locator("[data-dialer-pill]").click();
    await dock(page).getByRole("button", { name: "Turn off the dialer" }).click();
    const turnOn = page.getByRole("button", { name: "Turn on JustCall dialer" });
    await expect(turnOn).toBeVisible();
    await expect(page.locator("[data-dialer-dock]")).toHaveCount(0);
    await callThroughWindow(page, contact, phone);

    await page.reload();
    await expect(turnOn).toBeVisible();
    await expect(page.locator("[data-fake-justcall-dialer]")).toHaveCount(0);
    await turnOn.click();
    await dockReady(page);
    await expect(dock(page)).toHaveAttribute("data-dialer-dock", "open");
    await callThrough(page, contact, phone, testInfo);
  });
});
