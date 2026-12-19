import { expect, test, type APIRequestContext, type Browser, type Page, type TestInfo } from "@playwright/test";
import { callAiReportBody, callCompletedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.3: the Calls section and a lead's Calls panel, on a phone and on a
 * desktop (the main `page` of each test uses the project's device; done rule 3).
 *
 * Calls and AI reports arrive as JustCall sends them: signed deliveries to the
 * webhook from a client with no session (tests/helpers/justcall.ts). The call
 * and its AI notes show on /calls and on the organization record for an admin
 * and the lead's rep, not for another rep; the record and the slide-over show
 * a new AI report without a reload; nothing in this unit is a phone link.
 */

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Calls ${label} ${testInfo.project.name} ${letters()}`;
}

/** A ten-digit number no seeded or other test's lead has. */
function uniquePhone(): string {
  return `41288${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

async function createLead(page: Page, body: { name: string; repEmail?: string; phone: string; doNotCall?: boolean }): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { ...body, status: "new" } });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A new approved rep of this test's own; the stub sign-in names them after the part before the @. */
async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<{ email: string; name: string }> {
  const name = `calls.${label}.${testInfo.project.name}.${letters(8)}`;
  const email = `${name}@properlypr.com`;
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok(), `user ${email}`).toBe(true);
  return { email, name };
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

async function post(justcall: APIRequestContext, body: { type: string }) {
  const response = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
  expect(response.status()).toBe(200);
}

/** JustCall reports a finished call; returns its JustCall id. */
async function postCompleted(justcall: APIRequestContext, call: { phone: string; agentEmail: string }): Promise<number> {
  const id = Math.floor(Math.random() * 1e9);
  await post(
    justcall,
    callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, contactNumber: `1${call.phone}`, agentEmail: call.agentEmail, direction: "Outgoing" }),
  );
  return id;
}

async function postAiReport(justcall: APIRequestContext, id: number, summary: string) {
  await post(
    justcall,
    callAiReportBody(E2E_JUSTCALL_WEBHOOK_URL, {
      id,
      summary,
      sentiment: "Positive",
      transcript: [
        [0, "Hello, this is ProperlyPR calling."],
        [1, "Hi, thanks for calling back."],
      ],
    }),
  );
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

async function markNoReload(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
}

async function wasNotReloaded(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true);
}

function callsPanel(scope: Page | ReturnType<Page["getByRole"]>) {
  return scope.locator("[data-lead-calls]");
}

test("a call and its AI report show on Calls and on the record for the admin and the lead's rep, not another rep", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const rep = await createRep(page, testInfo, "rep");
  const other = await createRep(page, testInfo, "other");
  const phone = uniquePhone();
  const lead = await createLead(page, { name: uniqueName(testInfo, "Seen"), repEmail: rep.email, phone });
  const summary = `Wants a quote for the spring gala ${letters(6)}.`;

  const justcall = await playwright.request.newContext({ baseURL });
  const admin = await signedInContext(browser, null);
  const otherRep = await signedInContext(browser, other.email);
  try {
    const id = await postCompleted(justcall, { phone, agentEmail: rep.email });
    await postAiReport(justcall, id, summary);

    // The lead's rep, on this project's device: the Calls list.
    await signInAs(page, rep.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/calls?q=${phone}`);
    await expect(page.getByRole("heading", { level: 1, name: "Calls" })).toBeVisible();
    const row = page.locator("[data-call-row]");
    await expect(row).toHaveCount(1);
    await expect(row.locator('[data-cell="when"]')).toHaveText("Dec 19, 2026, 9:34 AM ET");
    await expect(row.locator('[data-cell="organization"]').getByRole("link", { name: lead.name })).toBeVisible();
    await expect(row.locator('[data-cell="organization"]')).toContainText("Test Contact");
    await expect(row.locator('[data-cell="rep"]')).toHaveText(rep.name);
    await expect(row.locator('[data-cell="duration"]')).toContainText("10 min 33 s");
    await expect(row.locator("[data-has]")).toHaveText(["Recording", "AI notes", "Transcript"]);
    await expect(page.locator('a[href^="tel:"], a[href^="sms:"], a[href^="mailto:"]')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The record's Calls panel: AI notes shown, transcript folded away.
    await row.getByRole("link", { name: lead.name }).click();
    await expect(page).toHaveURL(new RegExp(`/organizations/${lead.organizationId}$`));
    const panel = callsPanel(page);
    const entry = panel.locator("[data-lead-call]");
    await expect(entry).toHaveCount(1);
    await expect(entry.locator('[data-call-field="rep"]')).toHaveText(rep.name);
    await expect(entry.locator('[data-call-field="duration"]')).toHaveText("10 min 33 s");
    await expect(entry.locator('[data-ai="summary"]')).toHaveText(summary);
    await expect(entry.locator('[data-ai="sentiment"]')).toHaveText("Sentiment: Positive");
    const recording = entry.getByRole("link", { name: /^Recording/ });
    await expect(recording).toHaveAttribute("target", "_blank");
    await expect(recording).toHaveAttribute("rel", "noopener noreferrer");
    const transcript = entry.locator('[data-call-field="transcript"]');
    await expect(transcript).not.toHaveAttribute("open");
    await expect(transcript.getByText("Hi, thanks for calling back.")).toBeHidden();
    await transcript.getByText("Transcript (2 lines)").click();
    await expect(transcript.getByText("Hi, thanks for calling back.")).toBeVisible();
    await expect(panel.locator('a[href^="tel:"], a[href^="sms:"], a[href^="mailto:"], button:has-text("Call")')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The admin sees it too.
    await admin.page.goto(`/calls?q=${encodeURIComponent(lead.name)}`);
    await expect(admin.page.locator("[data-call-row]")).toHaveCount(1);
    await expect(admin.page.locator("[data-call-row] [data-has]")).toHaveText(["Recording", "AI notes", "Transcript"]);
    await admin.page.goto(`/organizations/${lead.organizationId}`);
    await expect(callsPanel(admin.page).locator('[data-ai="summary"]')).toHaveText(summary);

    // Another rep doesn't: not on Calls (by number or name), not in their download.
    await otherRep.page.goto(`/calls?q=${phone}`);
    await expect(otherRep.page.getByText("No calls match these filters")).toBeVisible();
    await otherRep.page.goto(`/calls?q=${encodeURIComponent(lead.name)}`);
    await expect(otherRep.page.getByText("No calls match these filters")).toBeVisible();
    await expect(otherRep.page.getByText(lead.name)).toHaveCount(0);
    const theirs = await otherRep.page.request.get(`/api/calls/export?q=${phone}`);
    expect(theirs.headers()["x-row-count"]).toBe("0");
    const theirPanel = await otherRep.page.request.get(`/api/leads/${lead.leadId}/calls`);
    expect(theirPanel.status()).toBe(404);

    // The rep's download has the call and its AI notes.
    const mine = await page.request.get(`/api/calls/export?q=${phone}`);
    expect(mine.headers()).toMatchObject({ "x-total-rows": "1", "x-row-count": "1", "x-row-limit": "10000", "x-truncated": "0", "x-do-not-call-rows": "0" });
    expect(mine.headers()["content-disposition"]).toMatch(/^attachment; filename="properlypr-calls-\d{4}-\d{2}-\d{2}\.csv"$/);
    const csv = await mine.text();
    expect(csv).toContain(lead.name);
    expect(csv).toContain(summary);
  } finally {
    await justcall.dispose();
    await admin.close();
    await otherRep.close();
  }
});

test("the record and the slide-over show a new AI report without a reload", async ({ page, playwright, baseURL }, testInfo) => {
  test.setTimeout(150_000);
  const rep = await createRep(page, testInfo, "live");
  const phone = uniquePhone();
  const lead = await createLead(page, { name: uniqueName(testInfo, "Live"), repEmail: rep.email, phone });
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const id = await postCompleted(justcall, { phone, agentEmail: rep.email });

    await signInAs(page, rep.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/organizations/${lead.organizationId}`);
    const entry = callsPanel(page).locator("[data-lead-call]");
    await expect(entry).toHaveCount(1);
    await expect(entry.locator('[data-call-field="ai-notes"]')).toHaveText("No AI notes from JustCall for this call yet.");
    await expect(entry.locator('[data-call-field="transcript"]')).toHaveText("No transcript.");
    await waitForLive(page);
    await markNoReload(page);

    // JustCall's AI report arrives while the record is open.
    const first = `Asked for case studies ${letters(6)}.`;
    await postAiReport(justcall, id, first);
    await expect(entry.locator('[data-ai="summary"]')).toHaveText(first);
    await expect(entry.locator('[data-call-field="transcript"] summary')).toHaveText("Transcript (2 lines)");
    expect(await wasNotReloaded(page), "the record was reloaded").toBe(true);
    await expectNoHorizontalOverflow(page);

    // The slide-over's panel: open, then a newer report arrives.
    await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await page.getByRole("button", { name: lead.name, exact: true }).click();
    const sheet = page.getByRole("dialog", { name: lead.name });
    const sheetEntry = callsPanel(sheet).locator("[data-lead-call]");
    await expect(sheetEntry.locator('[data-ai="summary"]')).toHaveText(first);
    await expect(sheet.locator('[data-lead-calls] a[href^="tel:"]')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await waitForLive(page);
    await markNoReload(page);

    const second = `Booked a meeting ${letters(6)}.`;
    await postAiReport(justcall, id, second);
    await expect(sheetEntry.locator('[data-ai="summary"]')).toHaveText(second);
    await expect(sheet).toBeVisible();
    expect(await wasNotReloaded(page), "the list was reloaded").toBe(true);
    await sheetEntry.locator('[data-call-field="transcript"] summary').click();
    await expect(sheetEntry.getByText("Hello, this is ProperlyPR calling.")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  } finally {
    await justcall.dispose();
  }
});

test("Calls fits the screen: empty, with filters open, and with a do-not-call lead's call", async ({ page, playwright, baseURL }, testInfo) => {
  test.setTimeout(150_000);
  const rep = await createRep(page, testInfo, "fit");
  const phone = uniquePhone();
  const lead = await createLead(page, { name: uniqueName(testInfo, "Nocall"), repEmail: rep.email, phone, doNotCall: true });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);

  // A new rep's list. Other tests' calls on unassigned leads may be on it (a rep
  // sees those), so it isn't necessarily empty; the empty state is checked below
  // with a search that matches nothing.
  await page.goto("/calls");
  await expect(page.getByRole("heading", { level: 1, name: "Calls" })).toBeVisible();
  await expect(page.locator("[data-download-csv]")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Each filter, open.
  for (const label of ["Rep", "Disposition", "Match"]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    const group = page.getByRole("group", { name: label });
    await expect(group).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await group.getByRole("button", { name: "Done" }).click();
    await expect(group).toBeHidden();
  }
  await page.getByRole("button", { name: "Date", exact: true }).click();
  const dates = page.getByRole("group", { name: "Date" });
  await expect(dates).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await dates.getByLabel("From").fill("2026-12-01");
  await dates.getByLabel("To").fill("2026-12-31");
  await dates.getByRole("button", { name: "Show these days" }).click();
  await expect(page).toHaveURL(/\/calls\?from=2026-12-01&to=2026-12-31$/);
  await expect(page.getByRole("button", { name: "Date: Dec 1 to Dec 31" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // The empty state: a search that matches nothing (this lead has no calls yet).
  await page.goto(`/calls?q=${phone}`);
  await expect(page.getByText("No calls match these filters")).toBeVisible();
  await expect(page.locator("[data-download-csv]")).toHaveText("Download CSV");
  await expectNoHorizontalOverflow(page);
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page).toHaveURL(/\/calls$/);

  // A call to a do-not-call lead: listed with the mark, contact details left out of the download.
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const id = await postCompleted(justcall, { phone, agentEmail: rep.email });
    await postAiReport(justcall, id, "They asked us to stop calling.");
  } finally {
    await justcall.dispose();
  }
  await page.goto(`/calls?q=${phone}`);
  const row = page.locator("[data-call-row]");
  await expect(row).toHaveCount(1);
  await expect(row.locator('[data-cell="organization"]')).toContainText("Do not call");
  await expect(page.locator("[data-download-csv]")).toHaveText("Download CSV");
  await expectNoHorizontalOverflow(page);
  const download = await page.request.get(`/api/calls/export?q=${phone}`);
  expect(download.headers()).toMatchObject({ "x-row-count": "1", "x-do-not-call-rows": "1" });
  const csv = await download.text();
  expect(csv).toContain(lead.name);
  expect(csv).not.toContain(phone);
  expect(csv).not.toContain("They asked us to stop calling.");

  // The record still lists the past call, marked do-not-call, with no way to call.
  await page.goto(`/organizations/${lead.organizationId}`);
  const panel = callsPanel(page);
  await expect(panel.getByText("Do not call", { exact: true })).toBeVisible();
  await expect(panel.getByText("Past calls are kept here.", { exact: false })).toBeVisible();
  await expect(panel.locator("[data-lead-call]")).toHaveCount(1);
  await expect(page.locator('a[href^="tel:"], [data-click-to-call]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
