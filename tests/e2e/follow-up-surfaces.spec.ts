import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";
import { COMPANY_PHONE } from "./helpers/company-phone";
import { fakeGoogleState, SHARED_EMAIL } from "./helpers/shared-mailbox";
import { chooseStatus, statusSelect } from "./helpers/status";

/**
 * The follow-up system's surfaces (unit 3.7a-2; done rules
 * docs/done/follow-up.md 5 and 7), on a phone and on a desktop, nothing
 * scrolling sideways:
 *
 * - the record and the slide-over show the lead's follow-up: "No follow-up
 *   running" before an outcome, then the running track, its steps with the
 *   one due (PKT and the lead's time), what comes next and how it ends;
 * - "Email from template" on the Follow-up panel opens the compose panel
 *   filled from the step's template; a placeholder the CRM couldn't fill
 *   blocks Send until it is replaced; sending goes through the shared sender,
 *   marks the step done and the next step shows;
 * - the same entry point on Today, in the bell and in the record's Tasks
 *   (step rows marked "Follow-up"), and "Use its template" on an Email
 *   opened without a step;
 * - Settings: an admin edits a template (placeholders beside the editor) and
 *   puts back the default; a rep has no template editor, and saves their own
 *   phone under Your details.
 *
 * Unit 5.2 (follow-up.md rule 9b): every template is signed "ProperlyPR"
 * with the company phone (set once by company-phone.setup.ts), never with
 * the rep's name or the phone under Your details.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

const FIRST_STEP = "Email requested: Send the email within 15 min";
const NEXT_STEP = "Email requested: Day 3 call back";

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `fus.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
  const made = await page.request.post("/api/test/users", { data: { email, name: `Rep ${label}`, role: "rep", status: "approved" } });
  expect(made.ok()).toBe(true);
  return email;
}

async function createLead(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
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

/** Presses a button until the compose panel is there (it may need hydration first). */
async function openComposeWith(page: Page, button: Locator) {
  await expect(async () => {
    await button.click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/** A rep with a lead of theirs (with an address of its own), signed in on the lead's record. */
async function repOnRecord(page: Page, testInfo: TestInfo, label: string) {
  const repEmail = await newRep(page, testInfo, label);
  const name = `Surfaces ${label} ${testInfo.project.name} ${letters()}`;
  const address = `fus.${label}.${letters()}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await createLead(page, { name, repEmail, email: address });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  return { lead, repEmail, address };
}

async function logEmailRequested(page: Page) {
  await page.getByRole("button", { name: "Change status with a note" }).click();
  const form = page.getByRole("form", { name: "Change status with a note" });
  await form.getByLabel("New status").selectOption("email_requested");
  await form.getByLabel("Note with the change").fill("Wants the pricing sheet");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form).toHaveCount(0);
}

test("the record and slide-over show the follow-up; Email from template on its panel sends and moves the track on", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const { lead, address } = await repOnRecord(page, testInfo, "panel");
  const panel = page.getByRole("region", { name: "Follow-up", exact: true });

  // Rule 5: no track yet, said plainly.
  await expect(panel.locator('[data-lead-follow-up="none"]')).toBeVisible();
  await expect(panel.locator("[data-follow-up-none]")).toHaveText("No follow-up running; log an outcome to start one.");
  await expectNoHorizontalOverflow(page);

  await logEmailRequested(page);
  await expect(panel.locator('[data-lead-follow-up="active"]')).toBeVisible();
  await expect(panel.locator("[data-follow-up-track]")).toHaveText("Email requested");
  await expect(panel).toContainText("(US Eastern)");
  const steps = panel.getByRole("list", { name: "Email requested follow-up steps" });
  await expect(steps.locator("[data-follow-up-step]")).toHaveCount(4);
  const open = steps.locator('[data-follow-up-step="open"]');
  await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Send the email within 15 min");
  await expect(open).toContainText("Due next");
  await expect(open).toContainText("PKT");
  await expect(steps.locator('[data-follow-up-step="upcoming"] [data-follow-up-step-name]')).toHaveText([
    "Day 3 call back",
    "Email again, right after the missed call",
    "Day 5 final call",
  ]);
  await expect(steps.locator("[data-follow-up-end]")).toContainText("Nurture");
  await expectNoHorizontalOverflow(page);

  // Rule 7: the step's button opens the compose panel filled from its template.
  await openComposeWith(page, open.getByRole("button", { name: "Email from template" }));
  const compose = composer(page);
  await expect(compose.locator("[data-email-step-title]")).toHaveText(FIRST_STEP);
  await expect(compose.locator("[data-email-complete-step]")).toBeChecked();
  const subject = compose.getByLabel("Subject");
  const message = compose.getByLabel("Message");
  await expect(subject).not.toHaveValue("");
  await expect(message).toHaveValue(/^Hi Test,/);
  await expect(message).toHaveValue(new RegExp(lead.name));
  // Unit 5.2: signed ProperlyPR with the company phone, so nothing is left to replace.
  await expect(message).toHaveValue(new RegExp(`\\nProperlyPR\\n\\(609\\) 555-0142$`));
  await expect(compose.locator("[data-email-placeholders]")).toHaveCount(0);
  // A placeholder the CRM can't fill (no meeting here) is named, and Send refuses it until it is replaced.
  const template = await message.inputValue();
  await message.fill(template.replace("\n\nBest,", "\n\nThe link: {meeting_link}\n\nBest,"));
  await expect(compose.locator("[data-email-placeholders]")).toContainText("{meeting_link}");
  await expectNoHorizontalOverflow(page);
  await tap(compose.getByRole("button", { name: "Send", exact: true }));
  await expect(compose).toContainText("Replace {meeting_link} before sending");
  await message.fill((await message.inputValue()).replace("{meeting_link}", "https://meet.example.org/abc"));
  await expect(compose.locator("[data-email-placeholders]")).toHaveCount(0);
  const sentSubject = await subject.inputValue();
  await tap(compose.getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${address} from ${SHARED_EMAIL}. Step done: ${FIRST_STEP}.`);

  // Through the shared sender, exactly as edited.
  const state = await fakeGoogleState(page.request);
  const sent = state.sent.filter((m) => m.to.includes(address));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ account: SHARED_EMAIL, subject: sentSubject });
  expect(sent[0].body).toContain("https://meet.example.org/abc");
  expect(sent[0].body).toContain(`ProperlyPR\n${COMPANY_PHONE}`);

  // The step is done and the next one is due, on the panel and in Tasks.
  await expect(steps.locator('[data-follow-up-step="done"] [data-follow-up-step-name]')).toHaveText("Send the email within 15 min");
  await expect(steps.locator('[data-follow-up-step="open"] [data-follow-up-step-name]')).toHaveText("Day 3 call back");
  await expect(page.locator('[data-lead-tasks] [data-task-status="open"] [data-task-title]')).toContainText([NEXT_STEP]);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Done by sending the email “${sentSubject}”.`);
  await expectNoHorizontalOverflow(page);

  // The slide-over shows the same track.
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await expect(async () => {
    await page.getByRole("button", { name: lead.name, exact: true }).click({ timeout: 2_000 });
    await expect(page.getByRole("dialog", { name: lead.name, exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const sheet = page.getByRole("dialog", { name: lead.name, exact: true });
  const sheetPanel = sheet.getByRole("region", { name: "Follow-up", exact: true });
  await expect(sheetPanel.locator("[data-follow-up-track]")).toHaveText("Email requested");
  await expect(sheetPanel.locator('[data-follow-up-step="open"] [data-follow-up-step-name]')).toHaveText("Day 3 call back");
  await expect(sheetPanel.locator('[data-follow-up-step="open"]')).toContainText("PKT");
  await expectNoHorizontalOverflow(page);

  // Interested stops it; the panel says how it ended.
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  // Hydrated and subscribed first: a select changed before hydration is lost.
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  // Unit 3.7e: the Status select opens the note box with Interested chosen; Save changes it (no note needed).
  await chooseStatus(page, "interested");
  await expect(panel.locator('[data-lead-follow-up="ended"]')).toBeVisible();
  await expect(statusSelect(page)).toHaveValue("interested");
  await expect(panel.locator('[data-follow-up-ended="stopped"]')).toContainText("Last follow-up: Email requested, stopped");
});

test("Email from template on Today, in the bell and in the record's Tasks; Use its template on a plain Email", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const { lead, address } = await repOnRecord(page, testInfo, "entry");

  // Your details: the rep's own phone is still saved there, but (unit 5.2) emails aren't signed with it.
  await page.goto("/settings");
  const details = page.locator("[data-your-details]");
  await expect(page.locator("[data-follow-up-templates]")).toHaveCount(0);
  await details.getByLabel("Your phone").fill("609 555 0177");
  await details.getByRole("button", { name: "Save phone" }).click();
  await expect(toasts(page)).toContainText("Saved your phone: (609) 555-0177.");
  await expectNoHorizontalOverflow(page);

  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await logEmailRequested(page);

  // The record's Tasks: the step row is marked Follow-up and offers the template.
  const taskRow = page.locator('[data-lead-tasks] [data-task-status="open"]', { hasText: FIRST_STEP });
  await expect(taskRow.locator("[data-task-follow-up]")).toHaveText("Follow-up");
  await expect(taskRow.getByRole("button", { name: "Email from template" })).toBeVisible();

  // A plain Email offers the open step's template.
  await openComposeWith(page, page.locator(`[data-email-compose="${lead.leadId}"]:not([data-email-compose-step])`).first());
  const offer = composer(page).locator("[data-email-step-offer]");
  await expect(offer).toContainText(FIRST_STEP);
  await offer.getByRole("button", { name: "Use its template" }).click();
  await expect(composer(page).locator("[data-email-step-title]")).toHaveText(FIRST_STEP);
  await expect(composer(page).getByLabel("Message")).toHaveValue(/\nProperlyPR\n\(609\) 555-0142$/);
  await expect(composer(page).getByLabel("Message")).not.toHaveValue(/555-0177/);
  await expect(composer(page).locator("[data-email-placeholders]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await composer(page).getByRole("button", { name: /^Close the / }).click();
  const confirm = composer(page).getByRole("group", { name: /^Discard this / });
  if (await confirm.isVisible()) await confirm.getByRole("button", { name: "Discard" }).click();
  await expect(composer(page)).toHaveCount(0);

  // Today: the same row, named for its track and step, with the same button.
  await page.goto("/today");
  const today = page.locator("section[data-today-tasks]");
  const todayRow = today.locator("li", { has: page.locator("[data-task-title]", { hasText: FIRST_STEP }) }).first();
  await expect(todayRow.locator("[data-task-follow-up]")).toHaveText("Follow-up");
  await expect(todayRow.getByRole("button", { name: "Email from template" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // The bell: the step, marked Follow-up, and Email from template opens the panel for it; unticked, the step stays.
  const bell = page.locator("[data-bell]:visible");
  await bell.click();
  const bellPanel = page.locator("dialog[data-bell-panel][open]");
  const item = bellPanel.locator("[data-bell-item]", { hasText: FIRST_STEP });
  await expect(item.locator("[data-task-follow-up]")).toHaveText("Follow-up");
  await expectNoHorizontalOverflow(page);
  await openComposeWith(page, item.getByRole("button", { name: "Email from template" }));
  await expect(bellPanel).toHaveCount(0);
  const compose = composer(page);
  await expect(compose.locator("[data-email-step-title]")).toHaveText(FIRST_STEP);
  await compose.locator("[data-email-complete-step]").uncheck();
  await tap(compose.getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${address} from ${SHARED_EMAIL}. The step was left open, as you chose.`);
  await expect(today.locator("[data-task-title]", { hasText: FIRST_STEP })).toBeVisible();

  // From Today's row, ticked: the step is done and Today lists the next one (a call, no template).
  await openComposeWith(page, todayRow.getByRole("button", { name: "Email from template" }));
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Step done: ${FIRST_STEP}.`);
  await expect(today.locator("[data-task-title]", { hasText: NEXT_STEP })).toBeVisible();
  await expect(today.locator("[data-task-title]", { hasText: FIRST_STEP })).toHaveCount(0);
  const nextRow = today.locator("li", { has: page.locator("[data-task-title]", { hasText: NEXT_STEP }) }).first();
  await expect(nextRow.getByRole("button", { name: "Email from template" })).toHaveCount(0);
  const state = await fakeGoogleState(page.request);
  expect(state.sent.filter((m) => m.to.includes(address))).toHaveLength(2);
  await expectNoHorizontalOverflow(page);
});

test("Settings: an admin edits a follow-up template beside its placeholders and puts back the default", async ({ page }, testInfo) => {
  // The phone and desktop runs share the database and may overlap: each edits its own template.
  const key = testInfo.project.name === "phone" ? "follow_up.nurture.60" : "follow_up.nurture.90";
  await signInAsAdmin(page);
  await page.goto("/settings");
  const card = page.locator("[data-follow-up-templates]");
  // Unit 3.7c added track 2's five to the first five.
  await expect(card.locator("[data-template]")).toHaveCount(10);
  const template = card.locator(`[data-template="${key}"]`);
  await template.locator("summary").click();
  const form = template.getByRole("form");
  await expect(form).toHaveAccessibleName(/^Template: /);
  const placeholders = template.locator("[data-template-placeholders]");
  for (const token of ["{first_name}", "{organization}", "{company_phone}", "{agreed_time}"]) {
    await expect(placeholders).toContainText(token);
  }
  // Unit 5.2: signed ProperlyPR, never the rep; the rep's placeholders are gone.
  await expect(placeholders).not.toContainText("{rep_name}");
  await expect(placeholders).not.toContainText("{rep_phone}");
  await expect(form.getByLabel("Message")).toHaveValue(/\nProperlyPR\n\{company_phone\}$/);
  await expectNoHorizontalOverflow(page);

  const subject = form.getByLabel("Subject");
  const original = await subject.inputValue();
  const edited = `Checking in ${letters(5)}, {organization}`;
  await subject.fill(edited);
  await form.getByRole("button", { name: "Save template" }).click();
  await expect(toasts(page)).toContainText("Saved the template");
  await expect(template.locator("[data-template-saved]")).not.toHaveText("");

  // An unknown placeholder is refused, and named.
  await subject.fill("Hello {frist_name}");
  await form.getByRole("button", { name: "Save template" }).click();
  await expect(form).toContainText("{frist_name} isn't a placeholder the CRM knows");
  // The rep's old placeholders are refused, and why.
  await subject.fill("A note from {rep_name}");
  await form.getByRole("button", { name: "Save template" }).click();
  await expect(form).toContainText("{rep_name} is no longer used: emails are signed ProperlyPR with {company_phone}");
  await form.getByRole("button", { name: "Undo changes" }).click();
  await expect(subject).toHaveValue(edited);

  await form.getByRole("button", { name: "Put back the default" }).click();
  await form.getByRole("group", { name: "Put back the default?" }).getByRole("button", { name: "Put back the default" }).click();
  await expect(toasts(page)).toContainText("Put back the default text of");
  await expect(subject).toHaveValue(original);
  await expectNoHorizontalOverflow(page);
});
