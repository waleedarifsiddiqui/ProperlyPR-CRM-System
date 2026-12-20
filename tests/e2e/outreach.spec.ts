import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.3c on a phone and on a desktop (done rule 3: each screen is checked
 * for sideways scrolling on both projects):
 *
 * - A rep adds an organization whose phone is a do-not-call lead's number:
 *   the form says so, "Add anyway" adds it unassigned and on Review, its
 *   record and slide-over show "Outreach paused" with no Call or Email links,
 *   Review names the do-not-call lead to the admin but not to the rep, and the
 *   admin's "Mark resolved" brings the Call link back on the rep's open record
 *   without a reload.
 * - "Mark do not call" on the Review item settles it in one click.
 * - Clearing do not call gives the lead the status it had before.
 * - Unit 2.4b: marking a lead do not call pauses another rep's lead with the
 *   same number on its open record; unit 2.4d: so does an admin giving a lead
 *   that is already do not call that number on the record.
 *
 * Each test makes its own reps (POST /api/test/users) and leads (POST
 * /api/test/fixtures).
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Outreach ${label} ${testInfo.project.name} ${letters()}`;
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `551${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

async function createLead(
  page: Page,
  body: { name: string; status?: string; repEmail?: string; phone?: string; doNotCall?: boolean },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `out.${label}.${testInfo.project.name}.${letters(8)}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return email;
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

/** Anything that could contact the lead: the old links, the Call button (unit 2.6) and the Email button (unit 2.10). */
const contactLinks = 'a[href^="tel:"], a[href^="mailto:"], a[href^="sms:"], [data-click-to-call], [data-email-compose]';

test("a hand-added organization with a do-not-call lead's number is paused until it is resolved on Review", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await createRep(page, testInfo, "adder");
  const ownerEmail = await createRep(page, testInfo, "owner");
  const phone = randomPhone();
  const dnc = await createLead(page, { name: uniqueName(testInfo, "Dnclead"), status: "do_not_call", repEmail: ownerEmail, phone });
  const name = uniqueName(testInfo, "Paused");

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/organizations/new");
  const form = page.getByRole("form", { name: "Add organization" });
  await expect(form.getByLabel("Assigned rep")).toHaveValue("unassigned");
  await form.getByLabel("Organization name").fill(name);
  await form.getByLabel("Phone", { exact: true }).fill(formatted(phone));
  await form.getByLabel("Working email").fill("pat@example.org");
  await form.getByRole("button", { name: "Add organization" }).click();

  const warning = form.locator("[data-duplicate-warning]");
  await expect(warning.locator("[data-dnc-phone-warning]")).toContainText("This phone is a do-not-call lead's number.");
  await expect(warning).toContainText("An organization assigned to another rep: same phone number, do not call");
  await expect(page.getByText(dnc.name)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await form.getByRole("button", { name: "Add anyway" }).click();
  await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(toasts(page)).toContainText("It is on Review: phone matches a do-not-call lead.");
  const paused = page.getByRole("note", { name: "Outreach paused" });
  await expect(paused).toContainText("Outreach paused: phone matches a do-not-call lead, see Review");
  await expect(paused.getByRole("link", { name: "Open Review" })).toHaveAttribute("href", "/review?reason=dnc_phone");
  await expect(page.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
  await expect(page.locator(contactLinks)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Unassigned");
  await expect(page.getByText(/Outreach to this lead is paused until this is resolved\./)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  const recordUrl = page.url();

  // The rep's Review: the item, without the other rep's organization.
  await page.goto("/review");
  const group = page.locator('[data-review-group="dnc_phone"]');
  await expect(group.getByRole("heading", { name: /^Phone matches a do-not-call lead/ })).toBeVisible();
  await expect(group).toContainText(`${formatted(phone)} is also the number of a do-not-call lead assigned to another rep.`);
  await expect(group.getByRole("button", { name: `Mark do not call: ${name}` })).toBeVisible();
  // Unassigned: an admin (or its rep, once it has one) resolves it.
  await expect(group.getByRole("button", { name: `Mark resolved: ${name}` })).toHaveCount(0);
  await expect(page.getByText(dnc.name)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The slide-over says the same and offers no contact links.
  await group.getByRole("button", { name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name });
  await expect(sheet.getByRole("note", { name: "Outreach paused" })).toBeVisible();
  await expect(sheet.locator(contactLinks)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The rep keeps the record open; an admin resolves the item elsewhere.
  await page.goto(recordUrl);
  await expect(page.getByRole("note", { name: "Outreach paused" })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const admin = await adminContext(browser);
  try {
    await admin.page.goto("/review?reason=dnc_phone");
    const adminGroup = admin.page.locator('[data-review-group="dnc_phone"]');
    await expect(adminGroup).toContainText(`${formatted(phone)} is also the number of ${dnc.name} (do not call).`);
    await adminGroup.getByRole("button", { name: `Mark resolved: ${name}` }).click();
    await expect(toasts(admin.page)).toContainText(`Marked ${name} resolved.`);
  } finally {
    await admin.close();
  }
  await expect(page.getByRole("note", { name: "Outreach paused" })).toHaveCount(0);
  // Unit 2.6: the Call button (through JustCall) is back.
  await expect(page.getByRole("button", { name: "Call", exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("Outreach is no longer paused.");
  await expectNoHorizontalOverflow(page);
});

test("'Mark do not call' on the Review item settles it in one click", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await signInAsAdmin(page);
  const phone = randomPhone();
  await createLead(page, { name: uniqueName(testInfo, "Original"), status: "do_not_call", phone });
  const name = uniqueName(testInfo, "Same");
  await page.goto("/organizations/new");
  const form = page.getByRole("form", { name: "Add organization" });
  await expect(form.getByLabel("Assigned rep")).toHaveValue("unassigned");
  await form.getByLabel("Organization name").fill(name);
  await form.getByLabel("Phone", { exact: true }).fill(formatted(phone));
  await form.getByRole("button", { name: "Add organization" }).click();
  await form.getByRole("button", { name: "Add anyway" }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();

  await page.goto("/review?reason=dnc_phone");
  const group = page.locator('[data-review-group="dnc_phone"]');
  await expectNoHorizontalOverflow(page);
  await group.getByRole("button", { name: `Mark do not call: ${name}` }).click();
  await expect(toasts(page)).toContainText(`Marked ${name} do not call. The item is resolved.`);
  await expect(group.getByRole("button", { name, exact: true })).toHaveCount(0);
  await page.goto("/do-not-call");
  await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
});

test("marking a lead do not call pauses another rep's lead with the same number, live and on Review (unit 2.4b)", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await createRep(page, testInfo, "sharer");
  const ownerEmail = await createRep(page, testInfo, "marked");
  const phone = randomPhone();
  const marked = await createLead(page, { name: uniqueName(testInfo, "Marked"), status: "interested", repEmail: ownerEmail, phone });
  const sharer = await createLead(page, { name: uniqueName(testInfo, "Sharer"), status: "interested", repEmail, phone });

  // The rep has the other lead's record open: it can be called.
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${sharer.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: sharer.name })).toBeVisible();
  await expect(page.getByRole("button", { name: "Call", exact: true })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();

  // An admin marks the first lead do not call, elsewhere.
  const admin = await adminContext(browser);
  try {
    await admin.page.goto(`/organizations/${marked.organizationId}`);
    await expect(admin.page.locator('[data-live-state="live"]').first()).toBeAttached();
    const confirm = admin.page.getByRole("group", { name: `Mark ${marked.name} do not call?` });
    await expect(async () => {
      await admin.page.getByRole("button", { name: "Mark do not call" }).click();
      await expect(confirm).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await confirm.getByRole("button", { name: "Mark do not call" }).click();
    await expect(toasts(admin.page)).toContainText(`Marked ${marked.name} do not call.`);

    // Without a reload, the rep's record loses its Call button and says why.
    const paused = page.getByRole("note", { name: "Outreach paused" });
    await expect(paused).toContainText("Outreach paused: phone matches a do-not-call lead, see Review");
    await expect(page.locator(contactLinks)).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Timeline" })).toContainText(
      "Outreach paused: this phone is also the number of another lead that was just marked do not call.",
    );
    await expect(page.getByText(marked.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The record's own Review item is titled by the mark, without the other rep's organization.
    await page.reload();
    const needsReview = page.getByRole("region", { name: "Needs review" });
    await expect(needsReview).toContainText(/Phone matches a lead assigned to another rep, marked do not call (today|yesterday) at \d{1,2}:\d{2} [AP]M ET/);
    await expect(needsReview).toContainText(`Both have ${formatted(phone)}. Outreach to this lead is paused until this is resolved.`);
    await expect(page.getByText(marked.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The rep's Review: the same, with "Mark resolved" (it is their lead).
    await page.goto("/review?reason=dnc_phone");
    const group = page.locator('[data-review-group="dnc_phone"]');
    const row = group.locator("li", { has: page.getByRole("button", { name: sharer.name, exact: true }) });
    await expect(row.locator("[data-dnc-mark]")).toHaveText(
      /^Phone matches a lead assigned to another rep, marked do not call (today|yesterday) at \d{1,2}:\d{2} [AP]M ET$/,
    );
    await expect(page.getByText(marked.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The admin's Review names the marked lead and who marked it.
    await admin.page.goto("/review?reason=dnc_phone");
    const adminRow = admin.page
      .locator('[data-review-group="dnc_phone"] li')
      .filter({ has: admin.page.getByRole("button", { name: sharer.name, exact: true }) });
    await expect(adminRow.locator("[data-dnc-mark]")).toHaveText(
      new RegExp(`^Phone matches ${marked.name}, marked do not call (today|yesterday) at \\d{1,2}:\\d{2} [AP]M ET by \\S+`),
    );
    await expectNoHorizontalOverflow(admin.page);
  } finally {
    await admin.close();
  }

  // The rep resolves it after checking the number: the Call button is back.
  const group = page.locator('[data-review-group="dnc_phone"]');
  await group.getByRole("button", { name: `Mark resolved: ${sharer.name}` }).click();
  await expect(toasts(page)).toContainText(`Marked ${sharer.name} resolved.`);
  await page.goto(`/organizations/${sharer.organizationId}`);
  await expect(page.getByRole("note", { name: "Outreach paused" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Call", exact: true })).toBeVisible();
});

test("giving a do-not-call lead another rep's lead's number pauses that lead, live and on Review (unit 2.4d)", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  // Short labels: the rep's name (from the address) shows on /interested, which other tests check for width.
  const repEmail = await createRep(page, testInfo, "pshare");
  const ownerEmail = await createRep(page, testInfo, "dncown");
  const phone = randomPhone();
  const dnc = await createLead(page, {
    name: uniqueName(testInfo, "Dncedited"),
    status: "do_not_call",
    repEmail: ownerEmail,
    phone: randomPhone(),
  });
  const sharer = await createLead(page, { name: uniqueName(testInfo, "Phonesharer"), status: "interested", repEmail, phone });

  // The rep has their lead's record open: it can be called.
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${sharer.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: sharer.name })).toBeVisible();
  await expect(page.getByRole("button", { name: "Call", exact: true })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();

  // An admin, elsewhere, edits the do-not-call lead's phone to the rep's lead's number.
  const admin = await adminContext(browser);
  try {
    await admin.page.goto(`/organizations/${dnc.organizationId}`);
    await expect(admin.page.getByRole("heading", { level: 1, name: dnc.name })).toBeVisible();
    await expect(admin.page.locator('[data-live-state="live"]').first()).toBeAttached();
    await admin.page.getByRole("button", { name: "Edit details" }).click();
    const form = admin.page.getByRole("form", { name: "Edit details" });
    await form.getByLabel("Phone", { exact: true }).fill(formatted(phone));
    await expectNoHorizontalOverflow(admin.page);
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(toasts(admin.page)).toContainText(`Saved changes to ${dnc.name}.`);
    await expect(admin.page.getByRole("region", { name: "Contact", exact: true })).toContainText(formatted(phone));
    await expectNoHorizontalOverflow(admin.page);

    // Without a reload, the rep's record loses its Call button and says why.
    const paused = page.getByRole("note", { name: "Outreach paused" });
    await expect(paused).toContainText("Outreach paused: phone matches a do-not-call lead, see Review");
    await expect(page.locator(contactLinks)).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Timeline" })).toContainText(
      "Outreach paused: this phone was just added to another lead that is marked do not call.",
    );
    await expect(page.getByText(dnc.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The record's own Review item says what happened, without the other rep's organization or who did it.
    await page.reload();
    const needsReview = page.getByRole("region", { name: "Needs review" });
    await expect(needsReview).toContainText(
      /Phone matches a do-not-call lead assigned to another rep, given this number (today|yesterday) at \d{1,2}:\d{2} [AP]M ET/,
    );
    await expect(needsReview).toContainText(`Both have ${formatted(phone)}. Outreach to this lead is paused until this is resolved.`);
    await expect(page.locator(contactLinks)).toHaveCount(0);
    await expect(page.getByText(dnc.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The rep's Review: the same line, nothing more.
    await page.goto("/review?reason=dnc_phone");
    const row = page
      .locator('[data-review-group="dnc_phone"] li')
      .filter({ has: page.getByRole("button", { name: sharer.name, exact: true }) });
    await expect(row.locator("[data-dnc-mark]")).toHaveText(
      /^Phone matches a do-not-call lead assigned to another rep, given this number (today|yesterday) at \d{1,2}:\d{2} [AP]M ET$/,
    );
    await expect(page.getByText(dnc.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The admin's Review names the do-not-call lead and who gave it the number.
    await admin.page.goto("/review?reason=dnc_phone");
    const adminRow = admin.page
      .locator('[data-review-group="dnc_phone"] li')
      .filter({ has: admin.page.getByRole("button", { name: sharer.name, exact: true }) });
    await expect(adminRow.locator("[data-dnc-mark]")).toHaveText(
      new RegExp(`^Phone matches ${dnc.name}, a do-not-call lead given this number (today|yesterday) at \\d{1,2}:\\d{2} [AP]M ET by \\S+`),
    );
    await expectNoHorizontalOverflow(admin.page);
  } finally {
    await admin.close();
  }

  // The rep resolves it after checking the number: the Call button is back.
  await page
    .locator('[data-review-group="dnc_phone"]')
    .getByRole("button", { name: `Mark resolved: ${sharer.name}` })
    .click();
  await expect(toasts(page)).toContainText(`Marked ${sharer.name} resolved.`);
  await page.goto(`/organizations/${sharer.organizationId}`);
  await expect(page.getByRole("note", { name: "Outreach paused" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Call", exact: true })).toBeVisible();
});

test("clearing do not call gives the lead the status it had before", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Restore"), status: "interested", phone: randomPhone() });

  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  // The confirmation only opens once the record is interactive, so retry the click until it does.
  const confirm = page.getByRole("group", { name: `Mark ${lead.name} do not call?` });
  await expect(async () => {
    await page.getByRole("button", { name: "Mark do not call" }).click();
    await expect(confirm).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await confirm.getByRole("button", { name: "Mark do not call" }).click();
  await expect(toasts(page)).toContainText(`Marked ${lead.name} do not call.`);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("do_not_call");
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();

  await page.goto("/do-not-call");
  const item = page.locator(`[data-dnc-item="${lead.leadId}"]`);
  await item.getByRole("button", { name: `Clear do not call: ${lead.name}` }).click();
  const clear = item.getByRole("form", { name: `Clear do not call on ${lead.name}?` });
  await clear.getByLabel("Reason (required)").fill("Marked on the wrong record");
  await expectNoHorizontalOverflow(page);
  await clear.getByRole("button", { name: "Clear do not call" }).click();
  await expect(toasts(page)).toContainText(`Cleared do not call on ${lead.name}. Its status is Interested.`);

  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("interested");
  await expect(page.getByRole("note", { name: "Do not call" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("cleared do not call and moved it to Interested");
  await expectNoHorizontalOverflow(page);
});
