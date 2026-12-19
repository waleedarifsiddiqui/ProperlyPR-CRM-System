import { expect, test, type APIRequestContext, type Browser, type Page, type TestInfo } from "@playwright/test";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.2: calls that matched no organization or several, sorted out on
 * Review, on a phone and on a desktop (the main `page` of each test uses the
 * project's device; done rule 3).
 *
 * Calls arrive as JustCall sends them: signed deliveries to the webhook from a
 * client with no session (tests/helpers/justcall.ts). Done rule justcall-sync
 * 2 ("listed, not dropped", "unmatched calls go for an admin and rep to sort
 * out"): the call is on Review for an admin and the rep who made it, not for
 * another rep, and each way of sorting it out works: attaching it to an
 * organization (whose status changes on another open screen without a
 * reload), picking among several matches, wrong number (with the second
 * person told it was already sorted out), and adding the organization from
 * the call.
 */

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Callreview ${label} ${testInfo.project.name} ${letters()}`;
}

/** A ten-digit number no seeded or other test's lead has. */
function uniquePhone(): string {
  return `41277${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

function formatted(phone: string): string {
  return `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}`;
}

async function createLead(page: Page, body: { name: string; repEmail?: string; phone: string }): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { ...body, status: "new" } });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A new approved rep of this test's own; the stub sign-in names them after the part before the @. */
async function createRep(page: Page, testInfo: TestInfo, label: string): Promise<{ email: string; name: string }> {
  const name = `cr.${label}.${testInfo.project.name}.${letters(8)}`;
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

/** JustCall reports a finished call (and, with a disposition or notes, its update), signed, with no session. */
async function postCall(
  justcall: APIRequestContext,
  call: {
    phone: string;
    agentEmail: string;
    agentName?: string;
    direction: "Incoming" | "Outgoing";
    disposition?: string;
    notes?: string;
    recording?: string;
  },
) {
  const id = Math.floor(Math.random() * 1e9);
  const completed = callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, {
    id,
    contactNumber: `1${call.phone}`,
    agentEmail: call.agentEmail,
    agentName: call.agentName,
    direction: call.direction,
    recording: call.recording,
  });
  const first = await justcall.post(WEBHOOK, { headers: justCallHeaders(completed.type, delivery), data: completed });
  expect(first.status()).toBe(200);
  if (call.disposition !== undefined || call.notes !== undefined) {
    const updated = callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, disposition: call.disposition, notes: call.notes });
    const second = await justcall.post(WEBHOOK, { headers: justCallHeaders(updated.type, delivery), data: updated });
    expect(second.status()).toBe(200);
  }
}

function callItem(page: Page, phone: string) {
  return page.locator("[data-call-item]").filter({ hasText: formatted(phone) });
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

test("an unmatched call is on Review for an admin and the agent's rep only; attaching it changes the lead on another open screen", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const agent = await createRep(page, testInfo, "agent");
  const other = await createRep(page, testInfo, "other");
  const lead = await createLead(page, { name: uniqueName(testInfo, "Target"), repEmail: agent.email, phone: uniquePhone() });
  const number = uniquePhone();

  const justcall = await playwright.request.newContext({ baseURL });
  const admin = await signedInContext(browser, null);
  const otherRep = await signedInContext(browser, other.email);
  try {
    await postCall(justcall, {
      phone: number,
      agentEmail: agent.email,
      direction: "Incoming",
      disposition: "Interested",
      notes: "Asked for the case studies.",
    });

    // Another rep: not on their Review.
    await otherRep.page.goto("/review");
    await expect(otherRep.page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
    await expect(otherRep.page.getByText(formatted(number))).toHaveCount(0);

    // An admin: on Review.
    await admin.page.goto("/review?reason=unmatched_call");
    await expect(callItem(admin.page, number)).toContainText(`Call from ${formatted(number)} matched no organization`);

    // The admin then watches the lead's row on Organizations.
    await admin.page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    const status = admin.page.locator(`[data-lead-row="${lead.leadId}"]`).locator('[data-cell="status"]');
    await expect(status).toHaveText("New");
    await waitForLive(admin.page);
    await admin.page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });

    // The agent's rep, on this project's device.
    await signInAs(page, agent.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto("/review");
    const filter = page.getByRole("navigation", { name: "Filter by reason" });
    await filter.getByRole("link", { name: /^Calls that matched no lead/ }).click();
    await expect(page).toHaveURL(/\/review\?reason=unmatched_call$/);
    const item = callItem(page, number);
    await expect(item.getByText(`Call from ${formatted(number)} matched no organization`)).toBeVisible();
    await expect(item.locator('[data-call-field="direction"]')).toHaveText("Incoming");
    await expect(item.locator('[data-call-field="agent"]')).toHaveText(agent.name);
    await expect(item.locator('[data-call-field="when"]')).toHaveText("Dec 19, 2026, 9:34 AM ET");
    await expect(item.locator('[data-call-field="duration"]')).toHaveText("10 min 33 s");
    await expect(item.locator('[data-call-field="disposition"]')).toHaveText("Interested");
    await expect(item.locator('[data-call-field="notes"]')).toHaveText("Asked for the case studies.");
    const recording = item.getByRole("link", { name: /^Recording/ });
    await expect(recording).toHaveAttribute("target", "_blank");
    await expect(recording).toHaveAttribute("href", /^https:\/\/callingservice\.justcall\.io\//);
    await expectNoHorizontalOverflow(page);

    // Attach it: search for the organization and pick it.
    await item.getByRole("button", { name: "Attach to lead" }).click();
    await item.getByLabel("Search organizations to attach the call to").fill(lead.name);
    const attach = item.getByRole("button", { name: `Attach to ${lead.name}` });
    await expect(attach).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await attach.click();
    await expect(toasts(page)).toContainText(`Attached the call to ${lead.name}.`);
    await expect(callItem(page, number)).toHaveCount(0);

    // The admin's open table changed by itself.
    await expect(status).toHaveText("Interested");
    expect(
      await admin.page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true),
      "the admin's page was reloaded",
    ).toBe(true);

    // The lead's timeline says who set the disposition and who attached the call.
    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("list", { name: "Timeline" })).toContainText(
      `JustCall disposition 'Interested' set by ${agent.name}, attached by ${agent.name}.`,
    );
  } finally {
    await justcall.dispose();
    await admin.close();
    await otherRep.close();
  }
});

test("a call matching several organizations hides another rep's; an admin marks it a wrong number and the rep is told it's done", async ({
  page,
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const agent = await createRep(page, testInfo, "multi");
  const owner = await createRep(page, testInfo, "owner");
  const shared = uniquePhone();
  const mine = await createLead(page, { name: uniqueName(testInfo, "Mine"), repEmail: agent.email, phone: shared });
  const theirs = await createLead(page, { name: uniqueName(testInfo, "Theirs"), repEmail: owner.email, phone: shared });

  const justcall = await playwright.request.newContext({ baseURL });
  const admin = await signedInContext(browser, null);
  try {
    await postCall(justcall, { phone: shared, agentEmail: agent.email, direction: "Outgoing", disposition: "Voicemail", recording: "" });

    await signInAs(page, agent.email);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto("/review?reason=multi_match_call");
    const item = callItem(page, shared);
    await expect(item.getByText(`Call to ${formatted(shared)} matches 2 organizations`)).toBeVisible();
    await expect(item.locator('[data-call-field="recording"]')).toHaveText("No recording");
    await expect(item.getByText(mine.name)).toBeVisible();
    await expect(item.getByText("An organization assigned to another rep")).toBeVisible();
    await expect(page.getByText(theirs.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The admin sees both by name, and marks it a wrong number.
    await admin.page.goto("/review?reason=multi_match_call");
    const adminItem = callItem(admin.page, shared);
    await expect(adminItem.getByText(theirs.name)).toBeVisible();
    await expect(adminItem.getByText(mine.name)).toBeVisible();
    await adminItem.getByRole("button", { name: "Wrong number" }).click();
    await adminItem.getByRole("group", { name: "Mark this call a wrong number?" }).getByRole("button", { name: "Mark wrong number" }).click();
    await expect(toasts(admin.page)).toContainText("Marked the call a wrong number.");
    await expect(callItem(admin.page, shared)).toHaveCount(0);

    // The rep still has the item open and picks their organization: already done.
    await item.getByRole("button", { name: `Attach to ${mine.name}` }).click();
    await expect(toasts(page)).toContainText(/Already sorted out by e2e\.admin \(.+ ET\)\. Nothing was changed\./);
    await expect(callItem(page, shared)).toHaveCount(0);

    // Neither organization changed.
    await page.goto(`/organizations?q=${encodeURIComponent(mine.name)}`);
    await expect(page.locator(`[data-lead-row="${mine.leadId}"]`).locator('[data-cell="status"]')).toHaveText("New");
  } finally {
    await justcall.dispose();
    await admin.close();
  }
});

test("Add organization from a call fills in the number, creates the organization and attaches the call", async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const number = uniquePhone();
  const name = uniqueName(testInfo, "Fromcall");
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    // An agent who isn't a CRM user: the call is for admins.
    await postCall(justcall, {
      phone: number,
      agentEmail: "outside.agent@example.com",
      agentName: "Outside Agent",
      direction: "Outgoing",
      disposition: "Meeting booked",
    });

    await signInAsAdmin(page);
    await page.goto("/review?reason=unmatched_call");
    const item = callItem(page, number);
    await expect(item.locator('[data-call-field="agent"]')).toHaveText("outside.agent@example.com (not a CRM user)");
    await expectNoHorizontalOverflow(page);
    await item.getByRole("link", { name: "Add organization from this call" }).click();

    await expect(page).toHaveURL(/\/organizations\/new\?fromCall=[0-9a-f-]{36}$/);
    const fromCallUrl = new URL(page.url()).pathname + new URL(page.url()).search;
    const form = page.getByRole("form", { name: "Add organization" });
    await expect(form.getByRole("heading", { name: `From a call: Call to ${formatted(number)} matched no organization` })).toBeVisible();
    await expect(form.getByLabel("Phone", { exact: true })).toHaveValue(formatted(number));
    await expectNoHorizontalOverflow(page);

    await form.getByLabel("Organization name").fill(name);
    await form.getByRole("button", { name: "Add organization and attach the call" }).click();
    await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(toasts(page)).toContainText(`Added ${name} and attached the call.`);
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("meeting_booked");
    await expect(page.locator('[data-contact="phone"]')).toHaveText(formatted(number));
    await expect(page.getByRole("list", { name: "Timeline" })).toContainText(
      "JustCall disposition 'Meeting booked' set by Outside Agent, attached by e2e.admin.",
    );
    await expectNoHorizontalOverflow(page);

    // The call has left Review; opening the form for it again says so.
    await page.goto("/review?reason=unmatched_call");
    await expect(page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
    await expect(callItem(page, number)).toHaveCount(0);
    await page.goto(fromCallUrl);
    await expect(page.getByRole("status").filter({ hasText: "That call was already sorted out" })).toBeVisible();
    await expect(page.getByRole("form", { name: "Add organization" }).getByLabel("Phone", { exact: true })).toHaveValue("");
    await expect(page.locator("[data-from-call]")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  } finally {
    await justcall.dispose();
  }
});
