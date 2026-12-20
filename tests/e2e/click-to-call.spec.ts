import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { easternDate, easternInstant } from "../../src/lib/time";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";

/**
 * Unit 2.6, click-to-call through JustCall, on a phone (Pixel 7) and on a
 * desktop (done rule 3: each screen is checked for sideways scrolling on
 * both). The e2e server opens a fake instead of JustCall
 * (playwright.config.ts: JUSTCALL_DIALER_URL / JUSTCALL_APP_CALL_URL), which
 * records what the browser opened; GET /api/test/justcall/requests lists it.
 * On the phone project the JustCall app link is opened (path `app/call`); on
 * the desktop project the web dialer window (path `dialer`).
 *
 * - Today's Next up, the organization record and the slide-over have a Call
 *   button for a lead that may be called; the number stays as plain text and
 *   there is no tel: link. Calling opens JustCall with the number, says
 *   "Calling through JustCall…", and the timeline gets "Call started by …
 *   through JustCall". A lead with no phone has no Call button.
 * - A do-not-call lead and a paused lead have no Call button anywhere, and
 *   nothing is ever opened for their numbers (done rules 2 and 5).
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type Opened = { method: string; path: string; query: Record<string, string>; rawQuery?: string };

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

/** What the browser opened in "JustCall" (the fake) for this number. */
async function openedFor(page: Page, phone: string): Promise<Opened[]> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  const { requests } = (await response.json()) as { requests: Opened[] };
  return requests.filter((r) => (r.path === "dialer" || r.path === "app/call") && (r.rawQuery ?? "").includes(phone));
}

/** Where this project opens JustCall: the app on the phone, the web dialer on the desktop. */
function expectedTarget(testInfo: TestInfo, phone: string): { path: string; rawQuery: string } {
  return testInfo.project.name === "phone"
    ? { path: "app/call", rawQuery: `?number=+1${phone}` }
    : { path: "dialer", rawQuery: `?numbers=+1${phone}` };
}

/** Closes the dialer windows the desktop project opened. */
async function closeDialers(page: Page) {
  for (const other of page.context().pages()) if (other !== page) await other.close();
}

/**
 * Taps Call in `scope` until the page answers (the button only works once the
 * page is interactive), then checks the browser opened JustCall with the number.
 */
async function callThrough(page: Page, scope: Locator, phone: string, testInfo: TestInfo) {
  const before = (await openedFor(page, phone)).length;
  await expect(async () => {
    await scope.getByRole("button", { name: "Call", exact: true }).click({ timeout: 2_000 });
    await expect(scope.locator('[data-call-status="calling"]')).toContainText("Calling through JustCall…", { timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await expect
    .poll(async () => (await openedFor(page, phone)).length, { message: "JustCall opened with the number" })
    .toBeGreaterThan(before);
  const opened = await openedFor(page, phone);
  expect(opened.at(-1)).toMatchObject({ method: "GET", ...expectedTarget(testInfo, phone) });
  // The CRM's own page stayed where it was.
  await expect(scope.getByRole("link", { name: "Open JustCall's dialer" })).toHaveAttribute(
    "href",
    `http://localhost:3100/api/test/justcall/dialer?numbers=+1${phone}`,
  );
  await closeDialers(page);
}

test("Call on Today's Next up, the record and the slide-over opens JustCall with the number and is on the timeline", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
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
  await expectNoHorizontalOverflow(page);
  await callThrough(page, nextUp, phone, testInfo);
  await expectNoHorizontalOverflow(page);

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
  await expect(async () => {
    await page.getByRole("button", { name: lead.name, exact: true }).click({ timeout: 2_000 });
    await expect(sheet).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const sheetContact = sheet.getByRole("region", { name: "Contact" });
  await expect(sheetContact.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
  await expect(sheet.locator('a[href^="tel:"]')).toHaveCount(0);
  const sheetTimeline = sheet.getByRole("list", { name: "Timeline" });
  const sheetRowsBefore = await sheetTimeline.getByRole("listitem").filter({ hasText: /Call started by/ }).count();
  await callThrough(page, sheetContact, phone, testInfo);
  await expect.poll(() => sheetTimeline.getByRole("listitem").filter({ hasText: /Call started by/ }).count()).toBeGreaterThan(sheetRowsBefore);
  await expectNoHorizontalOverflow(page);
});

test("do-not-call and paused leads have no Call button anywhere, and nothing is opened for them", async ({ page }, testInfo) => {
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

  // Nothing was ever opened in JustCall for either number, and no call is on their timelines.
  expect(await openedFor(page, phones.dnc)).toEqual([]);
  expect(await openedFor(page, phones.paused)).toEqual([]);
  await page.goto(`/organizations/${paused.organizationId}`);
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("Call started by");
});
