import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { callCompletedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.11, calls and assignment (done rules docs/done/phase2-followups.md 1
 * and 2), on a phone (Pixel 7) and a desktop (done rule 3: no sideways
 * scrolling on either).
 *
 * - A rep's Call on an unassigned lead's record claims it: the record shows
 *   the rep at once, an admin's open copy of the record shows them without a
 *   reload, and the timeline says "Assigned to … by their call".
 * - An admin unassigns from the record and from the slide-over; a rep has no
 *   Unassign button.
 * - A JustCall call to a do-not-call lead is on Review for an admin
 *   ("Calls with do-not-call leads") and not for the lead's own rep.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A ten-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `551${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

/** A rep of this test's own. The test sign-in names a person after their address, so this is also their name. */
async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<{ email: string; name: string }> {
  const name = `claim${label}${testInfo.project.name}${letters()}`;
  const email = `${name}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return { email, name };
}

async function createLead(
  page: Page,
  body: { name: string; status?: string; repEmail?: string; phone?: string },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

async function markDocument(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
}

async function expectNotReloaded(page: Page) {
  expect(
    await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true),
    "the page was reloaded",
  ).toBe(true);
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

const isDesktop = (testInfo: TestInfo) => testInfo.project.name !== "phone";

/**
 * Opens a lead's slide-over from the list. The click only works once the page
 * is interactive, so it is retried, but never once the sheet is open (it
 * covers the row, and a slow first open would otherwise turn every retry into
 * a blocked click).
 */
async function openSheet(page: Page, name: string): Promise<Locator> {
  const sheet = page.getByRole("dialog", { name });
  await expect(async () => {
    if (!(await sheet.isVisible())) await page.getByRole("button", { name, exact: true }).click({ timeout: 2_000 });
    await expect(sheet).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  return sheet;
}

/** Presses Call in `scope` until the page answers (it only works once the page is interactive). */
async function pressCall(page: Page, scope: Locator, testInfo: TestInfo) {
  if (isDesktop(testInfo)) {
    // The docked dialer (unit 2.6b) is up and signed in, so Call goes to it.
    await expect(page.getByRole("region", { name: "JustCall dialer", includeHidden: true })).toHaveAttribute(
      "data-dialer-availability",
      "ready",
    );
  }
  await expect(async () => {
    await scope.getByRole("button", { name: "Call", exact: true }).click({ timeout: 2_000 });
    await expect(scope.locator('[data-call-status="calling"]')).toContainText("Calling through JustCall…", { timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  for (const other of page.context().pages()) if (other !== page) await other.close();
}

test("a rep's Call on an unassigned lead claims it: the record shows the rep at once and on an admin's open record live", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const rep = await createRep(page, testInfo, "caller");
  const phone = randomPhone();
  const lead = await createLead(page, { name: `Claimcall ${testInfo.project.name} ${letters()}`, status: "interested", phone });

  // An admin has the record open.
  const adminContext = await browser.newContext();
  try {
    const adminPage = await adminContext.newPage();
    await signInAsAdmin(adminPage);
    await adminPage.goto(`/organizations/${lead.organizationId}`);
    const adminWork = adminPage.getByRole("region", { name: "Status and work" });
    await expect(adminWork).toContainText("Unassigned");
    await waitForLive(adminPage);
    await markDocument(adminPage);

    // The rep opens it: unassigned, and theirs to call.
    await signInAs(page, rep.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    const work = page.getByRole("region", { name: "Status and work" });
    await expect(work).toContainText("Unassigned");
    await expect(work.getByRole("button", { name: "Assign to me" })).toBeVisible();
    const contact = page.getByRole("region", { name: "Contact", exact: true });
    await expect(contact.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
    await waitForLive(page);

    await pressCall(page, contact, testInfo);

    // The rep's own record: theirs now, with the row on the timeline.
    await expect(work).toContainText(new RegExp(`Rep\\s*${rep.name}`));
    await expect(work.getByRole("button", { name: "Assign to me" })).toHaveCount(0);
    // A rep never gets Unassign.
    await expect(work.getByRole("button", { name: "Unassign", exact: true })).toHaveCount(0);
    const timeline = page.getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText(`Assigned to ${rep.name} by their call`);
    await expect(timeline).toContainText(new RegExp(`Call started by ${rep.name} through JustCall`));
    await expectNoHorizontalOverflow(page);

    // The admin's open record: the rep shows without a reload.
    await expect(adminWork).toContainText(new RegExp(`Rep\\s*${rep.name}`));
    await expect(adminPage.getByRole("list", { name: "Timeline" })).toContainText(`Assigned to ${rep.name} by their call`);
    await expectNotReloaded(adminPage);
    await expectNoHorizontalOverflow(adminPage);
  } finally {
    await adminContext.close();
  }
});

test("an admin unassigns from the record and the slide-over; a rep has no Unassign", async ({ page, browser }, testInfo) => {
  test.setTimeout(120_000);
  const rep = await createRep(page, testInfo, "owner");
  const tag = `Unassign${letters()}`;
  const onRecord = await createLead(page, { name: `${tag} Record ${testInfo.project.name}`, repEmail: rep.email });
  const onSheet = await createLead(page, { name: `${tag} Sheet ${testInfo.project.name}`, repEmail: rep.email });
  const repsOwn = await createLead(page, { name: `${tag} Own ${testInfo.project.name}`, repEmail: rep.email });

  await signInAsAdmin(page);

  // The record.
  await page.goto(`/organizations/${onRecord.organizationId}`);
  const work = page.getByRole("region", { name: "Status and work" });
  await expect(work).toContainText(new RegExp(`Rep\\s*${rep.name}`));
  await waitForLive(page);
  await expectNoHorizontalOverflow(page);
  await work.getByRole("button", { name: "Unassign", exact: true }).click();
  await expect(toasts(page)).toContainText(`Unassigned ${onRecord.name} from ${rep.name}.`);
  await expect(work).toContainText(/Rep\s*Unassigned/);
  await expect(work.getByRole("button", { name: "Unassign", exact: true })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("Unassigned");
  await expectNoHorizontalOverflow(page);
  // The toast's Undo gives the lead back to its rep.
  await toasts(page).getByRole("button", { name: "Undo" }).click();
  await expect(toasts(page)).toContainText(`${onRecord.name} is back with ${rep.name}.`);
  await expect(work).toContainText(new RegExp(`Rep\\s*${rep.name}`));
  await expect(work.getByRole("button", { name: "Unassign", exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Assigned to ${rep.name}`);
  await expectNoHorizontalOverflow(page);

  // The slide-over, from the list.
  await page.goto(`/organizations?q=${encodeURIComponent(onSheet.name)}`);
  await waitForLive(page);
  const sheet = await openSheet(page, onSheet.name);
  const sheetWork = sheet.getByRole("region", { name: "Work", exact: true });
  await expect(sheetWork).toContainText(new RegExp(`Rep\\s*${rep.name}`));
  await expectNoHorizontalOverflow(page);
  await sheetWork.getByRole("button", { name: "Unassign", exact: true }).click();
  await expect(toasts(page)).toContainText(`Unassigned ${onSheet.name} from ${rep.name}.`);
  await expect(sheetWork).toContainText(/Rep\s*Unassigned/);
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText("Unassigned");
  // The table row behind it follows.
  await expect(page.locator(`[data-lead-row="${onSheet.leadId}"]`)).not.toContainText(rep.name);
  await expectNoHorizontalOverflow(page);

  // The rep: their own lead shows their name and no Unassign, on the record and the slide-over.
  const repContext = await browser.newContext();
  try {
    const repPage = await repContext.newPage();
    await signInAs(repPage, rep.email);
    await expect(repPage).toHaveURL(/\/today$/);
    await repPage.goto(`/organizations/${repsOwn.organizationId}`);
    const repWork = repPage.getByRole("region", { name: "Status and work" });
    await expect(repWork).toContainText(new RegExp(`Rep\\s*${rep.name}`));
    await expect(repWork.getByRole("button", { name: "Unassign", exact: true })).toHaveCount(0);
    await repPage.goto(`/organizations?q=${encodeURIComponent(repsOwn.name)}`);
    await waitForLive(repPage);
    const repSheet = await openSheet(repPage, repsOwn.name);
    const repSheetWork = repSheet.getByRole("region", { name: "Work", exact: true });
    await expect(repSheetWork).toContainText(new RegExp(`Rep\\s*${rep.name}`));
    await expect(repSheetWork.getByRole("button", { name: "Unassign", exact: true })).toHaveCount(0);
    await expectNoHorizontalOverflow(repPage);
  } finally {
    await repContext.close();
  }
});

test("a JustCall call to a do-not-call lead is on Review for an admin and not for the lead's rep", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const rep = await createRep(page, testInfo, "dnc");
  const phone = randomPhone();
  const lead = await createLead(page, {
    name: `Dnccall ${testInfo.project.name} ${letters()}`,
    status: "do_not_call",
    repEmail: rep.email,
    phone,
  });

  // JustCall: a signed delivery from a client with no session. The rep dialled the number by hand.
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const body = callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, {
      id: Math.floor(Math.random() * 1e9),
      contactNumber: `1${phone}`,
      agentEmail: rep.email,
    });
    const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
    expect(response.status()).toBe(200);
  } finally {
    await justcall.dispose();
  }

  // The admin: on Review, under its own reason, with the call.
  await signInAsAdmin(page);
  await page.goto("/review?reason=dnc_call");
  await expect(page.getByRole("heading", { name: "Calls with do-not-call leads" }).first()).toBeVisible();
  const item = page.locator("[data-review-item]").filter({ hasText: lead.name });
  await expect(item).toHaveCount(1);
  await expect(item).toContainText("Do not call");
  await expect(item).toContainText(`called ${formatted(phone)} through JustCall`);
  await expect(item).toContainText("The lead is marked do not call.");
  await expect(item.getByRole("button", { name: "Mark resolved" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  // And on the organization's record. The timeline note is kept too.
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator("[data-review-item]").filter({ hasText: "Calls with do-not-call leads" })).toHaveCount(1);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("Call received for a do-not-call lead.");
  await expectNoHorizontalOverflow(page);

  // The lead's own rep: not on Review, not on the record.
  const repContext = await browser.newContext();
  try {
    const repPage = await repContext.newPage();
    await signInAs(repPage, rep.email);
    await expect(repPage).toHaveURL(/\/today$/);
    await repPage.goto("/review");
    await expect(repPage.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
    await expect(repPage.locator("[data-review-item]").filter({ hasText: lead.name })).toHaveCount(0);
    await expect(repPage.getByText("Calls with do-not-call leads")).toHaveCount(0);
    await repPage.goto("/review?reason=dnc_call");
    await expect(repPage.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
    await expect(repPage.locator("[data-review-item]").filter({ hasText: lead.name })).toHaveCount(0);
    await repPage.goto(`/organizations/${lead.organizationId}`);
    await expect(repPage.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await expect(repPage.locator("[data-review-item]")).toHaveCount(0);
    await expectNoHorizontalOverflow(repPage);
  } finally {
    await repContext.close();
  }
});
