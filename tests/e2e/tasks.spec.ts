import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { formatPkt, formatPktInSentence } from "../../src/lib/tasks";
import { formatTimeIn, KARACHI, zoneInstant } from "../../src/lib/time";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Tasks and reminders, part 1 (unit 3.1a, done rules docs/done/tasks.md), on
 * a phone and on a desktop. The browser is in Karachi (where the reps are),
 * so "PKT" in the form is also the browser's own zone:
 *
 * - rule 1 and 2: a task is added from "New task" with its due time entered
 *   in PKT (rule 7), shown in PKT and in the lead's time, completed, and the
 *   timeline names who completed it;
 * - rule 1: another rep sees an admin's task on an unassigned lead but can't
 *   complete, edit or delete it, and can edit and delete their own;
 * - rule 3: "Also add a task" under the note form and "Call back" on a
 *   JustCall row each take one click and leave the lead's status alone;
 * - rule 4: marking the lead do not call cancels its open Call back task with
 *   a timeline line, and the Custom task left open offers no call or email;
 * - all-features rule 3: no sideways scrolling anywhere on the way.
 */

test.use({ timezoneId: KARACHI });

const CHICAGO = "America/Chicago";

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Tasks ${label} ${testInfo.project.name} ${letters()}`;
}

async function createLead(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function createRep(page: Page, email: string) {
  const response = await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } });
  expect(response.ok()).toBe(true);
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

function tasksRegion(scope: Page | Locator) {
  return scope.getByRole("region", { name: "Tasks", exact: true });
}

function timeline(scope: Page | Locator) {
  return scope.getByRole("list", { name: "Timeline" });
}

async function newRepPage(browser: Browser, email: string) {
  const context = await browser.newContext({ timezoneId: KARACHI });
  const page = await context.newPage();
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);
  return { context, page };
}

test("a task is added with its due time in PKT, completed, and the timeline says who completed it", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const overdueAt = new Date(Date.now() - 2 * 3_600_000);
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Create"),
    address: "500 Main St, Houston, TX 77002",
    tasks: [{ type: "follow_up", dueAt: overdueAt.toISOString(), ownerEmail: E2E_ADMIN_EMAIL }],
  });
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  const tasks = tasksRegion(page);

  // The fixture's task is overdue: red, with the word.
  const overdue = tasks.getByRole("list", { name: "Open tasks" }).getByRole("listitem").filter({ hasText: "Follow up" });
  await expect(overdue).toHaveAttribute("data-overdue", "true");
  await expect(overdue.locator("[data-task-overdue]")).toHaveText("Overdue");
  await expect(overdue.locator('[data-zone-time="pkt"]')).toHaveText(formatPkt(overdueAt));

  // "New task" in the header opens the form with the defaults: Call back, tomorrow 10:00 AM PKT.
  await page.locator("[data-new-task]").click();
  const form = tasks.getByRole("form", { name: "New task" });
  await expect(form.getByLabel("Task", { exact: true })).toHaveValue("call_back");
  await expect(form.getByLabel("Due (PKT)")).toHaveValue(/T10:00$/);
  await expect(form).toContainText("Enter it in Pakistan time (PKT), wherever you are.");
  await expect(form.getByRole("group", { name: "Quick due times" }).getByRole("button")).toHaveText([
    "In 1 hour",
    "Tomorrow 10 AM",
    "In 3 days",
    "Next week",
  ]);
  await expectNoHorizontalOverflow(page);

  // Rule 7: typed in PKT, previewed in PKT and in the lead's own time (Houston: CT).
  const due = zoneInstant(KARACHI, "2027-01-15", 21, 0);
  await form.getByLabel("Due (PKT)").fill("2027-01-15T21:00");
  const preview = form.locator("[data-task-due-preview]");
  await expect(preview.locator('[data-zone-time="pkt"]')).toHaveText("Jan 15, 2027, 9:00 PM PKT");
  await expect(preview.locator('[data-zone-time="lead"]')).toHaveText(`${formatTimeIn(due, CHICAGO)} CT for the lead`);
  await form.getByLabel("Note (optional)").fill("Ask about the board meeting");
  await form.getByRole("button", { name: "Save task" }).click();
  await expect(toasts(page)).toContainText(`Added the task Call back to ${lead.name}.`);
  await expect(form).toHaveCount(0);

  // Soonest first: the overdue one, then the new one.
  const open = tasks.getByRole("list", { name: "Open tasks" }).getByRole("listitem");
  await expect(open.locator("[data-task-title]")).toHaveText(["Follow up", "Call back"]);
  const added = open.filter({ hasText: "Call back" });
  await expect(added.locator('[data-zone-time="pkt"]')).toHaveText("Jan 15, 2027, 9:00 PM PKT");
  await expect(added.locator('[data-zone-time="lead"]')).toHaveText("10:00 AM CT for the lead");
  await expect(added).toContainText("Ask about the board meeting");
  await expect(added.locator("[data-task-overdue]")).toHaveCount(0);
  await expect(timeline(page)).toContainText(`Task added by`);

  // Complete it: it moves under "Show completed", and the timeline names who and when.
  await added.getByRole("button", { name: "Complete" }).click();
  await expect(toasts(page)).toContainText("Completed: Call back.");
  await expect(open).toHaveCount(1);
  const completed = tasks.locator("[data-completed-tasks]");
  await expect(completed.locator("summary")).toHaveText("Show completed (1)");
  await completed.locator("summary").click();
  await expect(completed.locator('[data-task-status="done"] [data-task-outcome]')).toContainText(/Completed by .+, .+ PKT/);
  const entry = timeline(page).getByRole("listitem").filter({ hasText: "Task completed by" });
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText(`Call back (due ${formatPktInSentence(due)})`);
  await expectNoHorizontalOverflow(page);

  // The status didn't move.
  await expect(page.getByRole("region", { name: "Status and work" }).getByRole("combobox", { name: "Status" })).toHaveValue("new");
});

test("another rep sees an admin's task but can only complete, edit or delete their own", async ({ page, browser }, testInfo) => {
  await signInAsAdmin(page);
  const repEmail = `taskrep${testInfo.project.name}@properlypr.com`;
  await createRep(page, repEmail);
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Perms"),
    tasks: [
      { type: "custom", title: "Admin's own check", dueAt: new Date(Date.now() + 86_400_000).toISOString(), ownerEmail: E2E_ADMIN_EMAIL },
      { type: "send_info", dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), ownerEmail: repEmail },
    ],
  });

  const rep = await newRepPage(browser, repEmail);
  try {
    await rep.page.goto(`/organizations/${lead.organizationId}`);
    await expect(rep.page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    const open = tasksRegion(rep.page).getByRole("list", { name: "Open tasks" }).getByRole("listitem");
    await expect(open).toHaveCount(2);

    // Rule 1: the admin's task is visible, with no way to act on it.
    const theirs = open.filter({ hasText: "Admin's own check" });
    await expect(theirs).toBeVisible();
    await expect(theirs.getByRole("button")).toHaveCount(0);

    // Their own: Edit works and the timeline says so.
    const mine = open.filter({ hasText: "Send info" });
    await mine.getByRole("button", { name: "Edit" }).click();
    const form = tasksRegion(rep.page).getByRole("form", { name: "Edit task" });
    // A rep can't give a task to someone else.
    await expect(form.getByLabel("For")).toHaveCount(0);
    await form.getByLabel("Due (PKT)").fill("2027-02-01T15:30");
    await expectNoHorizontalOverflow(rep.page);
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(toasts(rep.page)).toContainText("Saved the task Send info.");
    await expect(mine.locator('[data-zone-time="pkt"]')).toHaveText("Feb 1, 2027, 3:30 PM PKT");
    await expect(timeline(rep.page).getByRole("listitem").filter({ hasText: "Task edited by" })).toContainText(
      "Send info (due Feb 1, 2027 at 3:30 PM PKT)",
    );

    // And Delete, after a confirmation.
    await mine.getByRole("button", { name: "Delete" }).click();
    const confirm = rep.page.getByRole("group", { name: "Delete this task?" });
    await expect(confirm).toBeVisible();
    await expectNoHorizontalOverflow(rep.page);
    await confirm.getByRole("button", { name: "Delete task" }).click();
    await expect(toasts(rep.page)).toContainText("Deleted the task Send info.");
    await expect(open).toHaveCount(1);
    await expect(timeline(rep.page).getByRole("listitem").filter({ hasText: "Task deleted by" })).toContainText("Send info");
  } finally {
    await rep.context.close();
  }

  // The admin can act on any task, including the rep's (here: their own, still open).
  await page.goto(`/organizations/${lead.organizationId}`);
  const adminOpen = tasksRegion(page).getByRole("list", { name: "Open tasks" }).getByRole("listitem");
  await expect(adminOpen).toHaveCount(1);
  await expect(adminOpen.getByRole("button", { name: "Complete" })).toBeVisible();

  // A task whose owner's account was removed: "For" says so, and an admin can take it.
  const orphaned = await createLead(page, {
    name: uniqueName(testInfo, "Orphan"),
    tasks: [{ type: "follow_up", dueAt: new Date(Date.now() + 86_400_000).toISOString() }],
  });
  await page.goto(`/organizations/${orphaned.organizationId}`);
  const orphanTask = tasksRegion(page).getByRole("list", { name: "Open tasks" }).getByRole("listitem");
  await expect(orphanTask).toContainText("For nobody (account removed)");
  await orphanTask.getByRole("button", { name: "Edit" }).click();
  const edit = tasksRegion(page).getByRole("form", { name: "Edit task" });
  const owner = edit.getByLabel("For", { exact: true });
  await expect(owner.locator("option:checked")).toHaveText("Nobody (account removed)");
  await owner.selectOption({ label: await owner.locator("option", { hasText: "(you)" }).innerText() });
  await expectNoHorizontalOverflow(page);
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(toasts(page)).toContainText("Saved the task Follow up.");
  await expect(orphanTask).not.toContainText("account removed");
});

test("one click adds a task with a note, or from a JustCall row, and the status stays", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Oneclick"),
    status: "voicemail",
    justcallNote: "Call ended: voicemail left",
  });
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });
  const tasks = tasksRegion(sheet);
  await expect(tasks.locator("[data-no-open-tasks]")).toHaveText("No open tasks.");

  // The note form: "Also add a task" is closed until clicked, then filled with the defaults.
  const noteForm = sheet.locator("[data-note-form]");
  await expect(noteForm.locator('[data-also-task="form"]')).toHaveCount(0);
  await noteForm.getByLabel("Add a note").fill("Left a voicemail, try again tomorrow");
  await noteForm.getByRole("button", { name: "Also add a task" }).click();
  const also = noteForm.locator('[data-also-task="form"]');
  await expect(also.getByLabel("Task", { exact: true })).toHaveValue("call_back");
  await expect(also.getByLabel("Due (PKT)")).toHaveValue(/T10:00$/);
  await expect(also.locator('[data-task-due-preview] [data-zone-time="pkt"]')).toContainText("10:00 AM PKT");
  await expectNoHorizontalOverflow(page);
  await noteForm.getByRole("button", { name: "Add note and task" }).click();
  await expect(toasts(page)).toContainText(`Added a note and a task to ${lead.name}.`);

  await expect(tasks.getByRole("list", { name: "Open tasks" }).locator("[data-task-title]")).toHaveText(["Call back"]);
  await expect(timeline(sheet).getByRole("listitem").filter({ hasText: "Left a voicemail, try again tomorrow" })).toHaveCount(1);
  await expect(timeline(sheet).getByRole("listitem").filter({ hasText: "Task added by" })).toHaveCount(1);
  await expect(sheet.getByRole("combobox", { name: "Status" })).toHaveValue("voicemail");

  // "Call back" on JustCall's row: one click, one more task.
  const callRow = timeline(sheet).getByRole("listitem").filter({ hasText: "Call ended: voicemail left" });
  await callRow.getByRole("button", { name: "Call back" }).click();
  await expect(toasts(page)).toContainText(/Added a Call back task, due .+ PKT\. Change it under Tasks\./);
  await expect(tasks.getByRole("list", { name: "Open tasks" }).getByRole("listitem")).toHaveCount(2);
  await expect(sheet.getByRole("combobox", { name: "Status" })).toHaveValue("voicemail");
  await expectNoHorizontalOverflow(page);
});

test("marking a lead do not call cancels its Call back task, and the Custom task left offers no call or email", async ({
  page,
}, testInfo) => {
  await signInAsAdmin(page);
  const soon = new Date(Date.now() + 86_400_000).toISOString();
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Dnc"),
    status: "voicemail",
    tasks: [
      { type: "call_back", dueAt: soon, ownerEmail: E2E_ADMIN_EMAIL },
      { type: "custom", title: "Send the thank-you card", dueAt: soon, ownerEmail: E2E_ADMIN_EMAIL },
    ],
  });
  await page.goto(`/organizations/${lead.organizationId}`);
  const tasks = tasksRegion(page);
  const open = tasks.getByRole("list", { name: "Open tasks" }).getByRole("listitem");
  await expect(open).toHaveCount(2);
  await expect(tasks.locator("[data-task-blocked]")).toHaveCount(0);

  await page.getByRole("button", { name: "Mark do not call" }).click();
  const confirm = page.getByRole("group", { name: `Mark ${lead.name} do not call?` });
  await confirm.getByRole("button", { name: "Mark do not call" }).click();
  await expect(toasts(page)).toContainText(`Marked ${lead.name} do not call.`);

  // Rule 4: the Call back task is cancelled, with one timeline line.
  await expect(open).toHaveCount(1);
  await expect(open.locator("[data-task-title]")).toHaveText("Send the thank-you card");
  const closed = tasks.locator("[data-completed-tasks]");
  await expect(closed.locator("summary")).toHaveText("Show completed (1)");
  await closed.locator("summary").click();
  await expect(closed.locator('[data-task-status="cancelled"] [data-task-outcome]')).toContainText("Cancelled: the lead is do not call");
  await expect(timeline(page).getByRole("listitem").filter({ hasText: "Cancelled 1 open task: the lead is do not call" })).toHaveCount(1);

  // The Custom task is shown but offers no call or email; it can still be completed.
  const custom = open.first();
  await expect(custom.locator("[data-task-blocked]")).toHaveText("Do not call: no call or email from this task.");
  await expect(custom.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call], [data-email-compose]')).toHaveCount(0);
  await expect(custom.getByRole("button", { name: "Complete" })).toBeVisible();

  // A new task on a do-not-call lead can only be Custom.
  await page.locator("[data-new-task]").click();
  const form = tasks.getByRole("form", { name: "New task" });
  await expect(form.getByLabel("Task", { exact: true }).locator("option")).toHaveText(["Custom"]);
  await expect(form).toContainText("Do not call: only a Custom task can be added to this lead.");
  await expectNoHorizontalOverflow(page);
});
