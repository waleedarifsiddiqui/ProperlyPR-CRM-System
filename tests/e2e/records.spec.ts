import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 1.7 on a phone and on a desktop (done rule 3: every new screen and
 * form is checked for sideways scrolling on both projects; the main `page` of
 * each test uses the project's device):
 *
 * - Trash: a rep moves an organization to Trash from its record, another
 *   person's open list drops it live, Trash lists it (Restore only for the
 *   person who moved it), Restore brings it back with its status and timeline;
 *   an admin's bulk Move to Trash with Undo; Move to Trash from a board card's
 *   lead sheet.
 * - Do Not Call: the list with when/who/why, plain-text contacts, no Clear
 *   button for reps; an admin clears with a required reason.
 * - Add organization: a rep adds one for themselves with a duplicate warning
 *   that never names another rep's organization; an admin picks the rep.
 * - Review: filter by reason, a rep never sees another rep's organization
 *   name, and an item on an organization moved to Trash leaves the list.
 *
 * Each test makes its own reps (POST /api/test/users) and leads (POST
 * /api/test/fixtures). Names end in letters only (until unit 1.8 the list
 * search treated any three digits as a phone number).
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Records ${label} ${testInfo.project.name} ${letters()}`;
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `732${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

async function createLead(
  page: Page,
  body: {
    name: string;
    status?: string;
    repEmail?: string;
    phone?: string;
    ein?: string;
    doNotCall?: boolean;
    review?: { reason: string; details?: Record<string, unknown> };
  },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A new approved rep of this test's own (the stub sign-in renames people, so seeded reps aren't used). */
async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `rec.${label}.${testInfo.project.name}.${letters(8)}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return email;
}

async function signedInContext(browser: Browser, email: string | null): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext();
  const other = await context.newPage();
  if (email) {
    await signInAs(other, email);
    await expect(other).toHaveURL(/\/today$/);
  } else {
    await signInAsAdmin(other);
  }
  return { page: other, close: () => context.close() };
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

test("a rep moves an organization to Trash, another open list drops it live, and only they restore it", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const repEmail = await createRep(page, testInfo, "trasher");
  const otherRep = await createRep(page, testInfo, "watcher");
  // Unassigned: both reps can see it; the first one moves it to Trash.
  const lead = await createLead(page, { name: uniqueName(testInfo, "Trash"), status: "interested" });

  const watcher = await signedInContext(browser, otherRep);
  try {
    await watcher.page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await expect(watcher.page.locator(`[data-lead-row="${lead.leadId}"]`)).toBeVisible();
    await waitForLive(watcher.page);
    await markDocument(watcher.page);

    await signInAs(page, repEmail);
    await expect(page).toHaveURL(/\/today$/);

    // Reps move one organization at a time: no Move to Trash in the bulk bar.
    await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await page.getByRole("checkbox", { name: `Select ${lead.name}` }).check();
    const bulk = page.getByRole("region", { name: "Selected leads" });
    await expect(bulk).toBeVisible();
    await expect(bulk.getByRole("button", { name: "Move to Trash" })).toHaveCount(0);

    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await page.getByRole("button", { name: "Move to Trash" }).click();
    const confirm = page.getByRole("group", { name: `Move ${lead.name} to Trash?` });
    await expect(confirm).toContainText("can be restored from Trash");
    await expectNoHorizontalOverflow(page);
    await confirm.getByRole("button", { name: "Move to Trash" }).click();
    await expect(toasts(page)).toContainText(`Moved ${lead.name} to Trash.`);
    // The record now says it is in Trash, with Restore for the person who moved it.
    await expect(page.getByText("This organization is in Trash")).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The other rep's open list drops it without a reload, and downloads leave it out.
    await expect(watcher.page.locator(`[data-lead-row="${lead.leadId}"]`)).toHaveCount(0);
    await expectNotReloaded(watcher.page);
    const csv = await (await page.request.get(`/api/leads/export?q=${encodeURIComponent(lead.name)}`)).text();
    expect(csv).not.toContain(lead.name);

    // Trash lists it. The other rep sees it but can't restore it.
    await watcher.page.goto("/trash");
    const watched = watcher.page.locator(`[data-trash-item="${lead.organizationId}"]`);
    await expect(watched).toBeVisible();
    await expect(watched.getByRole("button", { name: `Restore ${lead.name}` })).toHaveCount(0);
    await expect(watched).toContainText("The person who moved it here or an admin can restore it");
    await waitForLive(watcher.page);

    await page.goto("/trash");
    await expect(page.getByRole("heading", { level: 1, name: "Trash" })).toBeVisible();
    const item = page.locator(`[data-trash-item="${lead.organizationId}"]`);
    await expect(item).toContainText("by you");
    await expect(item).toContainText("Interested");
    await expect(item).toContainText("Unassigned");
    await expectNoHorizontalOverflow(page);
    await item.getByRole("button", { name: `Restore ${lead.name}` }).click();
    await expect(toasts(page)).toContainText(`Restored ${lead.name} from Trash.`);
    await expect(item).toHaveCount(0);

    // The other rep's Trash page follows live.
    await expect(watched).toHaveCount(0);

    // Back with its status and its whole timeline.
    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("interested");
    const timeline = page.getByRole("list", { name: "Timeline" });
    await expect(timeline).toContainText("restored it from Trash");
    await expect(timeline).toContainText("moved it to Trash");
    await expect(timeline).toContainText("added it as");
    await expectNoHorizontalOverflow(page);
  } finally {
    await watcher.close();
  }
});

test("an admin moves several organizations to Trash from the table and Undo brings them back; a board card's sheet moves one", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await signInAsAdmin(page);
  const prefix = uniqueName(testInfo, "Bulk");
  const first = await createLead(page, { name: `${prefix} first` });
  const second = await createLead(page, { name: `${prefix} second` });

  await page.goto(`/organizations?q=${encodeURIComponent(prefix)}`);
  await page.getByRole("checkbox", { name: `Select ${first.name}` }).check();
  await page.getByRole("checkbox", { name: `Select ${second.name}` }).check();
  const bulk = page.getByRole("region", { name: "Selected leads" });
  await bulk.getByRole("button", { name: "Move to Trash" }).click();
  const confirm = bulk.getByRole("group", { name: "Confirm Move to Trash" });
  await expect(confirm).toContainText("Move 2 leads to Trash?");
  await expectNoHorizontalOverflow(page);
  await confirm.getByRole("button", { name: "Move 2 leads to Trash" }).click();
  await expect(toasts(page)).toContainText("Moved 2 organizations to Trash.");
  await expect(page.locator(`[data-lead-row="${first.leadId}"]`)).toHaveCount(0);
  await expect(page.locator(`[data-lead-row="${second.leadId}"]`)).toHaveCount(0);

  await toasts(page).getByRole("button", { name: "Undo" }).click();
  await expect(toasts(page)).toContainText("2 organizations back from Trash.");
  await expect(page.locator(`[data-lead-row="${first.leadId}"]`)).toBeVisible();
  await expect(page.locator(`[data-lead-row="${second.leadId}"]`)).toBeVisible();

  // From the board: the card opens the lead sheet, which has Move to Trash too.
  await page.goto(`/organizations?view=board&q=${encodeURIComponent(first.name)}`);
  const card = page.locator(`[data-lead-card="${first.leadId}"]`);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: first.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: first.name });
  await sheet.getByRole("button", { name: "Move to Trash" }).click();
  const sheetConfirm = sheet.getByRole("group", { name: `Move ${first.name} to Trash?` });
  await expectNoHorizontalOverflow(page);
  await sheetConfirm.getByRole("button", { name: "Move to Trash" }).click();
  await expect(sheet).toBeHidden();
  await expect(toasts(page)).toContainText(`Moved ${first.name} to Trash.`);
  await expect(card).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test("Do Not Call lists who marked each lead and why with plain-text contacts; only an admin clears it, with a reason", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const repEmail = await createRep(page, testInfo, "dnc");
  const phone = randomPhone();
  const lead = await createLead(page, { name: uniqueName(testInfo, "Dnc"), status: "do_not_call", repEmail, phone });

  // The rep sees their do-not-call lead and no way to clear it.
  const rep = await signedInContext(browser, repEmail);
  try {
    await rep.page.goto("/do-not-call");
    const repItem = rep.page.locator(`[data-dnc-item="${lead.leadId}"]`);
    await expect(repItem).toContainText(lead.name);
    await expect(repItem).toContainText(formatted(phone));
    await expect(rep.page.getByRole("button", { name: /^Clear do not call/ })).toHaveCount(0);
  } finally {
    await rep.close();
  }

  await signInAsAdmin(page);
  await page.goto("/do-not-call");
  await expect(page.getByRole("heading", { level: 1, name: "Do Not Call" })).toBeVisible();
  const item = page.locator(`[data-dnc-item="${lead.leadId}"]`);
  await expect(item).toContainText(lead.name);
  await expect(item).toContainText(formatted(phone));
  await expect(item).toContainText("contact@example.org");
  await expect(item).toContainText("Asked not to be called again.");
  await expect(item).toContainText(/Marked .+ ET/);
  // Contact details are data here, never actions (done rules 2 and 5).
  await expect(page.locator('a[href^="tel:"], a[href^="mailto:"], a[href^="sms:"], [data-email-compose]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await item.getByRole("button", { name: `Clear do not call: ${lead.name}` }).click();
  const form = item.getByRole("form", { name: `Clear do not call on ${lead.name}?` });
  await expect(form).toContainText("telemarketing law");
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Clear do not call" }).click();
  await expect(form.getByRole("alert")).toContainText("Write why");
  await form.getByLabel("Reason (required)").fill("Marked by mistake; they asked for a call back");
  await form.getByRole("button", { name: "Clear do not call" }).click();
  await expect(toasts(page)).toContainText(`Cleared do not call on ${lead.name}. Its status is New.`);
  await expect(item).toHaveCount(0);

  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Do not call");
  await expect(page.getByRole("note", { name: "Do not call" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("new");
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("cleared do not call and moved it to");
  await expect(timeline).toContainText("Marked by mistake; they asked for a call back");

  // An out-of-date page (its live stream blocked, so it doesn't catch up):
  // someone else clears the lead first. The refusal shows in the still-open
  // form, with the reason that was typed kept.
  const stale = await createLead(page, { name: uniqueName(testInfo, "Stale"), status: "do_not_call", phone: randomPhone() });
  const context = await browser.newContext();
  await context.route("**/api/events", (route) => route.abort());
  const other = await context.newPage();
  try {
    await signInAsAdmin(other);
    await other.goto("/do-not-call");
    const staleItem = other.locator(`[data-dnc-item="${stale.leadId}"]`);
    await staleItem.getByRole("button", { name: `Clear do not call: ${stale.name}` }).click();
    const staleForm = staleItem.getByRole("form", { name: `Clear do not call on ${stale.name}?` });
    await staleForm.getByLabel("Reason (required)").fill("They called back asking to hear from us");

    await page.goto("/do-not-call");
    const fresh = page.locator(`[data-dnc-item="${stale.leadId}"]`);
    await fresh.getByRole("button", { name: `Clear do not call: ${stale.name}` }).click();
    const freshForm = fresh.getByRole("form", { name: `Clear do not call on ${stale.name}?` });
    await freshForm.getByLabel("Reason (required)").fill("Cleared here first");
    await freshForm.getByRole("button", { name: "Clear do not call" }).click();
    await expect(fresh).toHaveCount(0);

    await staleForm.getByRole("button", { name: "Clear do not call" }).click();
    await expect(toasts(other)).toContainText("isn't marked do not call");
    await expect(staleForm.getByRole("alert")).toContainText("This lead isn't marked do not call.");
    await expect(staleForm.getByLabel("Reason (required)")).toHaveValue("They called back asking to hear from us");
    await expectNoHorizontalOverflow(other);
  } finally {
    await context.close();
  }
});

// Unit 2.3c: unassigned by default (1.7 gave it to the rep adding it), and
// "Add anyway" puts the shared phone on Review.
test("a rep adds an organization, unassigned by default, and is warned about a duplicate without being told another rep's organization", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const repEmail = await createRep(page, testInfo, "adder");
  const otherRep = await createRep(page, testInfo, "owner");
  const phone = randomPhone();
  const theirs = await createLead(page, { name: uniqueName(testInfo, "Theirs"), repEmail: otherRep, phone });
  const name = uniqueName(testInfo, "Added");

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/organizations");
  await page.getByRole("link", { name: "Add organization" }).click();
  await expect(page).toHaveURL(/\/organizations\/new$/);
  const form = page.getByRole("form", { name: "Add organization" });
  const repSelect = form.getByLabel("Assigned rep");
  await expect(repSelect).toHaveValue("unassigned");
  // A rep without "Can assign reps" may pick nobody or themselves, no one else.
  await expect(repSelect.locator("option")).toHaveText(["Nobody (unassigned)", /\(you\)$/]);
  await expectNoHorizontalOverflow(page);

  // The name is required.
  await form.getByRole("button", { name: "Add organization" }).click();
  await expect(form.getByRole("alert")).toContainText("Organization name can't be empty.");

  await form.getByLabel("Organization name").fill(name);
  await form.getByLabel("Industry or category").fill("Plumbing");
  await form.getByLabel("Person name").fill("Jo Smith");
  await form.getByLabel("Phone", { exact: true }).fill(formatted(phone));
  await form.getByLabel("Working email").fill("jo@example.org");
  await form.getByRole("button", { name: "Add organization" }).click();

  const warning = form.locator("[data-duplicate-warning]");
  await expect(warning).toContainText("This may already be in the CRM");
  await expect(warning).toContainText("An organization assigned to another rep: same phone number");
  await expect(page.getByText(theirs.name)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await form.getByRole("button", { name: "Add anyway" }).click();
  await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(toasts(page)).toContainText(`Added ${name}. It is on Review: phone shared with another organization.`);
  await expect(page.locator('[data-contact="phone"]')).toHaveText(formatted(phone));
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("new");
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Unassigned");
  await expect(page.getByRole("button", { name: "Assign to me" })).toBeVisible();
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("Added by");
  // The shared phone is on Review, from the record too, without the other rep's name.
  await expect(page.getByRole("heading", { name: "Needs review" })).toBeVisible();
  await expect(page.getByText(`${formatted(phone)} is also the number for another organization.`)).toBeVisible();
  await expect(page.getByText(/^Added by hand by/)).toBeVisible();
  await expect(page.getByText(theirs.name)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // It is on the rep's list (unassigned leads are).
  await page.goto(`/organizations?q=${encodeURIComponent(name)}`);
  await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
});

test("an admin adds an organization for nobody, warned about a same-EIN organization with a link to it", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const ein = String(100_000_000 + Math.floor(Math.random() * 899_999_999));
  const existing = await createLead(page, { name: uniqueName(testInfo, "Existing"), ein });
  const name = uniqueName(testInfo, "Nobody");

  await page.goto("/organizations/new");
  const form = page.getByRole("form", { name: "Add organization" });
  await form.getByLabel("Organization name").fill(name);
  await form.getByLabel("EIN", { exact: true }).fill(`${ein.slice(0, 2)}-${ein.slice(2)}`);
  await form.getByLabel("Assigned rep").selectOption("unassigned");
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Add organization" }).click();
  const warning = form.locator("[data-duplicate-warning]");
  await expect(warning.getByRole("link", { name: existing.name })).toHaveAttribute(
    "href",
    `/organizations/${existing.organizationId}`,
  );
  await expect(warning).toContainText("same EIN");
  await form.getByRole("button", { name: "Add anyway" }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Unassigned");
});

test("Review filters by reason, never shows a rep another rep's organization, and drops items moved to Trash", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const repEmail = await createRep(page, testInfo, "reviewer");
  const otherRep = await createRep(page, testInfo, "other");
  const phone = randomPhone();
  const theirs = await createLead(page, { name: uniqueName(testInfo, "Hidden"), repEmail: otherRep, phone });
  const mine = await createLead(page, {
    name: uniqueName(testInfo, "Shared"),
    repEmail,
    phone,
    review: { reason: "duplicate_phone", details: { phone, organizations: [theirs.name], otherCount: 1 } },
  });
  const open = await createLead(page, {
    name: uniqueName(testInfo, "Nophone"),
    review: { reason: "missing_phone", details: { problem: "blank" } },
  });

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/review");
  await expect(page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
  const filter = page.getByRole("navigation", { name: "Filter by reason" });
  await expect(filter.getByRole("link", { name: /^All/ })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: mine.name, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: open.name, exact: true })).toBeVisible();
  await expect(page.getByText(`${formatted(phone)} is also the number for another organization.`)).toBeVisible();
  await expect(page.getByText(theirs.name)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await filter.getByRole("link", { name: /^Phone shared with another organization/ }).click();
  await expect(page).toHaveURL(/\/review\?reason=duplicate_phone$/);
  await expect(filter.getByRole("link", { name: /^Phone shared/ })).toHaveAttribute("aria-current", "page");
  await expect(page.locator('[data-review-group="duplicate_phone"]')).toBeVisible();
  await expect(page.locator('[data-review-group="missing_phone"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: mine.name, exact: true })).toBeVisible();
  await expect(page.getByText(theirs.name)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // An item on an organization moved to Trash leaves Review.
  await page.goto(`/organizations/${open.organizationId}`);
  await page.getByRole("button", { name: "Move to Trash" }).click();
  await page.getByRole("group", { name: `Move ${open.name} to Trash?` }).getByRole("button", { name: "Move to Trash" }).click();
  await expect(toasts(page)).toContainText(`Moved ${open.name} to Trash.`);
  await page.goto("/review?reason=missing_phone");
  await expect(page.getByRole("button", { name: open.name, exact: true })).toHaveCount(0);
  await page.goto("/review");
  await expect(page.getByRole("button", { name: open.name, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: mine.name, exact: true })).toBeVisible();
});
