import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * The lead record (unit 1.6), on a phone and on a desktop (done rule 3:
 * every new form is checked for sideways scrolling on both projects):
 *
 * - editing the working fields (next step, due date, agreed time, work tab)
 *   from the slide-over and from the organization record, with a timeline
 *   entry and a live update on another open screen;
 * - a status change with a note, saved as one timeline entry (slide-over and
 *   the board's Move to);
 * - "Mark do not call" with its confirmation, and Undo keeping the flag;
 * - the Interested leads list's columns, slide-over, record and download.
 *
 * Each test makes its own leads through the test-only fixtures route. Names
 * end in letters only (until unit 1.8 the list search treated any three
 * digits as a phone).
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 10): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `Leadrec ${label} ${testInfo.project.name} ${letters()}`;
}

async function createLead(
  page: Page,
  body: { name: string; status?: string; repEmail?: string; dueToday?: boolean; agreedTodayAt?: string },
): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok(), `fixture ${body.name}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

async function markDocument(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __noReload?: boolean }).__noReload = true;
  });
}

async function expectNotReloaded(page: Page) {
  expect(
    await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true),
    "the page was reloaded",
  ).toBe(true);
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

test("the slide-over edits the working fields, writes the timeline, and an open record updates without reloading", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Work") });

  // Someone else has the organization record open.
  const other = await browser.newContext();
  try {
    const record = await other.newPage();
    await signInAsAdmin(record);
    await record.goto(`/organizations/${lead.organizationId}`);
    await expect(record.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await waitForLive(record);
    await markDocument(record);

    await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
    await page.getByRole("button", { name: lead.name, exact: true }).click();
    const sheet = page.getByRole("dialog", { name: lead.name });
    const work = sheet.getByRole("region", { name: "Work", exact: true });
    await expect(work).toContainText("First call");

    await work.getByRole("button", { name: "Edit work details" }).click();
    const form = sheet.getByRole("form", { name: "Edit work details" });
    await expect(form.getByLabel("Next step")).toHaveValue("First call");
    await expect(form.getByLabel("Work tab")).toHaveValue("Cold Call Sequence");
    await expectNoHorizontalOverflow(page);

    await form.getByLabel("Next step").fill("Send the case studies");
    await form.getByLabel("Due date", { exact: true }).fill("2026-12-22");
    await form.getByLabel("Agreed time (ET)").fill("2026-12-22T14:30");
    await form.getByLabel("Work tab").fill("Warm leads");
    await form.getByRole("button", { name: "Save work details" }).click();

    await expect(toasts(page)).toContainText(`Saved the work details of ${lead.name}.`);
    await expect(form).toHaveCount(0);
    await expect(work.locator('[data-work="next-step"]')).toHaveText("Send the case studies");
    await expect(work.locator('[data-work="due"]')).toContainText("Dec 22");
    await expect(work.locator('[data-work="agreed"] [data-zone-time="lead"]')).toHaveText("Dec 22, 2:30 PM ET");
    await expect(work).toContainText("Warm leads");
    await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText(
      "Edited next step, due date, agreed time and work tab.",
    );
    await expectNoHorizontalOverflow(page);

    // The other person's record follows without a reload.
    const otherWork = record.getByRole("region", { name: "Status and work" });
    await expect(otherWork.locator('[data-work="next-step"]')).toHaveText("Send the case studies");
    await expect(otherWork.locator('[data-work="agreed"] [data-zone-time="lead"]')).toHaveText("Dec 22, 2:30 PM ET");
    await expect(record.getByRole("list", { name: "Timeline" })).toContainText("Edited next step");
    await expectNotReloaded(record);

    // Saved: the same values after a reload.
    await page.reload();
    const reopened = page.getByRole("dialog", { name: lead.name }).getByRole("region", { name: "Work", exact: true });
    await expect(reopened.locator('[data-work="next-step"]')).toHaveText("Send the case studies");
    await expect(reopened.locator('[data-work="agreed"] [data-zone-time="lead"]')).toHaveText("Dec 22, 2:30 PM ET");
  } finally {
    await other.close();
  }
});

test("the record page edits and clears the working fields; a rep gets the form on their own and unassigned leads", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Recwork"), agreedTodayAt: "15:30" });
  await page.goto(`/organizations/${lead.organizationId}`);
  const work = page.getByRole("region", { name: "Status and work" });
  await expect(work.locator('[data-work="agreed"]')).toContainText("3:30 PM ET");

  await work.getByRole("button", { name: "Edit work details" }).click();
  const form = page.getByRole("form", { name: "Edit work details" });
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Clear due date" }).click();
  await form.getByRole("button", { name: "Clear agreed time" }).click();
  await form.getByLabel("Next step").fill("Book the meeting");
  await form.getByRole("button", { name: "Save work details" }).click();
  await expect(toasts(page)).toContainText(`Saved the work details of ${lead.name}.`);
  await expect(work).toContainText("No due date");
  await expect(work).toContainText("None agreed");
  await expect(work.locator('[data-work="next-step"]')).toHaveText("Book the meeting");
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("Due date: none. Agreed time: none.");

  // Cancel leaves everything as it was.
  await work.getByRole("button", { name: "Edit work details" }).click();
  await form.getByLabel("Next step").fill("Something else");
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(work.locator('[data-work="next-step"]')).toHaveText("Book the meeting");

  // Reps: their own lead and an unassigned one both have the form and "Mark
  // do not call" (unit 1.6, user decision 2026-12-19).
  const rep = await browser.newContext();
  try {
    const repPage = await rep.newPage();
    await signInAs(repPage, "sehar@properlypr.com");
    await expect(repPage).toHaveURL(/\/today$/);
    const mine = await createLead(repPage, { name: uniqueName(testInfo, "Repmine"), repEmail: "sehar@properlypr.com" });
    const open = await createLead(repPage, { name: uniqueName(testInfo, "Repopen") });

    await repPage.goto(`/organizations/${mine.organizationId}`);
    await expect(repPage.getByRole("button", { name: "Edit work details" })).toBeVisible();
    await expect(repPage.getByRole("button", { name: "Mark do not call" })).toBeVisible();

    await repPage.goto(`/organizations/${open.organizationId}`);
    await expect(repPage.getByRole("heading", { level: 1, name: open.name })).toBeVisible();
    await expect(repPage.getByRole("combobox", { name: "Status" })).toBeEnabled();
    await expect(repPage.getByRole("button", { name: "Change status with a note" })).toBeVisible();
    await expect(repPage.getByRole("button", { name: "Mark do not call" })).toBeVisible();
    await waitForLive(repPage);
    const repWork = repPage.getByRole("region", { name: "Status and work" });
    await repWork.getByRole("button", { name: "Edit work details" }).click();
    const repForm = repPage.getByRole("form", { name: "Edit work details" });
    await repForm.getByLabel("Next step").fill("Ask for the director");
    await repForm.getByRole("button", { name: "Save work details" }).click();
    await expect(toasts(repPage)).toContainText(`Saved the work details of ${open.name}.`);
    await expect(repWork.locator('[data-work="next-step"]')).toHaveText("Ask for the director");
    // Saving doesn't take the lead.
    await expect(repWork).toContainText("Unassigned");
    await expectNoHorizontalOverflow(repPage);
  } finally {
    await rep.close();
  }
});

test("Assign to me: a rep takes an unassigned lead from the slide-over and the record; another rep's screen drops it", async ({
  browser,
}, testInfo) => {
  const seharContext = await browser.newContext();
  const emanContext = await browser.newContext();
  try {
    const sehar = await seharContext.newPage();
    await signInAs(sehar, "sehar@properlypr.com");
    await expect(sehar).toHaveURL(/\/today$/);
    const fromSheet = await createLead(sehar, { name: uniqueName(testInfo, "Claimsheet") });
    const fromRecord = await createLead(sehar, { name: uniqueName(testInfo, "Claimrecord") });

    // Another rep has the first one's list open: it is unassigned, so they see
    // it too. (A rep of this test's own: the test sign-in renames whoever signs
    // in, and other tests pick the seeded reps by name.)
    const watcherEmail = `claimwatch${testInfo.project.name}@properlypr.com`;
    const made = await sehar.request.post("/api/test/users", { data: { email: watcherEmail, role: "rep", status: "approved" } });
    expect(made.ok()).toBe(true);
    const eman = await emanContext.newPage();
    await signInAs(eman, watcherEmail);
    await expect(eman).toHaveURL(/\/today$/);
    await eman.goto(`/organizations?q=${encodeURIComponent(fromSheet.name)}`);
    await expect(eman.locator(`[data-lead-row="${fromSheet.leadId}"]`)).toBeVisible();
    await waitForLive(eman);
    await markDocument(eman);

    // From the slide-over.
    await sehar.goto(`/organizations?q=${encodeURIComponent(fromSheet.name)}`);
    await waitForLive(sehar);
    await sehar.getByRole("button", { name: fromSheet.name, exact: true }).click();
    const sheet = sehar.getByRole("dialog", { name: fromSheet.name });
    const work = sheet.getByRole("region", { name: "Work", exact: true });
    await expect(work).toContainText("Unassigned");
    await expectNoHorizontalOverflow(sehar);
    await work.getByRole("button", { name: "Assign to me" }).click();
    await expect(toasts(sehar)).toContainText(`${fromSheet.name} is now yours.`);
    await expect(work.getByRole("button", { name: "Assign to me" })).toHaveCount(0);
    // The test sign-in names a person after their address, so "sehar" here.
    await expect(work).toContainText(/Rep\s*sehar/i);
    await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText(/Assigned to sehar/i);
    await expect(sehar.locator(`[data-lead-row="${fromSheet.leadId}"]`)).toContainText(/sehar/i);

    // Eman's open list drops it without a reload.
    await expect(eman.locator(`[data-lead-row="${fromSheet.leadId}"]`)).toHaveCount(0);
    await expectNotReloaded(eman);

    // From the record page.
    await sehar.goto(`/organizations/${fromRecord.organizationId}`);
    const record = sehar.getByRole("region", { name: "Status and work" });
    await waitForLive(sehar);
    await record.getByRole("button", { name: "Assign to me" }).click();
    await expect(toasts(sehar)).toContainText(`${fromRecord.name} is now yours.`);
    await expect(record).toContainText(/Rep\s*sehar/i);
    await expect(record.getByRole("button", { name: "Assign to me" })).toHaveCount(0);
    await expect(sehar.getByRole("list", { name: "Timeline" })).toContainText(/Assigned to sehar/i);
    await expectNoHorizontalOverflow(sehar);

    // Now hers: the other rep can't open it.
    await eman.goto(`/organizations/${fromRecord.organizationId}`);
    await expect(eman.getByRole("heading", { level: 1, name: "Organization not found" })).toBeVisible();
  } finally {
    await seharContext.close();
    await emanContext.close();
  }
});

test("a status change with a note is one timeline entry", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Withnote") });
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });

  await sheet.getByRole("button", { name: "Change status with a note" }).click();
  const form = sheet.getByRole("form", { name: "Change status with a note" });
  await expectNoHorizontalOverflow(page);
  // The current status isn't offered.
  await expect(form.getByLabel("New status").locator('option[value="new"]')).toHaveCount(0);
  // No note yet: the button says it saves the status (unit 3.7e: the note is optional).
  await form.getByRole("button", { name: "Save status", exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText("Choose the new status.");

  const note = `Wants a proposal by Friday ${letters(6)}`;
  await form.getByLabel("New status").selectOption("interested");
  await form.getByLabel("Note with the change").fill(note);
  await form.getByRole("button", { name: "Save status and note" }).click();

  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Interested with a note.`);
  await expect(form).toHaveCount(0);
  await expect(sheet.getByRole("combobox", { name: "Status" })).toHaveValue("interested");
  const entries = sheet.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  const change = entries.filter({ hasText: note });
  await expect(change).toHaveCount(1);
  await expect(change).toContainText(/moved it from New to\s*Interested/);
  await expect(entries.filter({ hasText: "added a note" })).toHaveCount(0);

  // The table row behind the sheet already shows the new status.
  await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="status"]`)).toHaveText("Interested");
});

test("Move to on the board saves the status with a note", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Boardnote") });
  await page.goto(`/organizations?view=board&q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: `Move ${lead.name} to another status` }).click();
  const dialog = page.getByRole("dialog", { name: `Move ${lead.name}` });
  await expectNoHorizontalOverflow(page);
  const note = `Meeting on Tuesday ${letters(6)}`;
  await dialog.getByLabel("Note with the change (optional)").fill(note);
  await dialog.getByRole("button", { name: "Meeting booked" }).click();
  await expect(toasts(page)).toContainText(`Moved ${lead.name} to Meeting booked with a note.`);
  await expect(page.locator(`section[data-column="meeting_booked"] [data-lead-card="${lead.leadId}"]`)).toBeAttached();

  await page.goto(`/organizations/${lead.organizationId}`);
  const change = page.getByRole("list", { name: "Timeline" }).getByRole("listitem").filter({ hasText: note });
  await expect(change).toHaveCount(1);
  await expect(change).toContainText(/moved it from New to\s*Meeting booked/);
});

test("Mark do not call asks first, flags the lead, and Undo keeps the flag", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Markdnc"), status: "voicemail" });
  await page.goto(`/organizations/${lead.organizationId}`);
  const status = page.getByRole("combobox", { name: "Status" });
  await expect(status).toHaveValue("voicemail");
  await expect(page.locator("[data-click-to-call]")).toHaveCount(1);

  // Cancel changes nothing.
  await page.getByRole("button", { name: "Mark do not call" }).click();
  const confirm = page.getByRole("group", { name: `Mark ${lead.name} do not call?` });
  await expect(confirm).toContainText("won't call, text, email or export it to JustCall");
  await expectNoHorizontalOverflow(page);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(status).toHaveValue("voicemail");
  await expect(page.getByRole("note", { name: "Do not call" })).toHaveCount(0);

  await page.getByRole("button", { name: "Mark do not call" }).click();
  await confirm.getByLabel("Reason (optional)").fill("Asked us never to call again");
  await confirm.getByRole("button", { name: "Mark do not call" }).click();

  await expect(toasts(page)).toContainText(`Marked ${lead.name} do not call.`);
  await expect(status).toHaveValue("do_not_call");
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(page.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call], [data-email-compose]')).toHaveCount(0);
  const entry = page.getByRole("list", { name: "Timeline" }).getByRole("listitem").filter({ hasText: "Asked us never to call again" });
  await expect(entry).toContainText(/moved it from Voicemail to\s*Do not call/);
  await expectNoHorizontalOverflow(page);

  // Undo puts the status back; the lead stays do-not-call.
  await toasts(page).getByRole("button", { name: "Undo" }).click();
  await expect(toasts(page)).toContainText(`Moved ${lead.name} back to Voicemail. It stays do-not-call.`);
  await expect(status).toHaveValue("voicemail");
  await expect(page.getByRole("note", { name: "Do not call" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Status and work" })).toContainText("Yes, never contact them");
  await expect(page.locator('a[href^="tel:"], a[href^="mailto:"], [data-click-to-call], [data-email-compose]')).toHaveCount(0);

  // And it is left out of Download CSV.
  const download = await page.request.get(`/api/leads/export?q=${encodeURIComponent(lead.name)}`);
  expect(download.headers()["x-left-out-do-not-call"]).toBe("1");
  expect(await download.text()).not.toContain(lead.name);
});

test("Interested leads lists next step, due date and agreed time, opens the lead and the record, and downloads the list", async ({
  page,
  browser,
  isMobile,
}, testInfo) => {
  await signInAsAdmin(page);
  const prefix = uniqueName(testInfo, "Interested");
  const interested = await createLead(page, { name: `${prefix} warm`, status: "interested", agreedTodayAt: "15:30" });
  const meeting = await createLead(page, { name: `${prefix} meeting`, status: "meeting_booked", dueToday: false });
  const cold = await createLead(page, { name: `${prefix} cold`, status: "voicemail" });
  const theirs = await createLead(page, { name: `${prefix} theirs`, status: "interested", repEmail: "eman@properlypr.com" });
  // All four warm outcomes are on the list (user decision 2026-12-19, unit 1.7).
  const moreInfo = await createLead(page, { name: `${prefix} moreinfo`, status: "requested_more_info" });
  const emailAsked = await createLead(page, { name: `${prefix} emailasked`, status: "email_requested" });
  const notInterested = await createLead(page, { name: `${prefix} nope`, status: "not_interested" });

  await page.goto(`/interested?q=${encodeURIComponent(prefix)}`);
  const row = page.locator(`[data-lead-row="${interested.leadId}"]`);
  await expect(row).toBeVisible();
  await expect(page.locator(`[data-lead-row="${meeting.leadId}"]`)).toBeVisible();
  await expect(page.locator(`[data-lead-row="${theirs.leadId}"]`)).toBeVisible();
  await expect(page.locator(`[data-lead-row="${moreInfo.leadId}"]`)).toBeVisible();
  await expect(page.locator(`[data-lead-row="${emailAsked.leadId}"]`)).toBeVisible();
  await expect(page.locator(`[data-lead-row="${cold.leadId}"]`)).toHaveCount(0);
  await expect(page.locator(`[data-lead-row="${notInterested.leadId}"]`)).toHaveCount(0);
  await expect(row.locator('[data-cell="next-step"]')).toContainText("First call");
  await expect(row.locator('[data-cell="due"]')).toContainText("Today");
  await expect(row.locator('[data-cell="agreed"]')).toContainText("3:30 PM ET");
  await expect(page.locator(`[data-lead-row="${meeting.leadId}"] [data-cell="due"]`)).toContainText("No due date");
  await expect(page.locator(`[data-lead-row="${meeting.leadId}"] [data-cell="agreed"]`)).toContainText("No agreed time");
  await expectNoHorizontalOverflow(page);

  if (!isMobile) {
    // Sort by agreed time: the one with a time comes first.
    await page.getByRole("button", { name: "Agreed time", exact: true }).click();
    await expect(page).toHaveURL(/sort=agreed/);
    await expect(page.locator("[data-lead-row]").first()).toHaveAttribute("data-lead-row", interested.leadId);
  }

  // Download CSV holds the list's statuses only.
  const href = await page.locator("[data-download-csv]").getAttribute("href");
  const statusParam = new URL(href!, "http://x").searchParams.get("status")?.split(",") ?? [];
  // Unit 3.7a-1 adds Callback requested and Missed meeting to the list.
  expect(statusParam.sort()).toEqual([
    "callback_requested",
    "email_requested",
    "interested",
    "meeting_booked",
    "missed_meeting",
    "requested_more_info",
  ]);
  const csv = await (await page.request.get(href!)).text();
  expect(csv).toContain(interested.name);
  expect(csv).toContain(meeting.name);
  expect(csv).toContain(moreInfo.name);
  expect(csv).toContain(emailAsked.name);
  expect(csv).not.toContain(cold.name);
  expect(csv).not.toContain(notInterested.name);

  // The slide-over and the full record.
  await row.getByRole("button", { name: interested.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: interested.name });
  await expect(sheet.getByRole("combobox", { name: "Status" })).toHaveValue("interested");
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();
  await page.getByRole("link", { name: `Full record of ${interested.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/organizations/${interested.organizationId}$`));

  // A rep sees their own and unassigned interested leads, not another rep's.
  const rep = await browser.newContext();
  try {
    const repPage = await rep.newPage();
    await signInAs(repPage, "sehar@properlypr.com");
    await expect(repPage).toHaveURL(/\/today$/);
    await repPage.goto(`/interested?q=${encodeURIComponent(prefix)}`);
    await expect(repPage.locator(`[data-lead-row="${interested.leadId}"]`)).toBeVisible();
    await expect(repPage.locator(`[data-lead-row="${theirs.leadId}"]`)).toHaveCount(0);
    await expectNoHorizontalOverflow(repPage);
  } finally {
    await rep.close();
  }
});
