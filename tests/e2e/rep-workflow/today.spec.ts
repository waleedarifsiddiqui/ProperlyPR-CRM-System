import { expect, test, type Locator, type Page } from "@playwright/test";
import { resetClock, setClock } from "../helpers/clock";
import { admin, fixture, KARACHI, person, sessionFor } from "./helpers";

/**
 * Phase 8, section 1 (done rules docs/done/rep-workflow-fixes.md 1, "Fix
 * Today first | A rep must see every overdue obligation"): the browser half
 * of checks 1A-1D. The counting rules, time and refresh are also checked
 * against the loaders in tests/unit/today-overdue.test.ts.
 *
 * Run alone (fresh database, no mock data, one test at a time, the server's
 * clock frozen at the Working rules' January 1, 2027, 11:50 AM ET unless a
 * test moves it):
 *   node scripts/e2e-rep-workflow.mjs tests/e2e/rep-workflow/today.spec.ts
 *
 * Everyone is fictional; every time is an instant, written in UTC with its
 * Eastern time beside it (January is EST, UTC-5).
 */

test.describe.configure({ mode: "serial" });

const NOW = "2027-01-01T16:50:00.000Z"; // Jan 1, 2027, 11:50 AM ET
const DEC_31_MIDNIGHT = "2026-12-31T05:00:00.000Z"; // Dec 31, 2026, 12:00 AM ET

test.afterEach(async ({ request }) => {
  await request.post("/api/test/faults", { data: { name: "today-work", on: false } });
  await request.post("/api/test/clock", { data: { now: null } });
});

const header = (page: Page) => page.locator("[data-tour='today-header']");
const followUpCount = (page: Page) => page.locator("[data-today-overdue-followups]");
const taskCount = (page: Page) => page.locator("[data-today-overdue-tasks]");
const overdueTasks = (page: Page) => page.locator("[data-today-section='overdue_tasks'] [data-task-id]");
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: false });

async function expectCounts(page: Page, followUps: number, tasks: number) {
  if (followUps === 0 && tasks === 0) {
    await expect(header(page).locator("[data-today-nothing-overdue]")).toContainText("Nothing overdue");
    await expect(followUpCount(page)).toHaveCount(0);
    await expect(taskCount(page)).toHaveCount(0);
    return;
  }
  await expect(followUpCount(page)).toHaveText(`${followUps} overdue follow-up${followUps === 1 ? "" : "s"}`);
  await expect(taskCount(page)).toHaveText(`${tasks} overdue task${tasks === 1 ? "" : "s"}`);
  await expect(header(page)).not.toContainText("Nothing overdue");
}

/** Runs `act` and waits until the server action it starts has answered, so a reload after it reads the saved state. */
async function saved(page: Page, act: () => Promise<void>) {
  const answered = page.waitForResponse((r) => r.request().method() === "POST" && Boolean(r.request().headers()["next-action"]));
  await act();
  await (await answered).finished();
}

async function idsOf(rows: Locator, attribute: string): Promise<string[]> {
  return (await rows.evaluateAll((els, a) => els.map((e) => e.getAttribute(a) ?? ""), attribute)).sort();
}

test("1A — rep walkthrough: one overdue manual task, no overdue sales work", async ({ browser, request }) => {
  const repA = await person(request, "wf1.rep.a@properlypr.com", "Alex Rivera", "rep", { callsPerDayGoal: 40 });
  const lead = await fixture(request, {
    name: "Harbor Lights Arts Council",
    status: "interested",
    dueToday: false,
    repEmail: repA.email,
    tasks: [{ type: "custom", title: "Send the signed board letter", dueAt: DEC_31_MIDNIGHT, ownerEmail: repA.email }],
  });
  const [taskId] = lead.taskIds;
  const { context, page } = await sessionFor(browser, repA.email, { at: NOW });

  // 1366 × 768, Today → Mine: 0 overdue follow-ups and 1 overdue task; "Nothing overdue" nowhere.
  expect(page.viewportSize()).toEqual({ width: 1366, height: 768 });
  await expectCounts(page, 0, 1);
  await expect(page.locator("[data-today-overdue]").first()).toHaveAttribute("data-today-overdue", "1"); // the sidebar badge agrees
  // The overdue action is above team goals (the goals block), and visible without scrolling.
  const row = page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${taskId}']`);
  const complete = row.getByRole("button", { name: "Complete" });
  await expect(complete).toBeInViewport();
  const goals = page.locator("[data-tour='today-pace']");
  await expect(goals).toBeVisible();
  const rowBox = (await row.boundingBox())!;
  const goalsBox = (await goals.boundingBox())!;
  expect(rowBox.y + rowBox.height, "the overdue task ends above the goals block").toBeLessThan(goalsBox.y);
  await shot(page, "1A-today-mine-1366x768");

  // Click the task count: exactly that task, with its ID and due time.
  await taskCount(page).click();
  await expect(page.locator("[data-today-overdue-view='tasks']")).toContainText("Showing only the 1 overdue task.");
  expect(await idsOf(overdueTasks(page), "data-task-id")).toEqual([taskId]);
  await expect(row.locator("[data-zone-time='et']")).toHaveText("Dec 31, 2026, 12:00 AM ET");
  await expect(row).toContainText("Send the signed board letter");
  await shot(page, "1A-task-count-drilldown");

  // Refresh: still there, and still showing only the overdue task (the drill-down is in the address).
  await expect(page).toHaveURL(/[?&]overdue=tasks(&|$)/);
  await page.reload();
  await expectCounts(page, 0, 1);
  await expect(page.locator("[data-today-overdue-view='tasks']")).toContainText("Showing only the 1 overdue task.");
  await page.getByRole("button", { name: "Show all work" }).click();
  await expect(page).not.toHaveURL(/overdue=/);
  await expect(page.locator("[data-today-overdue-view]")).toHaveCount(0);

  // Complete it, reload: the all-clear state, persisted.
  await saved(page, () => row.getByRole("button", { name: "Complete" }).click());
  await expectCounts(page, 0, 0);
  await page.reload();
  await expectCounts(page, 0, 0);
  await expect(page.locator(`[data-task-id='${taskId}']`)).toHaveCount(0);
  expect(await (await page.request.get("/api/today/overdue")).json()).toEqual({ overdue: 0, followUps: 0, tasks: 0 });
  await shot(page, "1A-all-clear-after-complete");

  // Repeat with rescheduling into the future (Jan 3, 2027, 10:00 AM ET).
  const again = await fixture(request, {
    name: "Harbor Lights Youth Orchestra",
    status: "interested",
    dueToday: false,
    repEmail: repA.email,
    tasks: [{ type: "custom", title: "Return the grant form", dueAt: DEC_31_MIDNIGHT, ownerEmail: repA.email }],
  });
  const [laterId] = again.taskIds;
  await page.reload();
  await expectCounts(page, 0, 1);
  const lateRow = page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${laterId}']`);
  await lateRow.getByRole("button", { name: "Reschedule Return the grant form" }).click();
  await lateRow.locator("[data-reschedule-date]").fill("2027-01-03");
  await lateRow.locator("[data-reschedule-time]").fill("10:00");
  await saved(page, () => lateRow.locator("[data-reschedule-save]").click());
  await expectCounts(page, 0, 0);
  await page.reload();
  await expectCounts(page, 0, 0);
  const moved = page.locator(`[data-today-tasks] [data-task-id='${laterId}']`);
  await expect(moved.locator("[data-zone-time='et']")).toHaveText("Jan 3, 2027, 10:00 AM ET");
  await expect(moved).not.toHaveAttribute("data-overdue", "true");
  await shot(page, "1A-all-clear-after-reschedule");
  await resetClock(page);
  await context.close();
});

test("1B — scope and counts: Mine, Everyone, row IDs, Overview's four, no leakage", async ({ browser, request }) => {
  const repA = await person(request, "wf1.rep.a@properlypr.com", "Alex Rivera", "rep", { callsPerDayGoal: 40 });
  const repB = await person(request, "wf1.rep.b@properlypr.com", "Blair Chen", "rep");
  await admin(request);

  // A's original task, still open.
  const aLead = await fixture(request, {
    name: "Cedar Point Food Pantry",
    status: "interested",
    dueToday: false,
    repEmail: repA.email,
    tasks: [{ type: "custom", title: "Mail the volunteer packet", dueAt: DEC_31_MIDNIGHT, ownerEmail: repA.email }],
  });
  const aTask = aLead.taskIds[0];
  // B: one missed callback (11:00 AM ET), one missed meeting (10:30 AM ET), two late emails (the email
  // request due 10:00 AM ET and the pending invite due 11:15 AM ET), one future meeting (3:00 PM ET, the
  // invite's), and four later manual tasks.
  const callback = await fixture(request, {
    name: "Bluebird Literacy Project",
    status: "callback_requested",
    dueToday: false,
    repEmail: repB.email,
    agreedAt: "2027-01-01T16:00:00.000Z",
    followUp: { kind: "callback", step: 0, dueAt: "2027-01-01T16:00:00.000Z" },
  });
  const missedMeeting = await fixture(request, {
    name: "Riverside Tenants Union",
    status: "meeting_booked",
    dueToday: false,
    repEmail: repB.email,
    agreedAt: "2027-01-01T15:30:00.000Z",
  });
  const email = await fixture(request, {
    name: "Maple Street Clinic Fund",
    status: "email_requested",
    dueToday: false,
    repEmail: repB.email,
    followUp: { kind: "email", step: 0, dueAt: "2027-01-01T15:00:00.000Z" },
  });
  const invite = await fixture(request, {
    name: "Lakeshore Animal Rescue",
    status: "meeting_booked",
    dueToday: false,
    repEmail: repB.email,
    agreedAt: "2027-01-01T20:00:00.000Z",
    followUp: { kind: "meeting", step: 0, dueAt: "2027-01-01T16:15:00.000Z" },
  });
  const later = await fixture(request, {
    name: "Northgate Community Garden",
    status: "interested",
    dueToday: false,
    repEmail: repB.email,
    tasks: ["2027-01-02T15:00:00.000Z", "2027-01-03T15:00:00.000Z", "2027-01-04T15:00:00.000Z", "2027-01-05T15:00:00.000Z"].map((dueAt, i) => ({
      type: "custom",
      title: `Garden follow-up ${i + 1}`,
      dueAt,
      ownerEmail: repB.email,
    })),
  });

  const expectedFollowUps = [
    `task:${callback.stepTaskId}`,
    `meeting:${missedMeeting.leadId}`,
    `task:${email.stepTaskId}`,
    `task:${invite.stepTaskId}`,
  ].sort();

  // Rep A, Mine: 0 and 1; none of B's work. Asking for Everyone gets Mine (a rep has no Everyone view).
  const a = await sessionFor(browser, repA.email, { at: NOW });
  await expectCounts(a.page, 0, 1);
  expect(await idsOf(a.page.locator("[data-today-section='overdue_tasks'] [data-task-id]"), "data-task-id")).toEqual([aTask]);
  await a.page.goto("/today?tasks=everyone");
  await expectCounts(a.page, 0, 1);
  await expect(a.page.locator("[data-today-scope]")).toHaveCount(0);
  for (const f of [callback, missedMeeting, email, invite, later]) await expect(a.page.locator(`[data-lead-row='${f.leadId}']`)).toHaveCount(0);
  for (const id of later.taskIds) await expect(a.page.locator(`[data-task-id='${id}']`)).toHaveCount(0);
  await shot(a.page, "1B-rep-a-mine");

  // Rep B, Mine: their own 4 and 0; none of A's.
  const b = await sessionFor(browser, repB.email, { at: NOW });
  await expectCounts(b.page, 4, 0);
  await expect(b.page.locator(`[data-task-id='${aTask}']`)).toHaveCount(0);
  await expect(b.page.locator(`[data-lead-row='${aLead.leadId}']`)).toHaveCount(0);
  expect(await idsOf(b.page.locator("[data-today-row][data-overdue='true']"), "data-today-row")).toEqual(expectedFollowUps);
  await shot(b.page, "1B-rep-b-mine");

  // The admin's Everyone view: 4 overdue follow-ups, 1 overdue task, 1 callback and 2 meetings (missed or upcoming).
  const m = await sessionFor(browser, "e2e.admin@properlypr.com", { at: NOW, path: "/today?tasks=everyone" });
  await expectCounts(m.page, 4, 1);
  await expect(m.page.locator("[data-today-agreed] [data-today-callbacks]")).toHaveText("1 callback");
  await expect(m.page.locator("[data-today-agreed] [data-today-meetings]")).toHaveText("2 meetings");
  await shot(m.page, "1B-everyone");

  // Each count against its row IDs.
  await followUpCount(m.page).click();
  await expect(m.page.locator("[data-today-overdue-view='follow-ups']")).toContainText("Showing only the 4 overdue follow-ups");
  expect(await idsOf(m.page.locator("[data-today-row]"), "data-today-row")).toEqual(expectedFollowUps);
  // The pending invite counts once (its row, not its meeting too: the 3 PM meeting is upcoming, not overdue).
  await expect(m.page.locator(`[data-today-row='task:${invite.stepTaskId}']`)).toHaveCount(1);
  await expect(m.page.locator(`[data-today-row='meeting:${invite.leadId}']`)).toHaveCount(0);
  await shot(m.page, "1B-everyone-follow-ups");
  await taskCount(m.page).click();
  expect(await idsOf(overdueTasks(m.page), "data-task-id")).toEqual([aTask]);
  await m.page.getByRole("button", { name: "Show all work" }).click();
  await m.page.locator("[data-today-agreed] [data-today-callbacks]").click();
  expect(await idsOf(m.page.locator("[data-today-section='missed'] [data-today-row], [data-today-section='upcoming'] [data-today-row]"), "data-today-row")).toEqual([
    `task:${callback.stepTaskId}`,
  ]);
  await m.page.locator("[data-today-agreed] [data-today-meetings]").click();
  expect(await idsOf(m.page.locator("[data-today-section='missed'] [data-today-row], [data-today-section='upcoming'] [data-today-row]"), "data-today-row")).toEqual(
    [`meeting:${missedMeeting.leadId}`, `meeting:${invite.leadId}`].sort(),
  );
  // Later manual tasks are B's, not overdue: in Later and other tasks, not counted.
  await m.page.locator("[data-today-agreed] [data-today-meetings]").click();
  for (const id of later.taskIds) await expect(m.page.locator(`[data-today-tasks] [data-task-id='${id}']`)).toHaveCount(1);

  // The switch itself: Mine (the admin owns none of this work) and back to Everyone; counts and rows change together.
  const scope = m.page.locator("[data-today-scope]");
  await scope.getByRole("link", { name: "Mine" }).click();
  await expect(m.page.locator("[data-today-work]")).toHaveAttribute("data-today-work", "mine");
  await expectCounts(m.page, 0, 0);
  await expect(m.page.locator("[data-today-row][data-overdue='true']")).toHaveCount(0);
  await expect(overdueTasks(m.page)).toHaveCount(0);
  await scope.getByRole("link", { name: "Everyone" }).click();
  await expect(m.page.locator("[data-today-work]")).toHaveAttribute("data-today-work", "everyone");
  await expectCounts(m.page, 4, 1);
  expect(await idsOf(m.page.locator("[data-today-row][data-overdue='true']"), "data-today-row")).toEqual(expectedFollowUps);
  expect(await idsOf(overdueTasks(m.page), "data-task-id")).toEqual([aTask]);

  // Overview's team overdue steps: 4, and its link opens exactly those four rows.
  await m.page.goto("/overview");
  const teamOverdue = m.page.locator("tr[data-row='team'] td").first().locator("a");
  await expect(teamOverdue).toHaveAttribute("data-follow-up-number", "4");
  await teamOverdue.click();
  await expect(m.page).toHaveURL(/\/today\?tasks=everyone&overdue=follow-ups/);
  await expect(m.page.locator("[data-today-overdue-view='follow-ups']")).toBeVisible();
  expect(await idsOf(m.page.locator("[data-today-row]"), "data-today-row")).toEqual(expectedFollowUps);
  await shot(m.page, "1B-overview-link");

  for (const s of [a, b, m]) {
    await resetClock(s.page);
    await s.context.close();
  }
});

test("1C — time: one second before, at and after a deadline; across Eastern midnight in Asia/Karachi", async ({ browser, request }) => {
  test.setTimeout(150_000); // several clock crossings, some waiting on the page's own timers
  const rep = await person(request, "wf1.rep.c@properlypr.com", "Casey Moreno");
  // A callback and a manual task, both due at 12:00:00 PM ET on Jan 1 (17:00:00Z).
  const cb = await fixture(request, {
    name: "Pinecrest Historical Society",
    status: "callback_requested",
    dueToday: false,
    repEmail: rep.email,
    agreedAt: "2027-01-01T17:00:00.000Z",
    followUp: { kind: "callback", step: 0, dueAt: "2027-01-01T17:00:00.000Z" },
  });
  const manual = await fixture(request, {
    name: "Pinecrest Library Friends",
    status: "interested",
    dueToday: false,
    repEmail: rep.email,
    tasks: [{ type: "custom", title: "Confirm the book drive", dueAt: "2027-01-01T17:00:00.000Z", ownerEmail: rep.email }],
  });
  const { context, page } = await sessionFor(browser, rep.email, { at: "2027-01-01T16:59:59.000Z" });
  const cbRow = page.locator(`[data-today-row='task:${cb.stepTaskId}']`);
  const taskRow = page.locator(`[data-task-id='${manual.taskIds[0]}']`);

  // 11:59:59 AM: upcoming, nothing late.
  await expectCounts(page, 0, 0);
  await expect(page.locator(`[data-today-section='upcoming'] [data-today-row='task:${cb.stepTaskId}']`)).toBeVisible();
  // 12:00:00 PM exactly: still not late (late is strictly after the deadline).
  await setClock(page, "2027-01-01T17:00:00.000Z");
  await page.reload();
  await expectCounts(page, 0, 0);
  await expect(cbRow).not.toHaveAttribute("data-overdue", "true");
  await expect(taskRow).not.toHaveAttribute("data-overdue", "true");
  // 12:00:01 PM: both late, counted, and moved to the overdue places.
  await setClock(page, "2027-01-01T17:00:01.000Z");
  await page.reload();
  await expectCounts(page, 1, 1);
  await expect(page.locator(`[data-today-section='missed'] [data-today-row='task:${cb.stepTaskId}']`)).toHaveAttribute("data-overdue", "true");
  await expect(page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${manual.taskIds[0]}']`)).toBeVisible();
  await shot(page, "1C-after-deadline");

  // The same crossing without a reload: rows and counts move together when the clock passes the deadline.
  await setClock(page, "2027-01-01T16:59:59.000Z");
  await page.reload();
  await expectCounts(page, 0, 0);
  await setClock(page, "2027-01-01T17:00:01.000Z");
  await expect(followUpCount(page)).toHaveText("1 overdue follow-up", { timeout: 20_000 });
  await expect(taskCount(page)).toHaveText("1 overdue task");
  await expect(page.locator(`[data-today-section='missed'] [data-today-row='task:${cb.stepTaskId}']`)).toBeVisible();
  await expect(page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${manual.taskIds[0]}']`)).toBeVisible();
  await resetClock(page);
  await context.close();

  // Across Eastern midnight (Jan 2, 12:00 AM ET = 05:00Z = 10:00 AM in Karachi), on a device in Asia/Karachi.
  const night = await person(request, "wf1.rep.d@properlypr.com", "Dana Okafor");
  const lateCb = await fixture(request, {
    name: "Willow Creek Senior Center",
    status: "callback_requested",
    dueToday: false,
    repEmail: night.email,
    agreedAt: "2027-01-02T05:00:00.000Z",
    followUp: { kind: "callback", step: 0, dueAt: "2027-01-02T05:00:00.000Z" },
  });
  const lateTask = await fixture(request, {
    name: "Willow Creek Food Bank",
    status: "interested",
    dueToday: false,
    repEmail: night.email,
    tasks: [{ type: "custom", title: "Send the pickup schedule", dueAt: "2027-01-02T05:00:00.000Z", ownerEmail: night.email }],
  });
  const k = await sessionFor(browser, night.email, { at: "2027-01-02T04:59:59.000Z", timezoneId: KARACHI });
  // The device says Jan 2 (9:59 AM in Karachi); the sales day is still Friday, Jan 1 in New York.
  expect(await k.page.evaluate(() => new Date().toString())).toContain("Jan 02 2027 09:59:59");
  await expect(header(k.page)).toContainText("Friday, January 1.");
  await expectCounts(k.page, 0, 0);
  // Due at the next Eastern midnight: tomorrow's work, not on today's list yet, listed under later tasks in ET.
  await expect(k.page.locator(`[data-today-row='task:${lateCb.stepTaskId}']`)).toHaveCount(0);
  const tomorrow = k.page.locator(`[data-today-tasks] [data-task-id='${lateCb.stepTaskId}']`);
  await expect(tomorrow.locator("[data-zone-time='et']")).toHaveText("Jan 2, 2027, 12:00 AM ET");
  await expect(tomorrow).not.toHaveAttribute("data-overdue", "true");
  await setClock(k.page, "2027-01-02T05:00:00.000Z");
  await k.page.reload();
  await expectCounts(k.page, 0, 0);
  await expect(header(k.page)).toContainText("Saturday, January 2.");
  await setClock(k.page, "2027-01-02T05:00:01.000Z");
  await k.page.reload();
  await expectCounts(k.page, 1, 1);
  await expect(k.page.locator(`[data-today-section='missed'] [data-today-row='task:${lateCb.stepTaskId}']`)).toBeVisible();
  await expect(k.page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${lateTask.taskIds[0]}']`)).toBeVisible();
  await shot(k.page, "1C-karachi-after-eastern-midnight");
  await resetClock(k.page);
  await k.context.close();

  // The same midnight with Today left open (no reload): the page moves to the new day by itself, and the callback
  // due at midnight is a missed agreed time (an overdue follow-up), never an overdue task, at any moment.
  const open = await sessionFor(browser, night.email, { at: "2027-01-02T04:59:58.000Z", timezoneId: KARACHI });
  await expect(header(open.page)).toContainText("Friday, January 1.");
  await expectCounts(open.page, 0, 0);
  const stepAsTask = open.page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${lateCb.stepTaskId}']`);
  // Hold the page's request for the new day, to see the moment between midnight and its arrival.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const isRefresh = (headers: Record<string, string>) => Boolean(headers["rsc"]) && !headers["next-router-prefetch"];
  await open.page.route(
    (url) => url.pathname === "/today",
    async (route) => {
      if (isRefresh(route.request().headers())) await held;
      await route.continue();
    },
  );
  const asked = open.page.waitForRequest((r) => new URL(r.url()).pathname === "/today" && isRefresh(r.headers()), { timeout: 30_000 });
  await setClock(open.page, "2027-01-02T05:00:01.000Z");
  await asked;
  // Past midnight, before the new day's work arrives: the page stays at its day's end; nothing turns into a task.
  await expect(header(open.page)).toContainText("Friday, January 1.");
  await expectCounts(open.page, 0, 0);
  await expect(stepAsTask).toHaveCount(0);
  release();
  await expect(header(open.page)).toContainText("Saturday, January 2.", { timeout: 30_000 });
  await expectCounts(open.page, 1, 1);
  await expect(open.page.locator(`[data-today-section='missed'] [data-today-row='task:${lateCb.stepTaskId}']`)).toBeVisible();
  await expect(stepAsTask).toHaveCount(0);
  await expect(open.page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${lateTask.taskIds[0]}']`)).toBeVisible();
  expect(await (await open.page.request.get("/api/today/overdue")).json()).toEqual({ overdue: 2, followUps: 1, tasks: 1 });
  await shot(open.page, "1C-karachi-midnight-without-reload");
  await resetClock(open.page);
  await open.context.close();

  // A device clock ahead of the server's at midnight: Today asks for the new day once, then waits (30 seconds)
  // before asking again, instead of asking over and over while the server still answers with the old day.
  const fast = await sessionFor(browser, night.email, { at: "2027-01-02T04:59:50.000Z", timezoneId: KARACHI });
  const refreshes: string[] = [];
  fast.page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/today" && isRefresh(r.headers())) refreshes.push(r.url());
  });
  await fast.page.clock.setFixedTime(new Date("2027-01-02T05:00:05.000Z")); // the browser only
  await expect.poll(() => refreshes.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await fast.page.waitForTimeout(8_000);
  expect(refreshes.length, "one request for the new day, not a loop").toBe(1);
  await expect(header(fast.page)).toContainText("Friday, January 1.");
  await resetClock(fast.page);
  await fast.context.close();
});

test("1C — refresh: an item completed in another session leaves Today's rows and counts together; a failed load shows Try again", async ({ browser, request }) => {
  const rep = await person(request, "wf1.rep.e@properlypr.com", "Emery Walsh");
  const lead = await fixture(request, {
    name: "Oak Hollow Arts Camp",
    status: "interested",
    dueToday: false,
    repEmail: rep.email,
    tasks: [
      { type: "custom", title: "Book the camp bus", dueAt: DEC_31_MIDNIGHT, ownerEmail: rep.email },
      { type: "custom", title: "Print the waivers", dueAt: "2026-12-31T14:00:00.000Z", ownerEmail: rep.email },
    ],
  });
  const [bus, waivers] = lead.taskIds;
  const one = await sessionFor(browser, rep.email, { at: NOW });
  const two = await sessionFor(browser, rep.email, { at: NOW });
  await expectCounts(one.page, 0, 2);
  expect(await idsOf(overdueTasks(one.page), "data-task-id")).toEqual([bus, waivers].sort());

  // Session two completes one; session one refreshes by itself (the live stream), rows and counts together.
  await saved(two.page, () => two.page.locator(`[data-task-id='${bus}']`).getByRole("button", { name: "Complete" }).click());
  await expectCounts(two.page, 0, 1);
  await expect(taskCount(one.page)).toHaveText("1 overdue task", { timeout: 20_000 });
  expect(await idsOf(overdueTasks(one.page), "data-task-id")).toEqual([waivers]);
  await expect(one.page.locator("[data-today-work]")).toHaveAttribute("data-today-work", "mine");
  await expect(one.page.locator("[data-today-overdue]").first()).toHaveAttribute("data-today-overdue", "1", { timeout: 20_000 });
  await shot(one.page, "1C-refreshed-after-other-session");

  // A failed load: the failure and Try again, never "Nothing overdue" and no counts.
  await request.post("/api/test/faults", { data: { name: "today-work", on: true } });
  await one.page.reload();
  await expect(one.page.locator("[data-today-error]")).toContainText("Today's work didn't load");
  await expect(one.page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(one.page.getByText("Nothing overdue")).toHaveCount(0);
  await expect(followUpCount(one.page)).toHaveCount(0);
  await shot(one.page, "1C-failed-load");
  await request.post("/api/test/faults", { data: { name: "today-work", on: false } });
  await one.page.getByRole("button", { name: "Try again" }).click();
  await expectCounts(one.page, 0, 1);
  await expect(one.page.locator("[data-today-error]")).toHaveCount(0);

  // A failed background refresh (the live stream's, after a change in the other session): the same failure and
  // Try again, never a stale "Nothing overdue". The change itself is saved (the count after Try again).
  await request.post("/api/test/faults", { data: { name: "today-work", on: true } });
  await saved(two.page, () => two.page.locator(`[data-task-id='${waivers}']`).getByRole("button", { name: "Complete" }).click());
  await expect(one.page.locator("[data-today-error]")).toContainText("Today's work didn't load", { timeout: 20_000 });
  await expect(one.page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(one.page.getByText("Nothing overdue")).toHaveCount(0);
  await expect(followUpCount(one.page)).toHaveCount(0);
  await shot(one.page, "1C-failed-background-refresh");
  await request.post("/api/test/faults", { data: { name: "today-work", on: false } });
  await one.page.getByRole("button", { name: "Try again" }).click();
  await expect(one.page.locator("[data-today-error]")).toHaveCount(0);
  await expectCounts(one.page, 0, 0);

  for (const s of [one, two]) {
    await resetClock(s.page);
    await s.context.close();
  }
});

test("1D — counting rules: a follow-up shown as a task and a sales row counts once; an unrelated task on the lead counts too; more tasks than a page", async ({ browser, request }) => {
  const rep = await person(request, "wf1.rep.f@properlypr.com", "Finley Brooks");
  // One follow-up (the callback's step, an open task and a sales row) and one unrelated manual task, same lead.
  const lead = await fixture(request, {
    name: "Stonebridge Youth Soccer",
    status: "callback_requested",
    dueToday: false,
    repEmail: rep.email,
    agreedAt: "2027-01-01T16:00:00.000Z",
    followUp: { kind: "callback", step: 0, dueAt: "2027-01-01T16:00:00.000Z" },
    tasks: [{ type: "custom", title: "Send the sponsorship deck", dueAt: DEC_31_MIDNIGHT, ownerEmail: rep.email }],
  });
  const stepId = lead.stepTaskId!;
  const manualId = lead.taskIds[0];
  const { context, page } = await sessionFor(browser, rep.email, { at: NOW });
  await expectCounts(page, 1, 1);
  // The step renders once (as the sales row), never again as a task; the manual task renders once.
  await expect(page.locator(`[data-today-row='task:${stepId}']`)).toHaveCount(1);
  await expect(page.locator(`[data-task-id='${stepId}']`)).toHaveCount(0);
  await expect(page.locator(`[data-task-id='${manualId}']`)).toHaveCount(1);
  await shot(page, "1D-one-of-each");

  // Close only the sales step (log Not interested: the callback's track ends, a 90-day nurture starts).
  await saved(page, () => page.locator(`[data-today-row='task:${stepId}']`).locator("[data-outcome='not_interested']").click());
  await expectCounts(page, 0, 1);
  await page.reload();
  await expectCounts(page, 0, 1);
  await expect(page.locator(`[data-today-section='overdue_tasks'] [data-task-id='${manualId}']`)).toBeVisible();
  await expect(page.locator(`[data-today-row='task:${stepId}']`)).toHaveCount(0);
  await shot(page, "1D-sales-step-closed-manual-task-remains");
  await resetClock(page);
  await context.close();

  // More tasks than a page (Today loads 300 later tasks at most): 302 overdue and 3 later ones.
  const big = await person(request, "wf1.rep.g@properlypr.com", "Gray Lindqvist");
  const overdue = Array.from({ length: 302 }, (_, i) => ({
    type: "custom",
    title: `Overdue chore ${String(i + 1).padStart(3, "0")}`,
    dueAt: new Date(Date.parse("2026-12-30T15:00:00.000Z") + i * 60_000).toISOString(),
    ownerEmail: big.email,
  }));
  const laterOnes = [1, 2, 3].map((d) => ({ type: "custom", title: `Later chore ${d}`, dueAt: `2027-01-0${d + 2}T15:00:00.000Z`, ownerEmail: big.email }));
  const many = await fixture(request, { name: "Granite Falls Rotary", status: "interested", dueToday: false, repEmail: big.email, tasks: [...overdue, ...laterOnes] });
  const s = await sessionFor(browser, big.email, { at: NOW });
  await expectCounts(s.page, 0, 302);
  await taskCount(s.page).click();
  expect(await idsOf(overdueTasks(s.page), "data-task-id")).toEqual(many.taskIds.slice(0, 302).sort());
  await s.page.getByRole("button", { name: "Show all work" }).click();
  await expect(s.page.locator("[data-today-tasks] [data-task-id]")).toHaveCount(3);
  await resetClock(s.page);
  await s.context.close();
});
