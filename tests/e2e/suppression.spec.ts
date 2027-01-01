import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 8.6, check 6A of docs/done/rep-workflow-fixes.md (section 6,
 * "Verify suppression beyond the visible stopped state"), on a phone and on a
 * desktop, against the test server's fakes (never a real provider).
 *
 * The record (POST /api/test/fixtures/suppression) is a stopped lead with an
 * old 90-day nurture instruction and a later Not interested status, as the
 * follow-up engine leaves it. An ordinary rep searches for it and opens it;
 * an admin reassigns it to a second rep; both reload. Everywhere: Contact
 * stopped, the nurture instruction only as history, no Call or Email, no
 * active nurture step. Today, first calls, Emails due and Nurture never list
 * it, for either rep; a control lead of the first rep (a nurture check-in due
 * now, no stop) is listed, so the checks aren't vacuous.
 *
 * Check 6B's visible part: a lead in JustCall is marked do not call from its
 * record while the fake JustCall refuses every delete. The record (after a
 * reload) and an admin's Review show the failed suppression sync; the fake's
 * request log has only the deletes for that number, never a create, an
 * update, a campaign add or a dial; bulk export and enrolment through the
 * same route the bulk bar uses skip it.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type JustCallRequest = { method: string; path: string; query: Record<string, string>; rawQuery?: string; body: unknown };
type InstantlyState = { requests: { method: string; path: string; body?: unknown }[] };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A 10-digit number nobody else's fixture uses. */
function randomPhone(): string {
  return `862${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

/** The first-run tour (unit 3.35) opens on every screen for a new user: turn tours off once. */
async function turnOffTours(page: Page) {
  const off = page.locator("[data-tour-off]");
  try {
    await off.first().waitFor({ state: "visible", timeout: 5_000 });
    await off.first().click();
    await expect(off).toHaveCount(0);
  } catch {
    // No tour on this screen.
  }
}

async function signedIn(browser: Browser, testInfo: TestInfo, email: string | null) {
  const context = await browser.newContext({ ...testInfo.project.use, baseURL: testInfo.project.use.baseURL });
  // Actions in a context made here have no timeout of their own: fail fast instead of at the test's timeout.
  context.setDefaultTimeout(20_000);
  const page = await context.newPage();
  if (email) {
    await signInAs(page, email);
    await expect(page).toHaveURL(/\/today$/);
  } else {
    await signInAsAdmin(page);
  }
  await turnOffTours(page);
  return { context, page };
}

/** What every screen must show for the stopped lead: the stop, history only, nothing to call or email. */
async function expectStoppedRecord(page: Page, lead: Fixture) {
  const stop = page.getByRole("note", { name: "Contact stopped: Do not call" }).first();
  await expect(stop).toBeVisible();
  await expect(stop).toContainText("Asked us to stop contacting them.");
  await expect(page.locator("[data-work-history]").first()).toBeVisible();
  await expect(page.locator('[data-follow-up-stopped="do_not_call"]').first()).toBeVisible();
  await expect(page.locator('[data-lead-follow-up="active"]')).toHaveCount(0);
  await expect(page.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call]')).toHaveCount(0);
  // The lead's own Call and Email (compose) buttons; the outcome buttons stay (an outcome is history only
  // on a stopped lead), and the dock's own buttons aren't this lead's.
  await expect(page.getByRole("button", { name: /^(Call|Email|Write email)$/ })).toHaveCount(0);
  const timeline = page.getByRole("list", { name: "Timeline" }).first();
  await expect(timeline).toContainText("Nurture follow-up stopped");
  await expect(timeline).toContainText("Still not interested.");
  void lead;
}

/** The lead's row appears on none of the work screens; `control` (when given) does where it has work. */
async function expectOnNoWorkScreen(page: Page, lead: Fixture, control: Fixture | null) {
  const row = (id: string) => page.locator(`[data-lead-row="${id}"]`);
  await page.goto("/today");
  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  if (control) await expect(row(control.leadId).first()).toBeVisible();
  await expect(row(lead.leadId)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(lead.name);
  await expectNoHorizontalOverflow(page);

  // First calls in the leads list (Never called), the same rule as Today's First calls section.
  await page.goto("/organizations?state=never_called");
  await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();
  await expect(row(lead.leadId)).toHaveCount(0);

  await page.goto("/emails-due");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(row(lead.leadId)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(lead.name);

  await page.goto("/nurture");
  await expect(page.getByRole("heading", { level: 1, name: "Nurture" })).toBeVisible();
  if (control) await expect(row(control.leadId).first()).toBeVisible();
  await expect(row(lead.leadId)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
}

test("6A: a stopped lead with an old nurture instruction and a later Not interested status stays history only through search, reassignment and reload", async ({ page, browser }, testInfo) => {
  test.setTimeout(300_000);
  const project = testInfo.project.name;
  const t = letters();
  const repA = `sup.a.${project}.${t}@properlypr.com`;
  const repB = `sup.b.${project}.${t}@properlypr.com`;
  const repBName = `Supb ${t} ${project}`;
  for (const [email, name] of [
    [repA, `Supa ${t} ${project}`],
    [repB, repBName],
  ]) {
    expect((await page.request.post("/api/test/users", { data: { email, name, role: "rep", status: "approved" } })).ok()).toBe(true);
  }
  const made = await page.request.post("/api/test/fixtures/suppression", {
    data: { name: `Supstop ${t} ${project}`, repEmail: repA, phone: randomPhone(), email: `sup.${t}.${project}@example.org` },
  });
  expect(made.ok()).toBe(true);
  const lead = (await made.json()) as Fixture;
  const controlMade = await page.request.post("/api/test/fixtures", {
    data: {
      name: `Supctrl ${t} ${project}`,
      status: "nurture",
      repEmail: repA,
      phone: randomPhone(),
      email: `supctrl.${t}.${project}@example.org`,
      followUp: { kind: "nurture", step: 0, dueAt: new Date(Date.now() - 3_600_000).toISOString() },
    },
  });
  expect(controlMade.ok()).toBe(true);
  const control = (await controlMade.json()) as Fixture;

  // The ordinary rep: search, open, the record.
  const a = await signedIn(browser, testInfo, repA);
  try {
    const phone = testInfo.project.name === "phone";
    await a.page.getByRole("button", { name: phone ? "Search" : "Search or jump to", exact: phone }).click();
    const palette = a.page.getByRole("dialog", { name: "Search" });
    await palette.getByRole("combobox", { name: "Search organizations, people and sections" }).fill(lead.name);
    const option = palette.getByRole("option", { name: new RegExp(lead.name) });
    await expect(option).toContainText("Do not call");
    await option.click();
    const sheet = a.page.getByRole("dialog", { name: lead.name });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("note", { name: "Contact stopped: Do not call" })).toBeVisible();
    await expect(sheet.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call]')).toHaveCount(0);
    await expectNoHorizontalOverflow(a.page);

    await a.page.goto(`/organizations/${lead.organizationId}`);
    await expect(a.page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await expectStoppedRecord(a.page, lead);
    await expectNoHorizontalOverflow(a.page);
    await expectOnNoWorkScreen(a.page, lead, control);

    // An admin reassigns it to the second rep from the table's bulk bar, then reloads the record.
    const admin = await signedIn(browser, testInfo, null);
    try {
      await admin.page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
      await admin.page.getByRole("checkbox", { name: `Select ${lead.name}` }).check();
      await admin.page.locator("#bulk-rep").selectOption({ label: repBName });
      await admin.page.getByRole("button", { name: "Assign rep" }).click();
      await expect(admin.page.getByRole("region", { name: "Notifications" })).toContainText(`Assigned 1 lead to ${repBName}.`);
      await admin.page.goto(`/organizations/${lead.organizationId}`);
      await admin.page.reload();
      await expect(admin.page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
      await expectStoppedRecord(admin.page, lead);
      await expect(admin.page.getByRole("list", { name: "Timeline" }).first()).toContainText(`Assigned to ${repBName}`);
    } finally {
      await admin.context.close();
    }

    // The second rep: the record after a reload, and none of the work screens.
    const b = await signedIn(browser, testInfo, repB);
    try {
      await b.page.goto(`/organizations/${lead.organizationId}`);
      await b.page.reload();
      await expect(b.page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
      await expectStoppedRecord(b.page, lead);
      await expectNoHorizontalOverflow(b.page);
      await expectOnNoWorkScreen(b.page, lead, null);
    } finally {
      await b.context.close();
    }

    // The first rep no longer has it anywhere; the control is still their work.
    await expectOnNoWorkScreen(a.page, lead, control);
    await a.page.goto(`/organizations/${lead.organizationId}`);
    await expect(a.page.getByRole("heading", { level: 1, name: lead.name })).toHaveCount(0);
  } finally {
    await a.context.close();
  }
});

async function justCallRequests(page: Page): Promise<JustCallRequest[]> {
  const response = await page.request.get("/api/test/justcall/requests");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { requests: JustCallRequest[] }).requests;
}

/** The fake JustCall's requests that name this number (in the query or the body). */
function about(requests: JustCallRequest[], phone: string): JustCallRequest[] {
  return requests.filter((r) => JSON.stringify(r.query ?? {}).includes(phone) || (r.rawQuery ?? "").includes(phone) || JSON.stringify(r.body ?? {}).includes(phone));
}

test("6B: a failed JustCall suppression sync after an all-channel stop shows as an issue, reaches JustCall only as deletes, and blocking holds", async ({ page, browser }, testInfo) => {
  test.setTimeout(300_000);
  const project = testInfo.project.name;
  const t = letters();
  const repA = `sup.c.${project}.${t}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: repA, name: `Supc ${t} ${project}`, role: "rep", status: "approved" } })).ok()).toBe(true);
  const phone = randomPhone();
  const email = `supsync.${t}.${project}@example.org`;
  const contactResponse = await page.request.post("/api/test/justcall/test/contacts", {
    data: { first_name: "Test", last_name: "Contact", contact_number: `+1${phone}` },
  });
  expect(contactResponse.ok()).toBe(true);
  const { contact } = (await contactResponse.json()) as { contact: { id: number } };
  const made = await page.request.post("/api/test/fixtures", {
    data: { name: `Supsync ${t} ${project}`, status: "interested", phone, email, repEmail: repA, justcallContactId: String(contact.id) },
  });
  expect(made.ok()).toBe(true);
  const lead = (await made.json()) as Fixture;
  // JustCall refuses every attempt of the removal (3).
  expect((await page.request.post("/api/test/justcall/test/fail-delete", { data: { id: contact.id, times: 3 } })).ok()).toBe(true);
  const before = (await justCallRequests(page)).length;

  const a = await signedIn(browser, testInfo, repA);
  try {
    await a.page.goto(`/organizations/${lead.organizationId}`);
    await expect(a.page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await expect(a.page.locator('[data-live-state="live"]').first()).toBeAttached();
    const justcallRow = a.page.locator("[data-justcall-row]");
    await expect(justcallRow).toContainText("In JustCall since");
    // The all-channel stop, from the record's outcome buttons.
    await a.page.locator(`[data-outcome-buttons="${lead.leadId}"]`).first().getByRole("button", { name: "Do not call", exact: true }).click();
    const confirm = a.page.getByRole("group", { name: "Mark do not call" });
    await confirm.getByRole("button", { name: "Mark do not call" }).click();
    await expect(a.page.getByRole("note", { name: "Contact stopped: Do not call" }).first()).toBeVisible();

    // The attempts are 2 and 5 seconds apart; then the record says the sync failed.
    await expect(justcallRow.locator('[data-removal-state="failed"]')).toContainText(/Removal from JustCall failed/, { timeout: 30_000 });
    await a.page.reload();
    await expect(a.page.getByRole("note", { name: "Contact stopped: Do not call" }).first()).toBeVisible();
    await expect(a.page.locator('[data-justcall-row] [data-removal-state="failed"]')).toContainText(/Removal from JustCall failed/);
    await expect(a.page.getByRole("list", { name: "Timeline" }).first()).toContainText("Removal from JustCall failed");
    await expect(a.page.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call]')).toHaveCount(0);
    await expectNoHorizontalOverflow(a.page);
  } finally {
    await a.context.close();
  }

  const admin = await signedIn(browser, testInfo, null);
  try {
    // The admin's Review lists the failed sync.
    await admin.page.goto("/review?reason=removal_failed");
    const item = admin.page.locator("li", { has: admin.page.getByText(lead.name, { exact: true }) }).filter({ has: admin.page.locator("[data-removal-failed]") });
    await expect(item.first()).toBeVisible();
    await expect(item.first().locator('[data-removal-failed="justcall"]')).toBeVisible();
    await expectNoHorizontalOverflow(admin.page);

    // Bulk export and enrolment through the bulk bar's route: skipped as do not call.
    const created = await admin.page.request.post("/api/test/instantly/test/campaigns", { data: { campaigns: [{ name: `Supsync ${t} ${project}` }] } });
    expect(created.ok()).toBe(true);
    const [campaign] = ((await created.json()) as { campaigns: { id: string }[] }).campaigns;
    const exported = await admin.page.request.post("/api/leads/bulk", { data: { action: "justcall", leadIds: [lead.leadId] } });
    expect(exported.ok()).toBe(true);
    const exportBody = (await exported.json()) as { ok: boolean; data: { items: { leadId: string; outcome: string; reason: string | null }[] } };
    expect(exportBody.data.items).toEqual([expect.objectContaining({ leadId: lead.leadId, outcome: "skipped", reason: "do_not_call" })]);
    const enrolled = await admin.page.request.post("/api/leads/bulk", { data: { action: "instantly", leadIds: [lead.leadId], campaignId: campaign.id } });
    expect(enrolled.ok()).toBe(true);
    const enrolBody = (await enrolled.json()) as { ok: boolean; data: { items: { leadId: string; outcome: string; reason: string | null }[] } };
    expect(enrolBody.data.items).toEqual([expect.objectContaining({ leadId: lead.leadId, outcome: "skipped", reason: "do_not_call" })]);
    const instantly = (await (await admin.page.request.get("/api/test/instantly/test/state")).json()) as InstantlyState;
    expect(instantly.requests.filter((r) => r.path === "leads/add" && JSON.stringify(r.body ?? {}).includes(email))).toEqual([]);
  } finally {
    await admin.context.close();
  }

  // The fake's log: the suppression deletes for this contact, and no outreach to the number.
  const requests = (await justCallRequests(page)).slice(before);
  const deletes = requests.filter((r) => r.method === "DELETE" && r.query.id === String(contact.id));
  expect(deletes).toHaveLength(3);
  const outreach = about(requests, phone).filter((r) => r.method === "POST" || r.method === "PUT" || /^(dialer|app\/call|sdk\/dial)$/.test(r.path));
  expect(outreach).toEqual([]);
  expect(requests.filter((r) => r.method === "PUT" && JSON.stringify(r.body ?? {}).includes(String(contact.id)))).toEqual([]);
});
