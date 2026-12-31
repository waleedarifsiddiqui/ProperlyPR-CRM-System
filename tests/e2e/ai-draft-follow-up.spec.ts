import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { callAiReportBody, callCompletedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { fakeGoogleState, SHARED_EMAIL } from "./helpers/shared-mailbox";

/**
 * Unit 3.7b-2: AI drafts for the other follow-up emails (done rule
 * docs/done/follow-up.md 9a), on a phone and on a desktop, nothing scrolling
 * sideways.
 *
 * A lead on the nurture track whose 30-day check-in is due today, with a
 * JustCall call whose transcript has arrived (signed deliveries from a client
 * with no session). The drafting job runs (POST /api/test/jobs; the e2e
 * server has no timer) against the fake Claude API (/api/test/anthropic,
 * through the real SDK) and the open record says the draft is ready without
 * a reload. "Email from AI draft" opens the compose panel with the draft and
 * where it came from; "Use the template instead" and back; sending it goes
 * through the shared sender, completes the step, and the 60-day check-in
 * follows. Nothing is sent before the rep presses Send.
 */

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };
const STEP = "Nurture: Call and email after 30 days";
const TEMPLATE_SUBJECT = "Checking in from ProperlyPR";

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniquePhone(): string {
  return `41378${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `aif.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
  const made = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(made.ok()).toBe(true);
  return email;
}

async function createLead(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function post(request: APIRequestContext, body: { type: string }) {
  const response = await request.post(WEBHOOK, { headers: justCallHeaders(body.type, delivery), data: body });
  expect(response.status()).toBe(200);
}

async function runDraftJob(request: APIRequestContext) {
  const response = await request.post("/api/test/jobs", { data: { name: "ai_draft.make" } });
  expect(response.ok()).toBe(true);
  const outcome = (await response.json()) as { ran: boolean; ok: boolean };
  expect(outcome).toMatchObject({ ran: true, ok: true });
}

type FakeClaudeRequest = { apiKeyOk: boolean; fields: string[]; body: Record<string, unknown> };

async function fakeClaudeRequests(request: APIRequestContext): Promise<FakeClaudeRequest[]> {
  const response = await request.get("/api/test/anthropic/test/state");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { requests: FakeClaudeRequest[] }).requests;
}

function promptOf(r: FakeClaudeRequest): string {
  return ((r.body.messages ?? []) as { content: string }[]).map((m) => m.content).join("\n");
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

/** Clicks a compose-panel button near its left edge (next dev's badge sits in the bottom-right corner on a phone). */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

async function openComposeWith(page: Page, button: Locator) {
  await expect(async () => {
    await button.click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test("a nurture check-in due today is drafted from the lead's call: the rep checks it, can go back to the template, and sends it", async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await newRep(page, testInfo, "rep");
  const phone = uniquePhone();
  const token = `Quetzal${letters(6)}`;
  const address = `aif.${letters()}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await createLead(page, {
    name: `AI nurture ${testInfo.project.name} ${letters()}`,
    repEmail,
    phone,
    email: address,
    status: "nurture",
    followUp: { kind: "nurture", step: 0 },
  });
  const draftSubject = `How the ${token} launch is going`;
  const draftBody = `Hi Test,\n\nWhen we spoke you were planning the ${token} launch for the spring. How is it coming along?\n\nBest,\nRep\nProperlyPR`;
  const set = await page.request.post("/api/test/anthropic/test/answer", { data: { match: token, subject: draftSubject, body: draftBody } });
  expect(set.ok()).toBe(true);

  const justcall = await playwright.request.newContext({ baseURL });
  try {
    // An earlier call with this lead, and its transcript (no disposition: no outcome logged).
    const id = Math.floor(Math.random() * 1e9);
    const started = new Date(Date.now() - 10 * 60_000).toISOString();
    await post(
      justcall,
      callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, contactNumber: `1${phone}`, agentEmail: repEmail, date: started.slice(0, 10), time: started.slice(11, 19), duration: 300 }),
    );
    await post(
      justcall,
      callAiReportBody(E2E_JUSTCALL_WEBHOOK_URL, {
        id,
        transcript: [
          [0, "Hi, this is the rep from ProperlyPR."],
          [1, `We're not ready yet. The ${token} launch is in the spring; check back with me then.`],
        ],
      }),
    );

    await signInAs(page, repEmail);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
    const panel = page.getByRole("region", { name: "Follow-up", exact: true });
    const open = panel.locator('[data-follow-up-step="open"]');
    await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Call and email after 30 days");
    // Due today with a transcript on the lead: the draft is on its way; the email starts from the template.
    await expect(open.locator('[data-follow-up-ai-draft="drafting"]')).toContainText("The CRM is drafting this email from the lead's calls, emails and replies.");
    await expect(open.getByRole("button", { name: "Email from template" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // The job drafts it; the open record says so without a reload.
    await page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });
    await expect(async () => {
      await runDraftJob(justcall);
      await expect(open.locator('[data-follow-up-ai-draft="ready"]')).toContainText("Drafted from 1 call transcript", { timeout: 5_000 });
    }).toPass({ timeout: 40_000 });
    expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true)).toBe(true);
    await expectNoHorizontalOverflow(page);

    // What reached the fake Claude: the follow-up prompt with the transcript; not the address or phone.
    const sent = (await fakeClaudeRequests(justcall)).filter((r) => promptOf(r).includes(token));
    expect(sent).toHaveLength(1);
    expect(sent[0].apiKeyOk).toBe(true);
    expect(sent[0].body.model).toBe("claude-opus-5-5");
    expect(String(sent[0].body.system)).toContain("following up with a prospect they have spoken to before");
    expect(promptOf(sent[0])).toContain("<name>Call and email after 30 days</name>");
    expect(promptOf(sent[0])).toContain(`The ${token} launch is in the spring`);
    expect(promptOf(sent[0])).not.toContain(address);
    expect(promptOf(sent[0])).not.toContain(phone);
    expect((await fakeGoogleState(justcall)).sent.filter((m) => m.to.includes(address))).toHaveLength(0);

    // The compose panel opens with the draft and where it came from.
    await openComposeWith(page, open.getByRole("button", { name: "Email from AI draft" }));
    const compose = composer(page);
    const strip = compose.locator("[data-email-step]");
    await expect(compose.locator("[data-email-step-title]")).toHaveText(STEP);
    await expect(strip).toHaveAttribute("data-email-step-source", "ai_draft");
    await expect(compose.locator('[data-email-ai-draft="ready"]')).toContainText("Drafted from 1 call transcript");
    await expect(compose.locator('[data-email-ai-draft="ready"]')).toContainText("check every word before sending");
    const subject = compose.getByLabel("Subject");
    const message = compose.getByLabel("Message");
    await expect(subject).toHaveValue(draftSubject);
    await expect(message).toHaveValue(draftBody);
    await expectNoHorizontalOverflow(page);

    // Back to the template, and to the draft again.
    await compose.getByRole("button", { name: "Use the template instead" }).click();
    await expect(strip).toHaveAttribute("data-email-step-source", "template");
    await expect(subject).toHaveValue(TEMPLATE_SUBJECT);
    await expect(message).toHaveValue(/^Hi Test,/);
    await expectNoHorizontalOverflow(page);
    await compose.getByRole("button", { name: "Use the AI draft again" }).click();
    await expect(subject).toHaveValue(draftSubject);
    await expect(message).toHaveValue(draftBody);

    // Send the edited draft: the shared sender, exactly as edited; the step is done and the 60-day check-in follows.
    const edited = `${draftBody}\n\nP.S. ${token} edited by the rep.`;
    await message.fill(edited);
    await expect(compose.locator("[data-email-complete-step]")).toBeChecked();
    await tap(compose.getByRole("button", { name: "Send", exact: true }));
    await expect(page.getByRole("region", { name: "Notifications" })).toContainText(`Email sent to ${address} from ${SHARED_EMAIL}. Step done: ${STEP}.`);
    const mail = (await fakeGoogleState(justcall)).sent.filter((m) => m.to.includes(address));
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ account: SHARED_EMAIL, subject: draftSubject });
    expect(mail[0].body).toContain(`P.S. ${token} edited by the rep.`);
    await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Call and email after 60 days");
    // Not due for a month: the step says when it will be drafted.
    await expect(open.locator('[data-follow-up-ai-draft="scheduled"]')).toContainText("the day before it's due");
    await expectNoHorizontalOverflow(page);
  } finally {
    await justcall.dispose();
  }
});

test("a nurture check-in on a lead with no call transcript says so and starts from the template", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const repEmail = await newRep(page, testInfo, "nocall");
  const lead = await createLead(page, {
    name: `AI nurture none ${testInfo.project.name} ${letters()}`,
    repEmail,
    phone: uniquePhone(),
    email: `aif.none.${letters()}@example.org`,
    status: "nurture",
    followUp: { kind: "nurture", step: 0 },
  });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const open = page.getByRole("region", { name: "Follow-up", exact: true }).locator('[data-follow-up-step="open"]');
  await expect(open.locator('[data-follow-up-ai-draft="no_call"]')).toContainText("There's no JustCall call transcript on this lead");
  await expectNoHorizontalOverflow(page);
  await openComposeWith(page, open.getByRole("button", { name: "Email from template" }));
  const compose = composer(page);
  await expect(compose.locator("[data-email-step]")).toHaveAttribute("data-email-step-source", "template");
  await expect(compose.locator('[data-email-ai-draft="no_call"]')).toBeVisible();
  await expect(compose.getByLabel("Subject")).toHaveValue(TEMPLATE_SUBJECT);
  await expect(compose.getByRole("button", { name: "Use the template instead" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
