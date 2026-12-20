import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.4, Export to JustCall, on a phone and on a desktop (done rule 3:
 * each screen is checked for sideways scrolling on both projects). The e2e
 * server talks to the fake JustCall at /api/test/justcall (playwright.config.ts),
 * never the real API; GET /api/test/justcall/requests shows what it was sent.
 *
 * - A rep selects four leads on Organizations: their own, an unassigned one, a
 *   do-not-call one and one paused by a dnc_phone Review item. The export
 *   sends the first two, lists the other two as skipped with the reason, and
 *   JustCall receives nothing about them (done rules 2 and 5). An admin's open
 *   table shows the "In JustCall" mark without a reload.
 * - The record and the slide-over: Export to JustCall, then "In JustCall
 *   since …" and the timeline row; no Export button on a do-not-call or a
 *   paused lead. The Interested list's bulk bar exports too.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type SentRequest = { method: string; query: Record<string, string>; body: Record<string, unknown> | null };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `848${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

async function createLead(
  page: Page,
  body: { name: string; status?: string; repEmail?: string; phone: string; review?: { reason: string } },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `jcx.${label}.${testInfo.project.name}.${letters(8)}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return email;
}

/** What the fake JustCall received about this number. */
async function sentAbout(page: Page, phone: string): Promise<SentRequest[]> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  const { requests } = (await response.json()) as { requests: SentRequest[] };
  return requests.filter((r) => JSON.stringify(r.body ?? {}).includes(phone) || JSON.stringify(r.query).includes(phone));
}

/** The fake JustCall's contact with this number, and its notes' texts in the order they were added. */
async function contactWith(page: Page, phone: string): Promise<{ id: number; notes: string[] }> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  const { contacts } = (await response.json()) as { contacts: { id: number; contact_number: string; notes: { note: string }[] }[] };
  const matching = contacts.filter((c) => c.contact_number.replace(/\D/g, "").endsWith(phone));
  expect(matching, `one JustCall contact for ${phone}`).toHaveLength(1);
  return { id: matching[0].id, notes: matching[0].notes.map((n) => n.note) };
}

/**
 * Closes the slide-over and waits for its history entry to be gone. Close
 * calls history.back(); a page.goto started before that traversal lands
 * races it and can fail with net::ERR_ABORTED.
 */
async function closeSheet(page: Page, sheet: Locator) {
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]lead=/);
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

test("bulk export sends the rep's leads and refuses do-not-call and paused ones; an open table shows it live", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await createRep(page, testInfo, "rep");
  const tag = `Jcx${letters(8)}`;
  const phones = { own: randomPhone(), unassigned: randomPhone(), dnc: randomPhone(), paused: randomPhone() };
  const own = await createLead(page, { name: `${tag} Own ${testInfo.project.name}`, status: "interested", repEmail, phone: phones.own });
  const unassigned = await createLead(page, { name: `${tag} Open ${testInfo.project.name}`, phone: phones.unassigned });
  const dnc = await createLead(page, { name: `${tag} Dnc ${testInfo.project.name}`, status: "do_not_call", repEmail, phone: phones.dnc });
  const paused = await createLead(page, {
    name: `${tag} Paused ${testInfo.project.name}`,
    repEmail,
    phone: phones.paused,
    review: { reason: "dnc_phone" },
  });

  // An admin keeps the same list open in another browser.
  const admin = await adminContext(browser);
  try {
    await admin.page.goto(`/organizations?q=${tag}`);
    await expect(admin.page.locator("[data-lead-row]")).toHaveCount(4);
    await expect(admin.page.locator('[data-live-state="live"]').first()).toBeAttached();
    await expect(admin.page.locator("[data-justcall-mark]")).toHaveCount(0);

    await signInAs(page, repEmail);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/organizations?q=${tag}`);
    await expect(page.locator("[data-lead-row]")).toHaveCount(4);
    await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
    const bar = page.getByRole("region", { name: "Selected leads" });
    // Rows become selectable once the table is interactive.
    await expect(async () => {
      await page.getByRole("checkbox", { name: `Select ${own.name}` }).check();
      await expect(bar).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    for (const lead of [unassigned, dnc, paused]) await page.getByRole("checkbox", { name: `Select ${lead.name}` }).check();
    await expect(bar).toContainText("4 leads selected");
    await expectNoHorizontalOverflow(page);

    await bar.getByRole("button", { name: "Export to JustCall" }).click();
    const panel = page.getByRole("region", { name: "Export to JustCall result" });
    await expect(panel).toContainText("Exported 2 to JustCall, skipped 2.");
    await expect(panel.locator('[data-justcall-skipped="do_not_call"]')).toContainText(dnc.name);
    await expect(panel.locator('[data-justcall-skipped="do_not_call"]')).toContainText("Do not call: never sent to JustCall");
    await expect(panel.locator('[data-justcall-skipped="paused"]')).toContainText(paused.name);
    await expect(panel.locator('[data-justcall-skipped="paused"]')).toContainText("Outreach paused");
    await expect(toasts(page)).toContainText("Exported 2 to JustCall, skipped 2.");
    await expectNoHorizontalOverflow(page);

    // The exported rows carry the mark here and, without a reload, on the admin's table.
    for (const lead of [own, unassigned]) {
      await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-justcall-mark]`)).toBeVisible();
      await expect(admin.page.locator(`[data-lead-row="${lead.leadId}"] [data-justcall-mark]`)).toBeVisible();
    }
    for (const lead of [dnc, paused]) {
      await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-justcall-mark]`)).toHaveCount(0);
    }
  } finally {
    await admin.close();
  }

  // What JustCall received: the two contacts, nothing about the refused leads.
  expect(await sentAbout(page, phones.dnc)).toEqual([]);
  expect(await sentAbout(page, phones.paused)).toEqual([]);
  const created = (await sentAbout(page, phones.own)).filter((r) => r.method === "POST");
  expect(created).toHaveLength(1);
  expect(created[0].body).toMatchObject({
    first_name: "Test",
    last_name: "Contact",
    contact_number: `+1${phones.own}`,
    company: own.name,
    across_team: true,
  });
  expect(String(created[0].body?.notes)).toMatch(new RegExp(`^ProperlyPR CRM · Interested · jcx\\.rep\\..+/organizations/${own.organizationId}$`));
  expect((await sentAbout(page, phones.unassigned)).filter((r) => r.method === "POST")).toHaveLength(1);
});

test("the record and the slide-over export one lead and show 'In JustCall since'; no button for do-not-call or paused leads", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await createRep(page, testInfo, "one");
  const tag = `Jcy${letters(8)}`;
  const phone = randomPhone();
  const lead = await createLead(page, { name: `${tag} Record ${testInfo.project.name}`, status: "interested", repEmail, phone });
  const slide = await createLead(page, { name: `${tag} Sheet ${testInfo.project.name}`, status: "interested", repEmail, phone: randomPhone() });
  const dnc = await createLead(page, { name: `${tag} Dnc ${testInfo.project.name}`, status: "do_not_call", repEmail, phone: randomPhone() });
  const paused = await createLead(page, {
    name: `${tag} Paused ${testInfo.project.name}`,
    status: "interested",
    repEmail,
    phone: randomPhone(),
    review: { reason: "dnc_phone" },
  });

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);

  // The record.
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const row = page.locator("[data-justcall-row]");
  await expect(row).toContainText("Not in JustCall yet");
  await expectNoHorizontalOverflow(page);
  await expect(async () => {
    await row.getByRole("button", { name: "Export to JustCall" }).click({ timeout: 2_000 });
    await expect(row).toContainText("In JustCall since", { timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await expect(row).toContainText(/In JustCall since [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M ET/);
  await expect(row.getByRole("button", { name: "Update in JustCall" })).toBeVisible();
  await expect(toasts(page)).toContainText(`Exported ${lead.name} to JustCall.`);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(/Exported to JustCall by jcx\.one\./);
  await expectNoHorizontalOverflow(page);
  expect((await sentAbout(page, phone)).filter((r) => r.method === "POST")).toHaveLength(1);
  const contact = await contactWith(page, phone);
  expect(contact.notes).toHaveLength(1);

  // Unit 2.4c: pressing Update with nothing changed updates the contact but adds no second note
  // (JustCall appends every note it is sent).
  const timeline = page.getByRole("list", { name: "Timeline" });
  const exportRows = timeline.getByText(/Exported to JustCall by/);
  await expect(exportRows).toHaveCount(1);
  await row.getByRole("button", { name: "Update in JustCall" }).click();
  await expect(toasts(page)).toContainText(`Updated ${lead.name} in JustCall.`);
  await expect(exportRows).toHaveCount(2);
  const puts = (await sentAbout(page, phone)).filter((r) => r.method === "PUT");
  expect(puts).toHaveLength(1);
  expect(puts[0].body).not.toHaveProperty("notes");
  expect((await contactWith(page, phone)).notes).toEqual(contact.notes);
  await expectNoHorizontalOverflow(page);

  // A do-not-call record: the row says why, and there is no button.
  await page.goto(`/organizations/${dnc.organizationId}`);
  await expect(page.locator("[data-justcall-row]")).toContainText("Do not call: the CRM won't send it to JustCall.");
  await expect(page.locator("[data-justcall-row]").getByRole("button")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // The slide-over, from the list: a paused lead has no button; another exports.
  await page.goto(`/organizations?q=${tag}`);
  await expect(page.locator("[data-lead-row]")).toHaveCount(4);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const openSheet = async (name: string) => {
    const sheet = page.getByRole("dialog", { name });
    await expect(async () => {
      await page.getByRole("button", { name, exact: true }).click({ timeout: 2_000 });
      await expect(sheet).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    return sheet;
  };
  let sheet = await openSheet(paused.name);
  await expect(sheet.locator("[data-justcall-row]")).toContainText("Outreach paused: it can't be sent to JustCall");
  await expect(sheet.locator("[data-justcall-row]").getByRole("button")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await closeSheet(page, sheet);

  sheet = await openSheet(slide.name);
  const sheetRow = sheet.locator("[data-justcall-row]");
  await expect(sheetRow).toContainText("Not in JustCall yet");
  await sheetRow.getByRole("button", { name: "Export to JustCall" }).click();
  await expect(sheetRow).toContainText("In JustCall since");
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText("Exported to JustCall by");
  await expectNoHorizontalOverflow(page);
  await closeSheet(page, sheet);
  await expect(page.locator(`[data-lead-row="${slide.leadId}"] [data-justcall-mark]`)).toBeVisible();

  // The Interested list's bulk bar exports too (an update this time: the lead is in JustCall).
  await page.goto(`/interested?q=${tag}`);
  await expect(page.locator(`[data-lead-row="${lead.leadId}"]`)).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const bar = page.getByRole("region", { name: "Selected leads" });
  await expect(async () => {
    await page.getByRole("checkbox", { name: `Select ${lead.name}` }).check();
    await expect(bar).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await bar.getByRole("button", { name: "Export to JustCall" }).click();
  await expect(page.getByRole("region", { name: "Export to JustCall result" })).toContainText(
    "Updated 1 already in JustCall.",
  );
  await expectNoHorizontalOverflow(page);
  // (The notes reads by contact id don't mention the number, so they aren't listed here.)
  expect((await sentAbout(page, phone)).map((r) => r.method)).toEqual(["GET", "POST", "PUT", "PUT"]);
  // Two presses after the export, nothing changed in between: still one note.
  expect(await contactWith(page, phone)).toEqual(contact);
  const all = (await (await page.request.get("/api/test/justcall/requests")).json()) as { requests: { method: string; path: string }[] };
  expect(all.requests.filter((r) => r.method === "GET" && r.path === `v2.1/contacts/${contact.id}`)).toHaveLength(2);
});
