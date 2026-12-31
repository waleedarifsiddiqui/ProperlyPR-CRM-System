import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { addDays, easternDate, formatShortDate } from "../../src/lib/time";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";

/**
 * Track 2 of the follow-up system (unit 3.7c; done rule
 * docs/done/follow-up.md 10), on a phone and on a desktop, nothing scrolling
 * sideways:
 *
 * - Meeting booked chosen in the Status field asks for the meeting time (ET)
 *   with the note; the record's Follow-up panel then shows the meeting time
 *   and the three steps: the invite and email within 15 minutes (due), the
 *   day before, the morning of, with their days, and that the meeting itself
 *   is Hunza's;
 * - Missed meeting with a note starts its five steps; once the call after 5
 *   minutes goes unanswered, "Email new times" is due and its "Email from
 *   template" opens the compose panel filled from its template (no AI draft).
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  // Lower case: the users route stores emails lower-cased and the fixtures route looks them up as given.
  const email = `fum.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
  const made = await page.request.post("/api/test/users", { data: { email, name: `Rep ${label}`, role: "rep", status: "approved" } });
  expect(made.ok()).toBe(true);
  return email;
}

/** A rep with a lead of theirs (with an address of its own), signed in on the lead's record. */
async function repOnRecord(page: Page, testInfo: TestInfo, label: string): Promise<Fixture> {
  const repEmail = await newRep(page, testInfo, label);
  const name = `Meeting ${label} ${testInfo.project.name} ${letters()}`;
  const address = `fum.${label}.${letters()}.${testInfo.project.name}@example.org`.toLowerCase();
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, name, repEmail, email: address } });
  expect(response.ok(), `fixture ${name}`).toBe(true);
  const lead = (await response.json()) as Fixture;
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  // Hydrated and subscribed first: a select changed before hydration is lost.
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  return lead;
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

/** Presses a button until the compose panel is there (it may need hydration first). */
async function openComposeWith(page: Page, button: Locator) {
  await expect(async () => {
    await button.click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/**
 * Opens "Change status with a note" by `open` (the Status select or the button), again until the form is
 * there: the top bar's live state can come before the record's own controls hydrate (a slow dev compile),
 * and a change made before then is lost.
 */
async function openNoteForm(page: Page, open: () => Promise<void>): Promise<Locator> {
  const form = page.getByRole("form", { name: "Change status with a note" });
  await expect(async () => {
    if (!(await form.isVisible())) await open();
    await expect(form).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  return form;
}

async function logWithNote(page: Page, status: string, note: string) {
  const form = await openNoteForm(page, () => page.getByRole("button", { name: "Change status with a note" }).click({ timeout: 2_000 }));
  await form.getByLabel("New status").selectOption(status);
  await form.getByLabel("Note with the change").fill(note);
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form).toHaveCount(0);
}

test("Meeting booked asks for the meeting time; the panel shows the meeting and its three steps with their days", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const lead = await repOnRecord(page, testInfo, "booked");
  const panel = page.getByRole("region", { name: "Follow-up", exact: true });

  // Choosing it in the Status field opens the note form with it chosen and the meeting time asked for.
  const form = await openNoteForm(page, async () => {
    await page.getByRole("combobox", { name: "Status" }).selectOption("meeting_booked", { timeout: 2_000 });
  });
  await expect(form.getByLabel("New status")).toHaveValue("meeting_booked");
  await expect(form.locator("[data-follow-up-hint]")).toContainText("starts the Meeting booked follow-up");
  const time = form.getByLabel("Meeting time (ET)");
  await expect(time).toBeVisible();
  await form.getByLabel("Note with the change").fill("Booked a discovery meeting");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form.getByRole("alert")).toHaveText("Enter the meeting time (US Eastern).");

  const day = addDays(easternDate(new Date()), 5);
  await time.fill(`${day}T14:30`);
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Meeting booked with a note.`);
  await expect(form).toHaveCount(0);

  await expect(panel.locator("[data-follow-up-track]")).toHaveText("Meeting booked");
  await expect(panel.locator('[data-follow-up-meeting="set"]')).toContainText("Meeting:");
  await expect(panel.locator('[data-follow-up-meeting="set"]')).toContainText("2:30 PM ET");
  const steps = panel.getByRole("list", { name: "Meeting booked follow-up steps" });
  await expect(steps.locator("[data-follow-up-step]")).toHaveCount(3);
  const open = steps.locator('[data-follow-up-step="open"]');
  await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Invite and email within 15 min");
  await expect(open).toContainText("Due next");
  await expect(open).toContainText("PKT");
  await expect(open.getByRole("button", { name: "Email from template" })).toBeVisible();
  // Not drafted by AI: the step has no AI line.
  await expect(open.locator("[data-follow-up-ai-draft]")).toHaveCount(0);
  const upcoming = steps.locator('[data-follow-up-step="upcoming"]');
  await expect(upcoming.locator("[data-follow-up-step-name]")).toHaveText(["Email to confirm, the day before", "Call, then email the link, the morning of"]);
  await expect(upcoming.locator("[data-follow-up-when]")).toHaveText([
    `The day before the meeting, ${formatShortDate(addDays(day, -1))}`,
    `The morning of the meeting, ${formatShortDate(day)}`,
  ]);
  await expect(steps.locator("[data-follow-up-end]")).toContainText("held by Hunza");
  await expect(page.locator("[data-lead-tasks] [data-task-title]", { hasText: "Meeting booked: Invite and email within 15 min" })).toBeVisible();
  await expect(
    page.getByRole("list", { name: "Timeline" }).getByRole("listitem").filter({ hasText: "CRM (automatic): Meeting booked follow-up started. The meeting is" }),
  ).toHaveCount(1);
  await expectNoHorizontalOverflow(page);
});

test("Missed meeting starts its five steps; Email from template on “Email new times” opens its filled template", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const lead = await repOnRecord(page, testInfo, "missed");
  const panel = page.getByRole("region", { name: "Follow-up", exact: true });

  const form = await openNoteForm(page, () => page.getByRole("button", { name: "Change status with a note" }).click({ timeout: 2_000 }));
  await form.getByLabel("New status").selectOption("missed_meeting");
  await expect(form.locator("[data-follow-up-hint]")).toContainText("starts the Missed meeting follow-up");
  await form.getByLabel("Note with the change").fill("Didn't join the meeting");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form).toHaveCount(0);

  await expect(panel.locator("[data-follow-up-track]")).toHaveText("Missed meeting");
  const steps = panel.getByRole("list", { name: "Missed meeting follow-up steps" });
  await expect(steps.locator("[data-follow-up-step]")).toHaveCount(5);
  await expect(steps.locator('[data-follow-up-step="open"] [data-follow-up-step-name]')).toHaveText("Call after 5 min");
  await expect(steps.locator('[data-follow-up-step="upcoming"] [data-follow-up-step-name]')).toHaveText([
    "Email new times after 15 min",
    "Call the next day",
    "Day 3 email",
    "Day 7 final call",
  ]);
  const today = easternDate(new Date());
  await expect(steps.locator('[data-follow-up-step="upcoming"] [data-follow-up-when]')).toHaveText([
    "15 minutes after it was logged",
    `Day 2, ${formatShortDate(addDays(today, 1))}`,
    `Day 3, ${formatShortDate(addDays(today, 2))}`,
    `Day 7, ${formatShortDate(addDays(today, 6))}`,
  ]);
  await expect(steps.locator("[data-follow-up-end]")).toContainText("Nurture");
  await expectNoHorizontalOverflow(page);

  // The call after 5 minutes isn't answered: the email with new times is due.
  await logWithNote(page, "no_answer", "Rang out");
  const open = steps.locator('[data-follow-up-step="open"]');
  await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Email new times after 15 min");
  await expect(steps.locator('[data-follow-up-step="done"] [data-follow-up-step-name]')).toHaveText("Call after 5 min");
  await expect(open.locator("[data-follow-up-ai-draft]")).toHaveCount(0);

  await openComposeWith(page, open.getByRole("button", { name: "Email from template" }));
  const compose = composer(page);
  await expect(compose.locator("[data-email-step-title]")).toHaveText("Missed meeting: Email new times after 15 min");
  await expect(compose.locator("[data-email-complete-step]")).toBeChecked();
  await expect(compose.getByLabel("Subject")).toHaveValue("Finding a new time for our meeting");
  const message = compose.getByLabel("Message");
  await expect(message).toHaveValue(/^Hi Test,/);
  await expect(message).toHaveValue(new RegExp(lead.name));
  await expect(message).toHaveValue(/Sorry we missed each other for our meeting\./);
  // Unit 5.2: signed ProperlyPR with the company phone (company-phone.setup.ts), so nothing is left to replace.
  await expect(message).toHaveValue(/\nProperlyPR\n\(609\) 555-0142$/);
  await expect(compose.locator("[data-email-placeholders]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await compose.getByRole("button", { name: /^Close the / }).click();
  const confirm = compose.getByRole("group", { name: /^Discard this / });
  if (await confirm.isVisible()) await confirm.getByRole("button", { name: "Discard" }).click();
  await expect(composer(page)).toHaveCount(0);
  // Nothing was sent: the step is still the one due.
  await expect(open.locator("[data-follow-up-step-name]")).toHaveText("Email new times after 15 min");
});
