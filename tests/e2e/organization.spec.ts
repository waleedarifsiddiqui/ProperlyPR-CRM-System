import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { toCsv } from "../../src/lib/csv";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";
import { chooseStatus } from "./helpers/status";

/**
 * The organization record (unit 1.5), on a phone and on a desktop (done rule
 * 3: every check of a screen ends with "no sideways scrolling"), plus the
 * list fixes of the same unit: approved-only rep filter, the Download CSV
 * count headers, and rows that leave a rep's screens when the lead is given
 * to someone else (bulk assign and CSV import).
 *
 * Each test makes its own organizations (test-only fixtures route or the
 * import endpoint). Names end in letters only (until unit 1.8 the list
 * search treated any three digits as a phone number).
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Orgrec ${label} ${testInfo.project.name} ${letters()}`;
}

async function createLead(
  page: Page,
  body: { name: string; status?: string; repEmail?: string; ein?: string; deleted?: boolean; dueToday?: boolean },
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

test("the record opens from the table, the board and the slide-over, shows the CSV fields and fits the screen", async ({
  page,
}, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Open"), ein: "237057664" });
  const recordUrl = new RegExp(`/organizations/${lead.organizationId}$`);

  // From the table row.
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await expect(page.locator("[data-download-csv]")).toHaveText("Download CSV");
  await page.getByRole("link", { name: `Full record of ${lead.name}` }).click();
  await expect(page).toHaveURL(recordUrl);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("new");
  const contact = page.getByRole("region", { name: "Contact", exact: true });
  await expect(contact).toContainText("(609) 555-0100");
  await expect(contact).toContainText("contact@example.org");
  // Unit 2.6: Call through JustCall replaced the tel: link; the number stays as text.
  await expect(contact.getByRole("button", { name: "Call", exact: true })).toHaveCount(1);
  await expect(contact.locator('a[href^="tel:"]')).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Organization", exact: true })).toContainText("1 TEST ST, TRENTON, NJ 08608");
  await expect(page.getByRole("region", { name: "Nonprofit details (optional)" })).toContainText("23-7057664");
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Cold Call Sequence");
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("First call");
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("added it as");
  await expectNoHorizontalOverflow(page);

  // From a board card.
  await page.goto(`/organizations?view=board&q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("link", { name: `Full record of ${lead.name}` }).click();
  await expect(page).toHaveURL(recordUrl);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();

  // From the slide-over.
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });
  await sheet.getByRole("link", { name: "Open full record" }).click();
  await expect(page).toHaveURL(recordUrl);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Download CSV says how many rows matched and the cap.
  const download = await page.request.get(`/api/leads/export?q=${encodeURIComponent(lead.name)}`);
  expect(download.headers()).toMatchObject({ "x-total-rows": "1", "x-row-count": "1", "x-row-limit": "10000", "x-truncated": "0" });
});

test("a status change on the record saves with its history, and a change made elsewhere shows without reloading", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Live") });
  await page.goto(`/organizations/${lead.organizationId}`);
  const status = page.getByRole("combobox", { name: "Status" });
  await expect(status).toHaveValue("new");
  await waitForLive(page);
  // Unit 3.7e: the select opens the note box with Voicemail chosen; Save (no note) changes it.
  await chooseStatus(page, "voicemail");
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Voicemail.`);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(/moved it from New to\s*Voicemail/);
  await markDocument(page);

  const other = await browser.newContext();
  try {
    const otherPage = await other.newPage();
    await signInAsAdmin(otherPage);
    await otherPage.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await otherPage.getByRole("button", { name: lead.name, exact: true }).click();
    await chooseStatus(otherPage.getByRole("dialog", { name: lead.name }), "interested");
    await expect(toasts(otherPage)).toContainText(`Moved ${lead.name} to Interested.`);
  } finally {
    await other.close();
  }

  await expect(status).toHaveValue("interested");
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(/moved it from Voicemail to\s*Interested/);
  await expectNotReloaded(page);
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("interested");
});

test("an admin edits the details; bad values are refused with a message; the edit is on the timeline", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Edit") });
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await waitForLive(page);
  await expect(page.getByRole("region", { name: "Nonprofit details (optional)" })).toContainText("None recorded");

  await page.getByRole("button", { name: "Edit details" }).click();
  const form = page.getByRole("form", { name: "Edit details" });
  await expect(form.getByRole("group", { name: "Nonprofit details (optional)" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await form.getByLabel("Person name", { exact: true }).fill("Jordan Rivera");
  await form.getByLabel("Phone", { exact: true }).fill("609 555 0177");
  await form.getByLabel("EIN", { exact: true }).fill("123");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "EIN must have 9 digits" })).toBeVisible();

  await form.getByLabel("EIN", { exact: true }).fill("12-3456789");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(toasts(page)).toContainText(`Saved changes to ${lead.name}.`);
  await expect(page.getByRole("form", { name: "Edit details" })).toHaveCount(0);
  await expect(page.locator("[data-organization-record] header")).toContainText("Jordan Rivera");
  await expect(page.getByRole("region", { name: "Contact", exact: true })).toContainText("(609) 555-0177");
  await expect(page.getByRole("region", { name: "Nonprofit details (optional)" })).toContainText("12-3456789");
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("Edited EIN, person name and phone.");
  await expectNoHorizontalOverflow(page);

  await page.reload();
  await expect(page.getByRole("region", { name: "Contact", exact: true })).toContainText("(609) 555-0177");
});

test("reps: their own and unassigned organizations are editable (unit 1.6), another rep's is not found", async ({
  browser,
}, testInfo) => {
  const rep = await browser.newContext();
  try {
    const page = await rep.newPage();
    await signInAs(page, "sehar@properlypr.com");
    await expect(page).toHaveURL(/\/today$/);
    const mine = await createLead(page, { name: uniqueName(testInfo, "Mine"), repEmail: "sehar@properlypr.com" });
    const open = await createLead(page, { name: uniqueName(testInfo, "Shared") });
    const theirs = await createLead(page, { name: uniqueName(testInfo, "Theirs"), repEmail: "eman@properlypr.com" });

    await page.goto(`/organizations/${mine.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: mine.name })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit details" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.goto(`/organizations/${open.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: open.name })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Status" })).toBeEnabled();
    await waitForLive(page);
    await page.getByRole("button", { name: "Edit details" }).click();
    const form = page.getByRole("form", { name: "Edit details" });
    await form.getByLabel("Person name", { exact: true }).fill("Robin Shared");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(toasts(page)).toContainText(`Saved changes to ${open.name}.`);
    await expect(page.locator("[data-organization-record] header")).toContainText("Robin Shared");
    // Editing doesn't take the lead: it stays unassigned.
    await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Unassigned");
    await expectNoHorizontalOverflow(page);

    await page.goto(`/organizations/${theirs.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: "Organization not found" })).toBeVisible();
    await expect(page.getByText("no longer exists or isn't yours to see")).toBeVisible();
    await expect(page.getByText(theirs.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  } finally {
    await rep.close();
  }
});

test("a do-not-call record has no call or email links; a deleted one shows it is in Trash", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const blocked = await createLead(page, { name: uniqueName(testInfo, "Blocked"), status: "do_not_call" });
  await page.goto(`/organizations/${blocked.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: blocked.name })).toBeVisible();
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Yes, never contact them");
  const contact = page.getByRole("region", { name: "Contact", exact: true });
  await expect(contact).toContainText("(609) 555-0100");
  await expect(contact).toContainText("contact@example.org");
  await expect(page.locator('a[href^="tel:"], a[href^="mailto:"], a[href^="sms:"], [data-click-to-call], [data-email-compose]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  const trashed = await createLead(page, { name: uniqueName(testInfo, "Trashed"), deleted: true });
  await page.goto(`/organizations/${trashed.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: trashed.name })).toBeVisible();
  await expect(page.getByText("This organization is in Trash")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit details" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test("the rep filter lists approved people only", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const pendingName = `Waitingperson ${letters(8)}`;
  const approvedName = `Approvedperson ${letters(8)}`;
  for (const [name, status] of [
    [pendingName, "pending"],
    [approvedName, "approved"],
  ]) {
    const response = await page.request.post("/api/test/users", {
      data: { email: `e2e.${status}.${testInfo.project.name}.${letters(8)}@properlypr.com`, name, status },
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto("/organizations");
  await waitForLive(page);
  await page.getByRole("button", { name: "Rep", expanded: false }).first().click();
  const menu = page.getByRole("group", { name: "Rep" });
  await expect(menu.getByText(approvedName, { exact: true })).toBeVisible();
  await expect(menu.getByText(pendingName)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test("a bulk assign removes the lead from the old viewer's table and record without reloading", async ({ page, browser }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Bulk") });

  const rep = await browser.newContext();
  try {
    const table = await rep.newPage();
    await signInAs(table, "sehar@properlypr.com");
    await expect(table).toHaveURL(/\/today$/);
    await table.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await expect(table.locator(`[data-lead-row="${lead.leadId}"]`)).toBeVisible();
    await waitForLive(table);
    await markDocument(table);
    const record = await rep.newPage();
    await record.goto(`/organizations/${lead.organizationId}`);
    await expect(record.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await waitForLive(record);
    await markDocument(record);

    // The record page refreshes its server data shortly after the change
    // (LiveProvider); the server then can't load it for Sehar.
    const recordRefreshed = record.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/organizations/${lead.organizationId}` &&
        response.request().headers()["rsc"] === "1",
    );

    // The admin gives it to Eman from the table's bulk bar.
    await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await page.getByRole("checkbox", { name: `Select ${lead.name}` }).check();
    await page.locator("#bulk-rep").selectOption({ label: "Eman" });
    await page.getByRole("button", { name: "Assign rep" }).click();
    await expect(toasts(page)).toContainText("Assigned 1 lead to Eman.");

    await expect(table.locator(`[data-lead-row="${lead.leadId}"]`)).toHaveCount(0);
    await expect(record.getByRole("heading", { level: 1, name: "No longer yours to see" })).toBeVisible();
    await expect(record.getByRole("combobox", { name: "Status" })).toHaveCount(0);

    // After that refresh it still says why, rather than "not found".
    await recordRefreshed;
    await record.waitForTimeout(500);
    await expect(record.getByRole("heading", { level: 1, name: "No longer yours to see" })).toBeVisible();
    await expect(record.getByRole("heading", { name: "Organization not found" })).toHaveCount(0);
    await expect(record.getByRole("combobox", { name: "Status" })).toHaveCount(0);
    await expectNotReloaded(table);
    await expectNotReloaded(record);
    await expectNoHorizontalOverflow(record);
  } finally {
    await rep.close();
  }
});

test("a CSV import that assigns an existing lead removes it from another rep's open board without reloading", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsAdmin(page);
  const name = uniqueName(testInfo, "Imported");
  const ein = String(700000000 + Math.floor(Math.random() * 99_999_999));
  const header = ["Organization", "EIN", "Phone", "Assigned rep"];
  const importFile = async (rep: string) => {
    const response = await page.request.post(`/api/imports?step=import&name=${encodeURIComponent(`${letters(6)}.csv`)}`, {
      headers: { "Content-Type": "text/csv" },
      data: toCsv(header, [[name, ein, "8625550142", rep]]),
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await importFile("");

  const rep = await browser.newContext();
  try {
    const board = await rep.newPage();
    await signInAs(board, "sehar@properlypr.com");
    await expect(board).toHaveURL(/\/today$/);
    await board.goto(`/organizations?view=board&q=${encodeURIComponent(name)}`);
    const card = board.locator("[data-lead-card]").filter({ hasText: name });
    await expect(card).toHaveCount(1);
    const leadId = await card.getAttribute("data-lead-card");
    await waitForLive(board);
    await markDocument(board);

    // A live change first, so the rep's screen holds its own copy of the lead.
    await page.goto(`/organizations?q=${encodeURIComponent(name)}`);
    await page.getByRole("button", { name, exact: true }).click();
    await chooseStatus(page.getByRole("dialog", { name }), "voicemail");
    await expect(toasts(page)).toContainText(`Moved ${name} to Voicemail.`);
    await expect(board.locator(`section[data-column="voicemail"] [data-lead-card="${leadId}"]`)).toBeAttached();

    // The same organization again (same EIN), now naming Eman as the rep.
    await importFile("Eman");
    await expect(board.locator(`[data-lead-card="${leadId}"]`)).toHaveCount(0);
    await expectNotReloaded(board);
    await expectNoHorizontalOverflow(board);
  } finally {
    await rep.close();
  }
});
