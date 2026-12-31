import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";
import { chooseStatus, pickStatus, statusSelect } from "./helpers/status";

/**
 * Unit 3.7e (done rules docs/done/follow-up.md 1a and 1b), on a phone and on a
 * desktop, nothing scrolling sideways:
 *
 * - picking a status in the Status select on the slide-over or the record
 *   opens "Change status with a note" with that status chosen and changes
 *   nothing until Save; Cancel leaves the status and the select as they were;
 * - Save with no note changes the status, writes the timeline row and starts
 *   the follow-up (Nurture, No answer, Meeting booked, which asks for its time);
 * - the board's Move to with no note and a list's bulk change open no box and
 *   start, replace or stop the follow-up the same way.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  // Lower case: the users route stores emails lower-cased and the fixtures route looks them up as given.
  const email = `fsl.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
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

const FOLLOW_UP_CHANGED = "The follow-up changed, so there is no Undo: log the right outcome to correct it.";

test("the slide-over's Status select opens the note box with that status; Cancel changes nothing; Save with no note starts Nurture", async ({
  page,
}, testInfo) => {
  const repEmail = await newRep(page, testInfo, "sheet");
  const lead = await createLead(page, { name: `Status log sheet ${testInfo.project.name} ${letters()}`, repEmail });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await waitForLive(page);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });
  await expect(statusSelect(sheet)).toHaveValue("new");

  // The pick opens the box with Nurture chosen; the lead is still New and nothing was saved.
  const form = await pickStatus(sheet, "nurture");
  await expect(form.locator("[data-follow-up-hint]")).toContainText("starts Nurture");
  await expect(form.getByLabel("Note with the change (optional)")).toHaveValue("");
  await expect(form.getByRole("button", { name: "Save status", exact: true })).toBeVisible();
  await expect(statusSelect(sheet)).toHaveValue("new");
  await expect(statusSelect(sheet)).toBeDisabled();
  await expect(form.getByLabel("New status")).toBeFocused();
  await expect(toasts(page)).not.toContainText(`Moved ${lead.name}`);
  const timeline = sheet.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  await expect(timeline.filter({ hasText: /moved it from/ })).toHaveCount(0);
  await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="status"]`)).toHaveText("New");
  await expectNoHorizontalOverflow(page);
  if (testInfo.project.name === "phone") {
    // On a phone the slide-over fills the screen, the box inside it.
    const box = await sheet.boundingBox();
    const viewport = page.viewportSize()!;
    expect(box!.width).toBeGreaterThanOrEqual(viewport.width - 1);
  }

  // Cancel: the box goes, the select shows New again and has the focus back.
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toHaveCount(0);
  await expect(statusSelect(sheet)).toHaveValue("new");
  await expect(statusSelect(sheet)).toBeEnabled();
  await expect(statusSelect(sheet)).toBeFocused();
  await expect(timeline.filter({ hasText: /moved it from/ })).toHaveCount(0);

  // Picked again and saved with no note: the status, its row and the Nurture follow-up.
  await chooseStatus(sheet, "nurture");
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Nurture.`);
  await expect(toasts(page)).toContainText(FOLLOW_UP_CHANGED);
  await expect(toasts(page).getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect(statusSelect(sheet)).toHaveValue("nurture");
  await expect(timeline.filter({ hasText: /moved it from New to\s*Nurture/ })).toHaveCount(1);
  await expect(timeline.filter({ hasText: "CRM (automatic): Nurture follow-up started." })).toHaveCount(1);
  const panel = sheet.getByRole("region", { name: "Follow-up", exact: true });
  await expect(panel.locator("[data-follow-up-track]")).toHaveText("Nurture");
  await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="status"]`)).toHaveText("Nurture");
  await expectNoHorizontalOverflow(page);

  // Saved on the server: it is still Nurture after a reload.
  await page.reload();
  await expect(statusSelect(page.getByRole("dialog", { name: lead.name }))).toHaveValue("nurture");
});

test("on the record: No answer with no note starts its follow-up; Meeting booked asks for the meeting time and replaces it", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const repEmail = await newRep(page, testInfo, "record");
  const lead = await createLead(page, { name: `Status log record ${testInfo.project.name} ${letters()}`, repEmail });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await waitForLive(page);
  const timeline = page.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  const panel = page.getByRole("region", { name: "Follow-up", exact: true });

  await chooseStatus(page, "no_answer");
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to No answer.`);
  await expect(toasts(page)).toContainText(FOLLOW_UP_CHANGED);
  await expect(timeline.filter({ hasText: "CRM (automatic): No answer follow-up started." })).toHaveCount(1);
  await expect(page.locator("[data-lead-tasks] [data-task-title]", { hasText: "No answer: Day 3 call, new time of day" })).toBeVisible();
  await expect(panel.locator("[data-follow-up-track]")).toHaveText("No answer");

  // Meeting booked keeps asking for its time in the box.
  const form = await pickStatus(page, "meeting_booked");
  const time = form.getByLabel("Meeting time (ET)");
  await expect(time).toBeVisible();
  await form.getByRole("button", { name: "Save status", exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText("Enter the meeting time (US Eastern).");
  await expect(statusSelect(page)).toHaveValue("no_answer");
  const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  await time.fill(`${day}T14:30`);
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Save status", exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Meeting booked.`);
  await expect(statusSelect(page)).toHaveValue("meeting_booked");
  await expect(timeline.filter({ hasText: "No answer follow-up replaced by the Meeting booked follow-up." })).toHaveCount(1);
  await expect(panel.locator("[data-follow-up-track]")).toHaveText("Meeting booked");
  await expect(page.locator("[data-lead-tasks] [data-task-title]", { hasText: "Meeting booked: Invite and email within 15 min" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("the board's Move to with no note and a list's bulk change start and replace follow-ups without a box; Interested stops them", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const repEmail = await newRep(page, testInfo, "bulk");
  const prefix = `Status log bulk ${testInfo.project.name} ${letters()}`;
  const first = await createLead(page, { name: `${prefix} one`, repEmail });
  const second = await createLead(page, { name: `${prefix} two`, repEmail });
  await signInAsAdmin(page);

  // Move to on the board, no note: no box, the status saves and Email requested starts.
  await page.goto(`/organizations?view=board&q=${encodeURIComponent(first.name)}`);
  await waitForLive(page);
  await page.getByRole("button", { name: `Move ${first.name} to another status` }).click();
  const dialog = page.getByRole("dialog", { name: `Move ${first.name}` });
  await dialog.getByRole("button", { name: "Email requested" }).click();
  await expect(toasts(page)).toContainText(`Moved ${first.name} to Email requested.`);
  await expect(toasts(page)).toContainText(FOLLOW_UP_CHANGED);
  await expect(page.getByRole("form", { name: "Change status with a note" })).toHaveCount(0);
  await expect(page.locator(`section[data-column="email_requested"] [data-lead-card="${first.leadId}"]`)).toBeAttached();

  // A bulk change on the list: both to Nurture, which replaces the first one's track and starts the second's.
  // (Not No answer: a missed call on an email step leaves that step as it is, rule 1, with or without a note.)
  await page.goto(`/organizations?q=${encodeURIComponent(prefix)}`);
  await waitForLive(page);
  await page.getByRole("checkbox", { name: `Select ${first.name}` }).check();
  await page.getByRole("checkbox", { name: `Select ${second.name}` }).check();
  await page.locator("#bulk-status").selectOption("nurture");
  await expectNoHorizontalOverflow(page);
  await page.getByRole("button", { name: "Change status", exact: true }).click();
  await expect(toasts(page)).toContainText("Moved 2 of 2 leads to Nurture.");
  await expect(page.getByRole("form", { name: "Change status with a note" })).toHaveCount(0);

  const timeline = page.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  const track = page.getByRole("region", { name: "Follow-up", exact: true }).locator("[data-follow-up-track]");
  await page.goto(`/organizations/${first.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: first.name })).toBeVisible();
  await expect(timeline.filter({ hasText: "Email requested follow-up replaced by the Nurture follow-up." })).toHaveCount(1);
  await expect(track).toHaveText("Nurture");

  await page.goto(`/organizations/${second.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: second.name })).toBeVisible();
  await expect(timeline.filter({ hasText: "CRM (automatic): Nurture follow-up started." })).toHaveCount(1);
  await expect(track).toHaveText("Nurture");

  // Interested in bulk stops both.
  await page.goto(`/organizations?q=${encodeURIComponent(prefix)}`);
  await waitForLive(page);
  await page.getByRole("checkbox", { name: `Select ${first.name}` }).check();
  await page.getByRole("checkbox", { name: `Select ${second.name}` }).check();
  await page.locator("#bulk-status").selectOption("interested");
  await page.getByRole("button", { name: "Change status", exact: true }).click();
  await expect(toasts(page)).toContainText("Moved 2 of 2 leads to Interested.");
  await page.goto(`/organizations/${second.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: second.name })).toBeVisible();
  await expect(timeline.filter({ hasText: "Nurture follow-up stopped: the lead is now Interested." })).toHaveCount(1);
  await expect(page.locator('[data-lead-follow-up="ended"]')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
