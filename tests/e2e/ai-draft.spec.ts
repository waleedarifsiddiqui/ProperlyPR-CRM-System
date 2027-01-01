import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { callAiReportBody, callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { fakeGoogleState, SHARED_EMAIL } from "./helpers/shared-mailbox";

/**
 * Unit 3.7b: the AI email draft from the JustCall call transcript (done rule
 * docs/done/follow-up.md 9), on a phone and on a desktop, nothing scrolling
 * sideways.
 *
 * A rep's call arrives from JustCall with the "Email Requested" disposition
 * (signed deliveries from a client with no session): the record's Follow-up
 * panel shows the step and says the transcript hasn't arrived. The AI report
 * with the transcript arrives, the drafting job runs (POST /api/test/jobs;
 * the e2e server has no timer) against the fake Claude API
 * (/api/test/anthropic, through the real SDK), and the open record says the
 * draft is ready without a reload. "Email from AI draft" opens the compose
 * panel with the draft and where it came from; "Use the template instead"
 * and back; an edit is kept unless the rep confirms replacing it; sending the
 * edited draft goes through the shared sender and completes the step.
 * Nothing is sent before the rep presses Send.
 */

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };
const FIRST_STEP = "Email requested: Send the email within 15 min";
const TEMPLATE_SUBJECT = "ProperlyPR: the information you asked for";

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** A ten-digit number no seeded or other test's lead has. */
function uniquePhone(): string {
  return `41377${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `aid.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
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
  const outcome = (await response.json()) as { ran: boolean; ok: boolean; result?: Record<string, unknown> };
  expect(outcome).toMatchObject({ ran: true, ok: true });
  return outcome.result!;
}

type FakeClaudeRequest = { apiKeyOk: boolean; fields: string[]; body: Record<string, unknown> };

async function fakeClaudeRequests(request: APIRequestContext): Promise<FakeClaudeRequest[]> {
  const response = await request.get("/api/test/anthropic/test/state");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { requests: FakeClaudeRequest[] }).requests;
}

function promptOf(r: FakeClaudeRequest): string {
  const messages = (r.body.messages ?? []) as { content: string }[];
  return messages.map((m) => m.content).join("\n");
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

test("a call's transcript becomes the step's email draft: the rep checks it, can go back to the template, and sends it", async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const repEmail = await newRep(page, testInfo, "rep");
  const phone = uniquePhone();
  const token = `Zephyr${letters(6)}`;
  const address = `aid.${letters()}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await createLead(page, { name: `AI draft ${testInfo.project.name} ${letters()}`, repEmail, phone, email: address });
  const draftSubject = `The ${token} case studies`;
  const draftBody = `Hi Test,\n\nThank you for the call today. As you asked, I'll send the two ${token} case studies and a timeline for a launch in March.\n\nBest,\nRep\nProperlyPR`;
  // The fake Claude answers this draft to the request whose transcript has the token.
  const set = await page.request.post("/api/test/anthropic/test/answer", { data: { match: token, subject: draftSubject, body: draftBody } });
  expect(set.ok()).toBe(true);

  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  const panel = page.getByRole("region", { name: "Follow-up", exact: true });

  const justcall = await playwright.request.newContext({ baseURL });
  try {
    // The call, then its "Email Requested" disposition: the track starts, live on the open record.
    const id = Math.floor(Math.random() * 1e9);
    const started = new Date(Date.now() - 5 * 60_000).toISOString();
    await post(
      justcall,
      callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, {
        id,
        contactNumber: `1${phone}`,
        agentEmail: repEmail,
        date: started.slice(0, 10),
        time: started.slice(11, 19),
        duration: 240,
      }),
    );
    await post(justcall, callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id, disposition: "ProperlyPR Sales: Email Requested" }));
    const open = panel.locator('[data-follow-up-step="open"]');
    await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Send the email within 15 min");
    // No transcript yet: the step says the email starts from the template.
    await expect(open.locator('[data-follow-up-ai-draft="waiting"]')).toContainText("JustCall hasn't sent the transcript of the call on");
    await expect(open.getByRole("button", { name: "Email from template" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // The transcript arrives and the job drafts the email; the open record says so without a reload.
    await post(
      justcall,
      callAiReportBody(E2E_JUSTCALL_WEBHOOK_URL, {
        id,
        transcript: [
          [0, "Hi, this is the rep from ProperlyPR."],
          [1, `Please email me the two ${token} case studies and a timeline for a March launch.`],
          [0, "Will do, I'll send them today."],
        ],
      }),
    );
    await page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });
    // Run as the timer would (the other project's test may share a run; a run drafts a few at most).
    await expect(async () => {
      await runDraftJob(justcall);
      await expect(open.locator('[data-follow-up-ai-draft="ready"]')).toContainText("Drafted from the call on", { timeout: 5_000 });
    }).toPass({ timeout: 40_000 });
    expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true)).toBe(true);
    await expectNoHorizontalOverflow(page);

    // What reached the fake Claude: through the SDK with the key, the model and settings, the transcript; not the address.
    const sent = (await fakeClaudeRequests(justcall)).filter((r) => promptOf(r).includes(token));
    expect(sent).toHaveLength(1);
    expect(sent[0].apiKeyOk).toBe(true);
    expect(sent[0].body.model).toBe("claude-opus-5-5");
    expect(sent[0].body.output_config).toMatchObject({ effort: "medium", format: { type: "json_schema" } });
    for (const field of ["thinking", "temperature", "top_p", "top_k"]) expect(sent[0].fields).not.toContain(field);
    expect(promptOf(sent[0])).toContain(`${token} case studies and a timeline`);
    expect(promptOf(sent[0])).not.toContain(address);
    expect(promptOf(sent[0])).not.toContain(phone);
    // Nothing was sent to the lead by drafting.
    expect((await fakeGoogleState(justcall)).sent.filter((m) => m.to.includes(address))).toHaveLength(0);

    // A plain Email on the lead offers the step's AI draft (not "its template").
    await openComposeWith(page, page.locator(`[data-email-compose="${lead.leadId}"]:not([data-email-compose-step])`).first());
    const offer = composer(page).locator("[data-email-step-offer]");
    await expect(offer).toContainText(FIRST_STEP);
    await expect(offer.getByRole("button", { name: "Use its template" })).toHaveCount(0);
    await offer.getByRole("button", { name: "Use its AI draft" }).click();
    await expect(composer(page).locator("[data-email-step]")).toHaveAttribute("data-email-step-source", "ai_draft");
    await expect(composer(page).getByLabel("Subject")).toHaveValue(draftSubject);
    await expectNoHorizontalOverflow(page);
    await composer(page).getByRole("button", { name: /^Close the / }).click();
    const discard = composer(page).getByRole("group", { name: /^Discard this / });
    if (await discard.isVisible()) await discard.getByRole("button", { name: "Discard" }).click();
    await expect(composer(page)).toHaveCount(0);

    // The compose panel opens with the draft and where it came from.
    await openComposeWith(page, open.getByRole("button", { name: "Email from AI draft" }));
    const compose = composer(page);
    const strip = compose.locator("[data-email-step]");
    await expect(compose.locator("[data-email-step-title]")).toHaveText(FIRST_STEP);
    await expect(strip).toHaveAttribute("data-email-step-source", "ai_draft");
    await expect(compose.locator('[data-email-ai-draft="ready"]')).toContainText("Drafted from the call on");
    // Unit 3.37b (ai-models.md, amendment 2027-01-01): the draft's notes never name the model.
    await expect(compose.locator('[data-email-ai-draft="ready"]')).not.toContainText(/Claude|Opus|Haiku/);
    await expect(compose.locator('[data-email-ai-draft="ready"]')).toContainText("check every word before sending");
    const subject = compose.getByLabel("Subject");
    const message = compose.getByLabel("Message");
    await expect(subject).toHaveValue(draftSubject);
    await expect(message).toHaveValue(draftBody);
    await expectNoHorizontalOverflow(page);

    // Back to the template, and to the draft again (nothing typed, so no question asked).
    await compose.getByRole("button", { name: "Use the template instead" }).click();
    await expect(strip).toHaveAttribute("data-email-step-source", "template");
    await expect(subject).toHaveValue(TEMPLATE_SUBJECT);
    await expect(message).toHaveValue(/^Hi Test,/);
    await expect(compose).toContainText("Filled in from the template");
    await expectNoHorizontalOverflow(page);
    await compose.getByRole("button", { name: "Use the AI draft again" }).click();
    await expect(subject).toHaveValue(draftSubject);
    await expect(message).toHaveValue(draftBody);

    // An edit isn't thrown away without asking.
    const edited = `${draftBody}\n\nP.S. Edited by the rep ${token}.`;
    await message.fill(edited);
    await compose.getByRole("button", { name: "Use the template instead" }).click();
    const confirm = compose.getByRole("group", { name: "Replace your edits with the template?" });
    await expect(confirm).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await confirm.getByRole("button", { name: "Keep editing" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(message).toHaveValue(edited);

    // Sending the edited draft: through the shared sender, exactly as edited, and the step is done.
    await expect(compose.locator("[data-email-complete-step]")).toBeChecked();
    await tap(compose.getByRole("button", { name: "Send", exact: true }));
    await expect(page.getByRole("region", { name: "Notifications" })).toContainText(`Email sent to ${address} from ${SHARED_EMAIL}. Step done: ${FIRST_STEP}.`);
    const mail = (await fakeGoogleState(justcall)).sent.filter((m) => m.to.includes(address));
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ account: SHARED_EMAIL, subject: draftSubject });
    expect(mail[0].body).toContain(`P.S. Edited by the rep ${token}.`);
    const steps = panel.getByRole("list", { name: "Email requested follow-up steps" });
    await expect(steps.locator('[data-follow-up-step="done"] [data-follow-up-step-name]')).toHaveText("Send the email within 15 min");
    await expect(steps.locator('[data-follow-up-step="open"] [data-follow-up-step-name]')).toHaveText("Day 3 call back");
    await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Done by sending the email “${draftSubject}”.`);
    await expectNoHorizontalOverflow(page);
  } finally {
    await justcall.dispose();
  }
});

test("an outcome logged with no JustCall call has nothing to draft from: the step and the compose panel say so, with the template", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const repEmail = await newRep(page, testInfo, "nocall");
  const lead = await createLead(page, {
    name: `AI none ${testInfo.project.name} ${letters()}`,
    repEmail,
    phone: uniquePhone(),
    email: `aid.none.${letters()}@example.org`,
  });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await page.getByRole("button", { name: "Change status with a note" }).click();
  const form = page.getByRole("form", { name: "Change status with a note" });
  await form.getByLabel("New status").selectOption("email_requested");
  await form.getByLabel("Note with the change").fill("Wants the overview");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form).toHaveCount(0);

  const open = page.getByRole("region", { name: "Follow-up", exact: true }).locator('[data-follow-up-step="open"]');
  await expect(open.locator('[data-follow-up-ai-draft="no_call"]')).toContainText("No JustCall call was found for this Email requested outcome");
  await expectNoHorizontalOverflow(page);
  await openComposeWith(page, open.getByRole("button", { name: "Email from template" }));
  const compose = composer(page);
  await expect(compose.locator("[data-email-step]")).toHaveAttribute("data-email-step-source", "template");
  await expect(compose.locator('[data-email-ai-draft="no_call"]')).toBeVisible();
  await expect(compose.getByLabel("Subject")).toHaveValue(TEMPLATE_SUBJECT);
  await expect(compose.getByRole("button", { name: "Use the template instead" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
