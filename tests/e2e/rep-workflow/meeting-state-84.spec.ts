import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "../helpers/auth";
import { resetClock, setClock } from "../helpers/clock";
import { devicePage } from "../helpers/shared-mailbox";

/**
 * Unit 8.4, docs/done/rep-workflow-fixes.md section 4 ("Match meeting labels,
 * deadlines and recovery to calendar reality"): the rep walkthroughs in the
 * browser, against the fake Google Calendar (src/app/api/test/google) on the
 * fixed clock (src/lib/clock.ts, tests/e2e/helpers/clock.ts).
 *
 * - 4A: a 3:30 PM ET appointment with no working email and no company
 *   calendar: the same pending slot ("Time agreed · Invite pending") and both
 *   blockers (unit 8.3's one blocker list, `EmailBlockNotice`) on Today, Organizations, Interested Leads, Meetings, Sales inbox
 *   and the lead panel; a permitted address leaves the calendar repair; the
 *   admin reconnects the fake calendar, the rep sends the invite: one event,
 *   one invite, Hunza as host, the rep's credit, Confirmed everywhere after reload.
 * - 4B: logged at 2:30 PM for 2:35 PM: effective due 2:35 PM with the 2:45 PM
 *   policy deadline beside it; dispatch at 2:34 PM sends, at exactly 2:35 PM
 *   and at 2:36 PM nothing can; at 3:27 PM Today and Meetings offer Verify
 *   outcome and Reschedule for the two missed runs, with no stale send and no
 *   automatic no-show.
 *
 * The server's clock and the company calendar are one per server, so these
 * run serially in one desktop project (the phone checks open phone-sized
 * pages of their own): here under tests/e2e/rep-workflow/, which the Phase 8
 * config runs alone (E2E_REP_WORKFLOW=1); on a config without that project,
 * run this spec in its own `playwright test` invocation (docs/test-runs/8.4/README.md). The clock and the calendar are
 * put back at the end.
 */

test.describe.configure({ mode: "serial" });

const HOST = "hunza.k@properlypr.com";
/**
 * Tuesday, January 5, 2027 in US Eastern, as a UTC instant (EST is UTC-5). An explicit override of the default
 * January 1 clock: the rep-workflow specs share one server, and unit 8.1's checks count the whole team's work on
 * January 1's sales day exactly, so this spec's meetings live on a sales day of their own.
 */
const DAY = "2027-01-05";
const et = (h: number, m: number) => new Date(Date.UTC(2027, 0, 5, h + 5, m)).toISOString();

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

/** The first-run tour card (unit 3.35) covers the screen for a new user: turn tours off once. */
async function dismissTour(page: Page) {
  const off = page.locator("[data-tour-off]");
  try {
    await off.waitFor({ state: "visible", timeout: 4_000 });
    await off.click();
    await expect(off).toBeHidden();
  } catch {
    // No tour on this screen.
  }
}

async function go(page: Page, url: string) {
  await page.goto(url);
  await dismissTour(page);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

type Fixture = { leadId: string; organizationId: string; name: string };

const shared: { rep: string; repName: string; a?: Fixture & { email: string } } = { rep: "", repName: "" };

async function newLead(page: Page, label: string): Promise<Fixture> {
  const name = `Calreal ${label} ${letters()}`;
  const response = await page.request.post("/api/test/fixtures", { data: { name, repEmail: shared.rep, email: null, phone: null, status: "interested" } });
  expect(response.ok(), `fixture ${name}`).toBe(true);
  return (await response.json()) as Fixture;
}

function panel(page: Page, lead: Fixture): Locator {
  return page.getByRole("dialog", { name: lead.name });
}

/** Opens the lead panel over `path` (the slide-over, `?lead=`). */
async function openPanel(page: Page, lead: Fixture, path = "/organizations"): Promise<Locator> {
  await go(page, `${path}${path.includes("?") ? "&" : "?"}lead=${lead.leadId}`);
  const sheet = panel(page, lead);
  await expect(sheet.getByRole("heading", { name: lead.name }).first()).toBeVisible();
  return sheet;
}

/** The rep logs Meeting booked at `time` (ET, today) from the panel's outcome buttons, with no email. */
async function logMeetingBooked(page: Page, lead: Fixture, time: string): Promise<Locator> {
  const sheet = await openPanel(page, lead);
  const status = sheet.getByRole("region", { name: "Status" });
  await status.locator('[data-outcome="meeting_booked"]').first().click();
  const details = status.locator('[data-outcome-details="meeting_booked"]');
  await details.locator('input[type="date"]').fill(DAY);
  await details.locator('input[type="time"]').fill(time);
  await details.getByRole("button", { name: "Save Meeting booked" }).click();
  await expect(toasts(page)).toContainText(/pending/i);
  return sheet;
}

async function calendarState(page: Page): Promise<{ events: { id: string; summary: string; status: string; organizer: { email: string }; attendees: { email: string }[] }[]; notices: { kind: string; eventId: string; to: string[] }[] }> {
  const response = await page.request.get(`/api/test/google/test/calendar/state?email=${encodeURIComponent(HOST)}`);
  expect(response.ok()).toBe(true);
  return response.json();
}

async function eventsOf(page: Page, lead: Fixture) {
  const state = await calendarState(page);
  const events = state.events.filter((e) => e.summary.includes(lead.name) && e.status !== "cancelled");
  const ids = new Set(events.map((e) => e.id));
  return { events, invites: state.notices.filter((x) => x.kind === "invite" && ids.has(x.eventId)) };
}

async function adminPage(browser: Browser, iso: string) {
  const side = await devicePage(browser, "desktop");
  await setClock(side.page, iso);
  await signInAs(side.page, E2E_ADMIN_EMAIL);
  await expect(side.page).toHaveURL(/\/today$/);
  await dismissTour(side.page);
  return side;
}

test.beforeAll(async ({ request }, testInfo) => {
  // The desktop project here, the isolated "rep-workflow" project where it exists (E2E_REP_WORKFLOW=1); never the phone one.
  test.skip(testInfo.project.name === "phone", "one server clock and one company calendar: a desktop project only (phone pages are opened inside)");
  shared.rep = `cal84.rep.${letters(6)}@properlypr.com`;
  // The test users route stores no name: the CRM shows the part of the address before @.
  shared.repName = shared.rep.split("@")[0];
  const made = await request.post("/api/test/users", { data: { email: shared.rep, name: shared.repName, role: "rep", status: "approved" } });
  expect(made.ok()).toBe(true);
});

test.afterAll(async ({ browser }, testInfo) => {
  if (testInfo.project.name === "phone") return;
  // Put the company calendar back as the rest of the suite expects it (not connected), and the real clock.
  const admin = await adminPage(browser, new Date().toISOString());
  try {
    await admin.page.goto("/settings");
    const card = admin.page.locator("section[data-calendar-connection]");
    if ((await card.getAttribute("data-calendar-connection")) === "connected") {
      await card.locator("[data-calendar-disconnect]").click();
      await card.getByRole("group", { name: "Disconnect the company calendar?" }).getByRole("button", { name: "Disconnect" }).click();
      await expect(card).toHaveAttribute("data-calendar-connection", "not-connected");
    }
  } finally {
    await resetClock(admin.page);
    await admin.context.close();
  }
});

test("4A: a 3:30 PM slot with no email and no calendar shows the same pending state and both blockers everywhere; repaired and confirmed, it reads Confirmed everywhere", async ({ page, browser }) => {
  test.setTimeout(300_000);
  await setClock(page, et(11, 50));
  const lead = await newLead(page, "4A");
  const email = `dana.${letters()}@example.org`;
  shared.a = { ...lead, email };
  await signInAs(page, shared.rep);
  await expect(page).toHaveURL(/\/today$/);
  await dismissTour(page);

  // The rep agrees a 3:30 PM meeting on the call; there is no working email and the company calendar isn't connected.
  let sheet = await logMeetingBooked(page, lead, "15:30");
  await expect(sheet.getByRole("region", { name: "Status" }).locator('[data-meeting-state-label="invite_pending"]')).toHaveText("Time agreed · Invite pending");
  const card = sheet.locator(`[data-pending-slot="${lead.leadId}"]`);
  await expect(card.locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
  await expect(card.locator('[data-email-blocker="no_email"]')).toBeVisible();
  await expect(card.locator('[data-email-blocker="calendar"]')).toContainText("An admin connects it on Settings");
  await expect(card.locator('[data-meeting-fact="appointment"]')).toContainText("3:30 PM ET");
  await expect(card.locator('[data-meeting-fact="invite-due"]')).toContainText("12:05 PM ET");
  await expect(card.locator("[data-meeting-host]")).toContainText(`Host: Hunza Khan (${HOST}, company calendar) · Booking credit: ${shared.repName}`);
  await page.screenshot({ path: "test-results/meeting-state-84/4a-1-panel-pending.png", fullPage: true });

  // Today: the same state and both blockers on the lead's row.
  await go(page, "/today");
  // The lead has two rows: the invite to send (with 8.3's blocker box) and the meeting at its agreed time; both carry the state.
  const rows = page.locator(`[data-today-row][data-lead-row="${lead.leadId}"]`);
  await expect(rows.first().locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
  const row = rows.filter({ has: page.locator("[data-email-block]") });
  await expect(row).toHaveCount(1);
  await expect(row.locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
  await expect(row.locator('[data-email-blocker="no_email"]')).toBeVisible();
  await expect(row.locator('[data-email-blocker="calendar"]')).toBeVisible();
  await page.screenshot({ path: "test-results/meeting-state-84/4a-2-today-pending.png", fullPage: true });

  // Organizations and Interested Leads: Meeting booked, with the meeting's state beside it.
  for (const path of ["/organizations", "/interested"]) {
    await go(page, `${path}?q=${encodeURIComponent(lead.name)}`);
    const tableRow = page.locator(`tr[data-lead-row="${lead.leadId}"], [data-lead-row="${lead.leadId}"]`).first();
    await expect(tableRow.locator('[data-cell="status"]')).toContainText("Meeting booked");
    await expect(tableRow.locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
  }

  // Meetings: the pending slot with both blockers.
  await go(page, "/meetings");
  const slot = page.locator(`[data-meetings-pending] [data-pending-slot="${lead.leadId}"]`);
  await expect(slot.locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
  await expect(slot.locator('[data-email-blocker="no_email"]')).toBeVisible();
  await expect(slot.locator('[data-email-blocker="calendar"]')).toBeVisible();
  await expect(slot.locator("[data-prepare-invite]")).toHaveCount(0);
  await page.screenshot({ path: "test-results/meeting-state-84/4a-3-meetings-pending.png", fullPage: true });

  // Sales inbox → Emails due: the invitation, its state, the address blocker and the calendar blocker together.
  await go(page, "/sales-inbox?tab=due");
  const due = page.locator(`[data-due-step][data-lead-row="${lead.leadId}"]`);
  await expect(due.locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
  await expect(due.locator('[data-email-blocker="no_email"]')).toContainText("No working email");
  await expect(due.locator('[data-email-blocker="calendar"]')).toBeVisible();

  // On a phone: nothing scrolls sideways on the screens that show it.
  const phone = await devicePage(browser, "phone");
  try {
    await setClock(phone.page, et(11, 50));
    await signInAs(phone.page, shared.rep);
    await expect(phone.page).toHaveURL(/\/today$/);
    for (const path of ["/today", "/meetings", "/sales-inbox?tab=due", `/organizations?q=${encodeURIComponent(lead.name)}`]) {
      await go(phone.page, path);
      await expectNoHorizontalOverflow(phone.page);
    }
    await phone.page.screenshot({ path: "test-results/meeting-state-84/4a-4-phone-org.png", fullPage: true });
  } finally {
    await phone.context.close();
  }

  // The rep adds the address they gave: the calendar repair is still shown.
  sheet = await openPanel(page, lead, "/meetings");
  await sheet.locator(`[data-pending-slot="${lead.leadId}"] [data-add-email="${lead.leadId}"]`).click();
  const form = page.locator("[data-add-email-form]");
  await form.locator("[data-add-email-input]").fill(email);
  await form.locator("[data-add-email-save]").click();
  await expect(form).toBeHidden();
  const repaired = sheet.locator(`[data-pending-slot="${lead.leadId}"]`);
  await expect(repaired.locator('[data-email-blocker="no_email"]')).toHaveCount(0);
  await expect(repaired.locator('[data-email-blocker="calendar"]')).toBeVisible();
  await page.reload();
  await dismissTour(page);
  await expect(page.locator(`[data-meetings-pending] [data-pending-slot="${lead.leadId}"] [data-email-blocker="calendar"]`)).toBeVisible();
  await expect(page.locator(`[data-meetings-pending] [data-pending-slot="${lead.leadId}"] [data-email-blocker="no_email"]`)).toHaveCount(0);

  // An admin reconnects the (fake) company calendar on Settings.
  const admin = await adminPage(browser, et(11, 52));
  try {
    await admin.page.goto("/settings");
    const calendarCard = admin.page.locator("section[data-calendar-connection]");
    await calendarCard.locator("[data-calendar-connect]").click();
    await expect(admin.page).toHaveURL(/\/settings/, { timeout: 30_000 });
    await expect(calendarCard).toHaveAttribute("data-calendar-connection", "connected");
    // Beside the team's work (Everyone), Today's "Your meetings" says it is only the admin's own.
    await go(admin.page, "/today?tasks=everyone");
    await expect(admin.page.locator('[data-today-meetings-scope="everyone"]')).toContainText("Only your own meetings");
  } finally {
    await admin.context.close();
  }

  // The rep confirms the booking: Prepare invite → Send invite.
  await setClock(page, et(11, 53));
  await go(page, "/meetings");
  const ready = page.locator(`[data-meetings-pending] [data-pending-slot="${lead.leadId}"]`);
  await expect(ready.locator("[data-email-block]")).toHaveCount(0);
  await ready.locator(`[data-prepare-invite="${lead.leadId}"]`).click();
  await page.locator("[data-invite-form] [data-invite-send]").click();
  await expect(page.locator("[data-invite-form]")).toBeHidden({ timeout: 30_000 });

  // One event on the host's calendar, one invite to the lead, Hunza the organizer.
  const { events, invites } = await eventsOf(page, lead);
  expect(events).toHaveLength(1);
  expect(events[0].organizer.email).toBe(HOST);
  expect(events[0].attendees.map((a) => a.email)).toContain(email);
  expect(invites).toHaveLength(1);
  expect(invites[0].to).toEqual([email]);

  // After a reload, Confirmed everywhere, with the rep's credit and the host.
  await page.reload();
  await dismissTour(page);
  const meetingCard = page.locator(`[data-meeting][data-lead-row="${lead.leadId}"]`).first();
  await expect(meetingCard.locator('[data-meeting-state-label="confirmed"]')).toHaveText("Confirmed");
  await expect(meetingCard.locator("[data-meeting-calendar]")).toContainText(`Booked by ${shared.repName}`);
  await expect(meetingCard.locator("[data-meeting-calendar]")).toContainText(`On the company calendar (${HOST})`);
  await expect(page.locator(`[data-pending-slot="${lead.leadId}"]`)).toHaveCount(0);
  await page.screenshot({ path: "test-results/meeting-state-84/4a-5-meetings-confirmed.png", fullPage: true });
  await go(page, "/today");
  await expect(page.locator(`[data-today-row][data-lead-row="${lead.leadId}"] [data-meeting-state-label="confirmed"]`).first()).toBeVisible();
  for (const path of ["/organizations", "/interested"]) {
    await go(page, `${path}?q=${encodeURIComponent(lead.name)}`);
    await expect(page.locator(`[data-lead-row="${lead.leadId}"] [data-meeting-state-label="confirmed"]`).first()).toBeVisible();
  }
  sheet = await openPanel(page, lead);
  await expect(sheet.getByRole("region", { name: "Status" }).locator('[data-meeting-state-label="confirmed"]')).toBeVisible();
  await expect(sheet.getByRole("region", { name: "Meetings" }).locator('[data-meeting-state-label="confirmed"]')).toBeVisible();
  await go(page, "/sales-inbox?tab=due");
  await expect(page.locator(`[data-due-step][data-lead-row="${lead.leadId}"]`)).toHaveCount(0);
  await page.screenshot({ path: "test-results/meeting-state-84/4a-6-emails-due-cleared.png", fullPage: true });
});

test("4B: logged at 2:30 PM for 2:35 PM; dispatch at 2:34 PM sends, at 2:35 and 2:36 PM it can't; at 3:27 PM Today and Meetings offer Verify outcome and Reschedule", async ({ page }) => {
  test.setTimeout(300_000);
  await setClock(page, et(14, 30));
  const runs = { at234: await newLead(page, "4B-234"), at235: await newLead(page, "4B-235"), at236: await newLead(page, "4B-236") };
  await signInAs(page, shared.rep);
  await expect(page).toHaveURL(/\/today$/);
  await dismissTour(page);

  for (const lead of Object.values(runs)) {
    const sheet = await logMeetingBooked(page, lead, "14:35");
    const card = sheet.locator(`[data-pending-slot="${lead.leadId}"]`);
    // Immediate action: the invite is due at the start, 2:35 PM; the 2:45 PM policy deadline is kept beside it.
    await expect(card.locator("[data-effective-due]")).toContainText("2:35 PM ET");
    await expect(card.locator("[data-policy-due]")).toContainText("2:45 PM ET");
    await expect(card.locator('[data-meeting-state-label="invite_pending"]')).toBeVisible();
    // The address is added (2:31 PM) so only the start decides below.
    await setClock(page, et(14, 31));
    await page.reload();
    await dismissTour(page);
    await card.locator(`[data-add-email="${lead.leadId}"]`).click();
    const form = page.locator("[data-add-email-form]");
    await form.locator("[data-add-email-input]").fill(`${lead.name.split(" ").pop()}@example.org`);
    await form.locator("[data-add-email-save]").click();
    await expect(form).toBeHidden();
    await setClock(page, et(14, 30));
  }
  await page.screenshot({ path: "test-results/meeting-state-84/4b-1-pending-deadlines.png", fullPage: true });

  // 2:34 PM: the invite can go.
  await setClock(page, et(14, 34));
  await go(page, "/meetings");
  const first = page.locator(`[data-meetings-pending] [data-pending-slot="${runs.at234.leadId}"]`);
  await first.locator(`[data-prepare-invite="${runs.at234.leadId}"]`).click();
  await page.locator("[data-invite-form] [data-invite-send]").click();
  await expect(page.locator("[data-invite-form]")).toBeHidden({ timeout: 30_000 });
  expect((await eventsOf(page, runs.at234)).invites).toHaveLength(1);

  // Exactly 2:35 PM, and 2:36 PM: no send is offered (and the server refuses one: tests/unit/meeting-calendar-84.test.ts).
  for (const [iso, lead] of [
    [et(14, 35), runs.at235],
    [et(14, 36), runs.at236],
  ] as const) {
    await setClock(page, iso);
    await go(page, "/meetings");
    const card = page.locator(`[data-meetings-pending] [data-pending-slot="${lead.leadId}"]`);
    await expect(card.locator('[data-meeting-state-label="missed_invitation"]')).toBeVisible();
    await expect(card.locator(`[data-prepare-invite]`)).toHaveCount(0);
    await expect(card.locator("[data-verify-outcome]")).toBeVisible();
    await expect(card.locator("[data-reschedule-missed]")).toBeVisible();
  }

  // 3:27 PM: the meetings job runs (twice: a replay changes nothing), then Today and Meetings.
  await setClock(page, et(15, 27));
  for (let i = 0; i < 2; i++) {
    const job = await page.request.post("/api/test/jobs", { data: { name: "meetings.sync" } });
    expect(job.ok(), await job.text()).toBe(true);
  }
  await go(page, "/today");
  for (const lead of [runs.at235, runs.at236]) {
    const row = page.locator(`[data-today-row][data-lead-row="${lead.leadId}"]`);
    await expect(row).toHaveCount(1);
    await expect(row.locator('[data-meeting-state-label="missed_invitation"]')).toBeVisible();
    await expect(row.locator("[data-today-recovery] [data-verify-outcome]")).toBeVisible();
    await expect(row.locator("[data-today-recovery] [data-reschedule-missed]")).toBeVisible();
    // No generic call outcomes on the row, no send.
    await expect(row.locator(`[data-outcome-buttons]`)).toHaveCount(0);
    await expect(row.locator("[data-prepare-invite]")).toHaveCount(0);
  }
  await page.screenshot({ path: "test-results/meeting-state-84/4b-2-today-327.png", fullPage: true });
  await go(page, "/meetings");
  for (const lead of [runs.at235, runs.at236]) {
    const card = page.locator(`[data-meetings-pending] [data-pending-slot="${lead.leadId}"]`);
    await expect(card.locator('[data-meeting-state-label="missed_invitation"]')).toBeVisible();
    await expect(card.locator("[data-verify-outcome]")).toBeVisible();
    await expect(card.locator("[data-reschedule-missed]")).toBeVisible();
    await expect(card.locator("[data-pending-missed]")).toContainText("Nothing is logged as a no-show unless you log it");
    expect((await eventsOf(page, lead)).events).toHaveLength(0);
  }
  await page.screenshot({ path: "test-results/meeting-state-84/4b-3-meetings-327.png", fullPage: true });
  // The 2:34 PM run is a confirmed meeting; by 3:27 PM it has ended (30 minutes), so it is under Past.
  await go(page, "/meetings?tab=past");
  await expect(page.locator(`[data-meeting][data-lead-row="${runs.at234.leadId}"] [data-meeting-state-label="confirmed"]`)).toBeVisible();

  // History keeps the policy deadline and the missed invitation; the status is still Meeting booked (no no-show).
  const sheet = await openPanel(page, runs.at235, "/meetings");
  await expect(sheet.getByRole("region", { name: "Status" })).toContainText("Meeting booked");
  const timeline = sheet.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("15-minute policy deadline");
  await expect(timeline).toContainText("Missed invitation");
  await expect(timeline).not.toContainText("No-show");
});
