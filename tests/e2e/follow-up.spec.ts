import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * The follow-up track engine (unit 3.7a-1; done rules docs/done/follow-up.md
 * 1, 2, 3, 6 and 8), on a phone and on a desktop, nothing scrolling sideways:
 *
 * - logging No answer with a note on the record starts the No answer
 *   follow-up: the CRM's own timeline row and a dated step in the lead's
 *   Tasks; the outcome can then be logged again ("No answer (again)");
 * - Callback requested asks for the agreed time (ET) and sets the call for it;
 * - a step that is due shows in Today's "Your tasks", named for its track;
 * - Interested stops the follow-up and cancels the open step;
 * - Settings → Follow-up times (admins): two Eastern times an hour apart.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Followup ${label} ${testInfo.project.name} ${letters()}`;
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  // Lower case: the users route stores emails lower-cased and the fixtures route looks them up as given.
  const email = `fu.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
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

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

async function openRecordAs(page: Page, testInfo: TestInfo, label: string) {
  const repEmail = await newRep(page, testInfo, label);
  const lead = await createLead(page, { name: uniqueName(testInfo, label), repEmail });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await waitForLive(page);
  return { lead, repEmail };
}

test("No answer with a note starts the follow-up: the CRM's row, the Day 3 step, and No answer can be logged again", async ({ page }, testInfo) => {
  const { lead } = await openRecordAs(page, testInfo, "Noanswer");

  await page.getByRole("button", { name: "Change status with a note" }).click();
  const form = page.getByRole("form", { name: "Change status with a note" });
  await form.getByLabel("New status").selectOption("no_answer");
  await expect(form.locator("[data-follow-up-hint]")).toContainText("starts the No answer follow-up");
  await form.getByLabel("Note with the change").fill("Rang out, no voicemail box");
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to No answer with a note.`);
  // Undo couldn't take the follow-up back, so it isn't offered; the toast says how to correct it.
  await expect(toasts(page)).toContainText("The follow-up changed, so there is no Undo: log the right outcome to correct it.");
  await expect(toasts(page).getByRole("button", { name: "Undo" })).toHaveCount(0);

  const timeline = page.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  await expect(timeline.filter({ hasText: "CRM (automatic): No answer follow-up started." })).toHaveCount(1);
  const tasks = page.locator("[data-lead-tasks]");
  await expect(tasks.locator("[data-task-title]", { hasText: "No answer: Day 3 call, new time of day" })).toBeVisible();

  // Logged again (a second try the same day): one more row, the same single step.
  await page.getByRole("button", { name: "Change status with a note" }).click();
  await expect(form.getByLabel("New status").locator('option[value="no_answer"]')).toHaveText("No answer (again)");
  await form.getByLabel("New status").selectOption("no_answer");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form.getByRole("alert")).toHaveText("Add a note to log No answer again.");
  await form.getByLabel("Note with the change").fill("Tried again after lunch");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(toasts(page)).toContainText(`Logged No answer again on ${lead.name}.`);
  await expect(timeline.filter({ hasText: "Tried again after lunch" })).toContainText(/logged\s*No answer\s*again/);
  await expect(tasks.locator('[data-task-status="open"] [data-task-title]')).toHaveText(["No answer: Day 3 call, new time of day"]);

  // Interested stops it: the step is cancelled with a row.
  await page.getByRole("combobox", { name: "Status" }).selectOption("interested");
  await expect(timeline.filter({ hasText: "CRM (automatic): No answer follow-up stopped: the lead is now Interested." })).toHaveCount(1);
  await expect(tasks.locator('[data-task-status="open"]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test("Callback requested asks for the agreed time and sets the call for it", async ({ page }, testInfo) => {
  await openRecordAs(page, testInfo, "Callback");

  // Choosing it in the Status field opens the note form with it chosen.
  await page.getByRole("combobox", { name: "Status" }).selectOption("callback_requested");
  const form = page.getByRole("form", { name: "Change status with a note" });
  await expect(form.getByLabel("New status")).toHaveValue("callback_requested");
  const agreed = form.getByLabel("Agreed time (ET)");
  await expect(agreed).toBeVisible();
  await form.getByLabel("Note with the change").fill("Call me Monday afternoon");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form.getByRole("alert")).toHaveText("Enter the time you agreed to call back (US Eastern).");

  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  await agreed.fill(`${day}T14:30`);
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(toasts(page)).toContainText("to Callback requested with a note.");
  await expect(form).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("callback_requested");
  await expect(page.locator("[data-lead-tasks] [data-task-title]", { hasText: "Callback requested: Call at the agreed time" })).toBeVisible();
  await expect(
    page.getByRole("list", { name: "Timeline" }).getByRole("listitem").filter({ hasText: "CRM (automatic): Callback requested follow-up started." }),
  ).toHaveCount(1);
});

test("a step that is due shows in Today's Your tasks, named for its track", async ({ page }, testInfo) => {
  await openRecordAs(page, testInfo, "Today");
  await page.getByRole("button", { name: "Change status with a note" }).click();
  const form = page.getByRole("form", { name: "Change status with a note" });
  await form.getByLabel("New status").selectOption("email_requested");
  await form.getByLabel("Note with the change").fill("Send the pricing sheet");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(page.locator("[data-lead-tasks] [data-task-title]", { hasText: "Email requested: Send the email within 15 min" })).toBeVisible();

  await page.goto("/today");
  const section = page.locator("section[data-today-tasks]");
  await expect(section.getByRole("heading", { name: "Your tasks" })).toBeVisible();
  await expect(section.locator("[data-task-title]", { hasText: "Email requested: Send the email within 15 min" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("Not interested moves the lead to Nurture with a 90-day check-in, and the toast says so", async ({ page }, testInfo) => {
  const { lead } = await openRecordAs(page, testInfo, "Notinterested");
  await page.getByRole("button", { name: "Change status with a note" }).click();
  const form = page.getByRole("form", { name: "Change status with a note" });
  await form.getByLabel("New status").selectOption("not_interested");
  await expect(form.locator("[data-follow-up-hint]")).toContainText("90 days");
  await form.getByLabel("Note with the change").fill("Happy with their agency");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Not interested with a note. The follow-up moved it to Nurture.`);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue("nurture");
  await expect(page.locator("[data-lead-tasks] [data-task-title]", { hasText: "Nurture: First check-in after 90 days" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("Settings: admins set the two follow-up times, an hour apart at least", async ({ page }, testInfo) => {
  // The phone and desktop runs share the database and may overlap: each saves its own time, then both put back the defaults.
  const [own, ownLabel] = testInfo.project.name === "phone" ? ["16:00", "4:00 PM"] : ["17:00", "5:00 PM"];
  await signInAsAdmin(page);
  await page.goto("/settings");
  const card = page.locator("[data-follow-up-times]");
  await expect(card.getByRole("heading", { name: "Follow-up times" })).toBeVisible();
  const form = card.getByRole("form", { name: "Follow-up times" });
  const first = form.getByLabel("First time (ET)");
  const second = form.getByLabel("Second time (ET)");
  await expectNoHorizontalOverflow(page);

  await first.fill("11:00");
  await second.fill("11:30");
  await form.getByRole("button", { name: "Save times" }).click();
  await expect(form.getByRole("alert")).toContainText("at least an hour apart");

  await second.fill(own);
  await form.getByRole("button", { name: "Save times" }).click();
  await expect(toasts(page)).toContainText(`Follow-up times saved: 11:00 AM and ${ownLabel} ET.`);
  await expect(form.getByRole("alert")).toHaveCount(0);
  // Saved: the button waits for the next change.
  await expect(form.getByRole("button", { name: "Save times" })).toBeDisabled();

  // Back to the defaults for the other tests.
  await second.fill("15:00");
  await form.getByRole("button", { name: "Save times" }).click();
  await expect(toasts(page)).toContainText("Follow-up times saved: 11:00 AM and 3:00 PM ET.");
  await page.reload();
  await expect(card.getByLabel("First time (ET)")).toHaveValue("11:00");
  // 15:00, unless the other project's run saved its own time in between.
  await expect(card.getByLabel("Second time (ET)")).toHaveValue(/^(15|16|17):00$/);
});

test("Settings: a rep doesn't get the follow-up times", async ({ page }, testInfo) => {
  const repEmail = await newRep(page, testInfo, "Settingsrep");
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/settings");
  await expect(page.locator("[data-follow-up-times]")).toHaveCount(0);
});
