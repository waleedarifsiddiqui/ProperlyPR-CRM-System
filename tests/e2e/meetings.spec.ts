import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { easternDate, easternInstant } from "../../src/lib/time";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Meetings (unit 5.6; docs/done/meetings.md 1–4, all-features.md 2 and 3),
 * on a phone and on a desktop, against the fake Google
 * (src/app/api/test/google, each person's own pretend Google Calendar),
 * nothing scrolling sideways:
 *
 * - rule 1: a rep connects their own calendar on Settings; Google refused, or
 *   the calendar boxes unticked, is said in plain words and nothing is stored;
 *   Disconnect.
 * - rule 2: "Book a meeting" on the record shows the rep's free times in the
 *   lead's time and PKT; booking (with Hunza added) puts the event on the
 *   rep's calendar with the lead as guest, a Meet link, the organization in
 *   the title and the CRM link in the description; Google sends the invite;
 *   the lead is Meeting booked.
 * - rule 3: Reschedule and Cancel from the record change the Google event; a
 *   move and a cancellation made in Google Calendar come back through the
 *   meetings job; a cancellation changes no status until the rep answers.
 * - rule 4: the record, Today's "Your meetings", the Meetings page (reps their
 *   own); the outcome once it has started.
 * - all-features 2: a do-not-call lead has no Book button.
 *
 * Each test has its own rep, so its calendar is its own (the fake Google is
 * shared by the whole server). The Calendar API "not enabled" answer is
 * server-wide in the fake, so it is covered by tests/unit/meetings.test.ts.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type FakeEvent = {
  id: string;
  status: string;
  summary: string;
  description: string;
  start: { dateTime: string };
  end: { dateTime: string };
  attendees: { email: string }[];
  hangoutLink?: string;
};
type FakeCalendarState = { events: FakeEvent[]; notices: { kind: string; eventId: string; to: string[] }[] };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `mtg.${label}.${testInfo.project.name}.${letters()}@properlypr.com`.toLowerCase();
  const made = await page.request.post("/api/test/users", { data: { email, name: `Rep ${label}`, role: "rep", status: "approved" } });
  expect(made.ok()).toBe(true);
  return email;
}

async function newLead(page: Page, testInfo: TestInfo, repEmail: string, label: string, extra: Record<string, unknown> = {}): Promise<Fixture & { email: string }> {
  const name = `Meet ${label} ${testInfo.project.name} ${letters()}`;
  const email = `mtg.${label}.${letters()}.${testInfo.project.name}@example.org`.toLowerCase();
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads. The default address is in New Jersey (Eastern).
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, name, repEmail, email, status: "interested", ...extra } });
  expect(response.ok(), `fixture ${name}`).toBe(true);
  return { ...((await response.json()) as Fixture), email };
}

async function calendarState(request: APIRequestContext, email: string): Promise<FakeCalendarState> {
  const response = await request.get(`/api/test/google/test/calendar/state?email=${encodeURIComponent(email)}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as FakeCalendarState;
}

async function runMeetingsJob(request: APIRequestContext) {
  const response = await request.post("/api/test/jobs", { data: { name: "meetings.sync" } });
  expect(response.ok(), await response.text()).toBe(true);
}

async function openSettings(page: Page) {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
}

function calendarCard(page: Page): Locator {
  return page.locator("section[data-calendar-connection]");
}

/** Connect on Settings, with Google's consent going as `consent` says. */
async function connectOnSettings(page: Page, repEmail: string, consent: Record<string, unknown> = {}) {
  expect((await page.request.post("/api/test/google/test/consent", { data: { loginHint: repEmail, ...consent } })).ok()).toBe(true);
  await openSettings(page);
  await calendarCard(page).locator("[data-calendar-connect], a", { hasText: /Connect/ }).first().click();
  await expect(page).toHaveURL(/\/settings/);
}

async function openRecord(page: Page, lead: Fixture) {
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

function meetingsSection(page: Page): Locator {
  return page.locator("[data-lead-meetings]");
}

function timeline(page: Page): Locator {
  return page.getByRole("list", { name: "Timeline" });
}

/** Opens the booking panel (pressing again until hydrated) and books the first free time, with Hunza added. */
async function bookFirstFree(page: Page, { addHunza = false, typedGuest = "" } = {}): Promise<string> {
  const section = meetingsSection(page);
  const panel = section.locator('[data-booking-panel="book"]');
  await expect(async () => {
    if (!(await panel.isVisible())) await section.locator("[data-book-meeting]").click({ timeout: 2_000 });
    await expect(panel).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const slot = panel.locator("[data-slot]").first();
  await expect(slot).toBeVisible();
  await expect(slot).toContainText("ET");
  await expect(slot).toContainText("PKT");
  const start = (await slot.getAttribute("data-slot"))!;
  await slot.click();
  if (addHunza) {
    await panel.locator("[data-add-hunza]").click();
    await expect(panel.getByRole("list", { name: "Guests" })).toContainText("hunza.k@properlypr.com");
  }
  // Typed but not added with Add: still invited.
  if (typedGuest) await panel.getByLabel("Other guests (optional)").fill(typedGuest);
  await expect(slot).toHaveAttribute("aria-checked", "true");
  await expectNoHorizontalOverflow(page);
  await expect(panel.locator("[data-confirm-booking]")).toBeEnabled();
  await panel.locator("[data-confirm-booking]").click();
  await expect(toasts(page)).toContainText("Meeting booked.");
  await expect(panel).toHaveCount(0);
  return start;
}

test("a rep connects their own calendar, books from the record with Hunza as a guest, reschedules and cancels", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const rep = await newRep(page, testInfo, "book");
  const lead = await newLead(page, testInfo, rep, "book");
  await signInAs(page, rep);
  await expect(page).toHaveURL(/\/today$/);

  // Not connected yet: the record says where to connect.
  await openRecord(page, lead);
  await expect(meetingsSection(page).locator('[data-calendar-needed="not_connected"]')).toContainText("Connect your Google Calendar on Settings");
  await expect(meetingsSection(page).locator("[data-book-meeting]")).toHaveCount(0);

  // Rule 1: refused at Google, then the calendar boxes unticked: said plainly, nothing stored.
  await connectOnSettings(page, rep, { deny: true });
  await expect(calendarCard(page).locator('[data-calendar-result="denied"]')).toContainText("Nothing was stored");
  await expect(calendarCard(page)).toHaveAttribute("data-calendar-connection", "not-connected");
  await connectOnSettings(page, rep, { dropCalendarScope: true });
  await expect(calendarCard(page).locator('[data-calendar-result="no_scope"]')).toContainText("leave both calendar boxes ticked");
  await expect(calendarCard(page)).toHaveAttribute("data-calendar-connection", "not-connected");
  await connectOnSettings(page, rep);
  await expect(calendarCard(page).locator('[data-calendar-result="connected"]')).toBeVisible();
  await expect(calendarCard(page)).toHaveAttribute("data-calendar-connection", "connected");
  await expect(calendarCard(page)).toContainText(rep);
  await expectNoHorizontalOverflow(page);

  // Rule 2: book the first free time with Hunza added.
  await openRecord(page, lead);
  const typed = `typed.${letters()}@example.org`;
  const start = await bookFirstFree(page, { addHunza: true, typedGuest: typed });
  const card = meetingsSection(page).locator("[data-meeting]").first();
  await expect(card).toHaveAttribute("data-meeting-status", "scheduled");
  await expect(card.locator('[data-zone-time="lead"]')).toContainText("ET");
  await expect(card.locator('[data-zone-time="pkt"]')).toContainText("PKT");
  await expect(card.locator("[data-meet-link]")).toHaveAttribute("href", /^https:\/\/meet\.google\.com\//);
  await expect(card).toContainText("hunza.k@properlypr.com");
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("meeting_booked");
  await expect(timeline(page).getByRole("listitem").filter({ hasText: "Meeting booked for" })).toHaveCount(1);
  await expectNoHorizontalOverflow(page);

  let state = await calendarState(page.request, rep);
  expect(state.events).toHaveLength(1);
  const event = state.events[0];
  expect(event.summary).toBe(`ProperlyPR meeting with ${lead.name}`);
  expect(event.description).toContain(`/organizations/${lead.organizationId}`);
  expect(event.description).not.toContain("Rep book");
  expect(event.attendees.map((a) => a.email)).toEqual([rep, lead.email, "hunza.k@properlypr.com", typed]);
  expect(event.hangoutLink).toMatch(/^https:\/\/meet\.google\.com\//);
  expect(event.start.dateTime).toBe(start);
  expect(state.notices).toEqual([expect.objectContaining({ kind: "invite", to: [lead.email, "hunza.k@properlypr.com", typed] })]);

  // Rule 3: reschedule to another free time.
  await card.getByRole("button", { name: "Reschedule" }).click();
  const move = card.locator('[data-booking-panel="reschedule"]');
  await expect(move).toBeVisible();
  const other = move.locator(`[data-slot]:not([data-slot="${start}"])`).first();
  const next = (await other.getAttribute("data-slot"))!;
  await other.click();
  await expect(move.locator("[data-confirm-booking]")).toBeEnabled();
  await move.locator("[data-confirm-booking]").click();
  await expect(toasts(page)).toContainText("Meeting moved.");
  await expect(timeline(page).getByRole("listitem").filter({ hasText: "Meeting moved from" })).toHaveCount(1);
  state = await calendarState(page.request, rep);
  expect(state.events[0].start.dateTime).toBe(next);
  expect(state.notices.map((x) => x.kind)).toEqual(["invite", "update"]);

  // Cancel, logging Missed meeting.
  await card.getByRole("button", { name: "Cancel meeting" }).click();
  const cancel = card.getByRole("group", { name: "Cancel this meeting" });
  await cancel.getByRole("radio", { name: /Missed meeting/ }).check();
  await cancel.getByLabel("Note (optional)").fill("They asked to cancel");
  await expectNoHorizontalOverflow(page);
  await cancel.getByRole("button", { name: "Cancel meeting" }).click();
  await expect(toasts(page)).toContainText("Meeting cancelled.");
  await expect(meetingsSection(page).locator("[data-meeting]").first()).toHaveAttribute("data-meeting-status", "cancelled");
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("missed_meeting");
  state = await calendarState(page.request, rep);
  expect(state.events[0].status).toBe("cancelled");
  expect(state.notices.map((x) => x.kind)).toEqual(["invite", "update", "cancel"]);
  // Book again is offered now.
  await expect(meetingsSection(page).locator("[data-book-meeting]")).toBeVisible();

  // Disconnect on Settings.
  await openSettings(page);
  await calendarCard(page).locator("[data-calendar-disconnect]").click();
  await calendarCard(page).getByRole("group", { name: "Disconnect your calendar?" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(toasts(page)).toContainText("Your calendar is disconnected.");
  await expect(calendarCard(page)).toHaveAttribute("data-calendar-connection", "not-connected");
});

test("changes made in Google Calendar come back through the meetings job; Today, the Meetings page and the outcome", async ({ page, browser }, testInfo) => {
  test.setTimeout(150_000);
  const rep = await newRep(page, testInfo, "sync");
  const moved = await newLead(page, testInfo, rep, "moved");
  const dropped = await newLead(page, testInfo, rep, "dropped");
  await signInAs(page, rep);
  await expect(page).toHaveURL(/\/today$/);
  await connectOnSettings(page, rep);
  await expect(calendarCard(page)).toHaveAttribute("data-calendar-connection", "connected");

  await openRecord(page, moved);
  await bookFirstFree(page);
  await openRecord(page, dropped);
  await bookFirstFree(page);
  const events = (await calendarState(page.request, rep)).events;
  const movedEvent = events.find((e) => e.summary.includes(moved.name))!;
  const droppedEvent = events.find((e) => e.summary.includes(dropped.name))!;

  // Moved in Google Calendar to earlier today (US Eastern), so it is on Today and over by now.
  const now = Date.now();
  const dayStart = easternInstant(easternDate(new Date(now))).getTime();
  const startMs = Math.max(dayStart, now - 30 * 60_000);
  const endMs = Math.max(startMs + 60_000, now - 60_000);
  const newStart = new Date(startMs).toISOString();
  expect(
    (await page.request.post("/api/test/google/test/calendar/move", {
      data: { email: rep, eventId: movedEvent.id, start: newStart, end: new Date(endMs).toISOString() },
    })).ok(),
  ).toBe(true);
  // Deleted in Google Calendar.
  expect((await page.request.post("/api/test/google/test/calendar/cancel", { data: { email: rep, eventId: droppedEvent.id } })).ok()).toBe(true);
  await runMeetingsJob(page.request);

  // The move: the record shows the new time, said by Google Calendar; the status stays.
  await openRecord(page, moved);
  await expect(timeline(page).getByRole("listitem").filter({ hasText: "Google Calendar: The meeting was moved in Google Calendar" })).toHaveCount(1);
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("meeting_booked");
  const movedCard = meetingsSection(page).locator("[data-meeting]").first();
  await expect(movedCard).toHaveAttribute("data-meeting-status", "scheduled");

  // Rule 4: it has started, so the outcome can be logged.
  await movedCard.getByRole("button", { name: "Log outcome" }).click();
  const outcome = movedCard.getByRole("group", { name: "How did the meeting go?" });
  await outcome.getByRole("button", { name: "Held" }).click();
  await outcome.getByRole("button", { name: "Save outcome" }).click();
  await expect(toasts(page)).toContainText("Logged: Held.");
  await expect(movedCard.locator('[data-meeting-state="held"]')).toBeVisible();

  // The cancellation: no status change; the CRM asks.
  await openRecord(page, dropped);
  await expect(timeline(page).getByRole("listitem").filter({ hasText: "was cancelled in Google Calendar" })).toHaveCount(1);
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("meeting_booked");
  const question = meetingsSection(page).getByRole("group", { name: "This meeting was cancelled in Google Calendar" });
  await expect(question).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Today: "Your meetings" has today's meeting and the open question.
  await page.goto("/today");
  const today = page.locator("[data-today-meetings]");
  await expect(today).toContainText(moved.name);
  await expect(today).toContainText(dropped.name);
  await expectNoHorizontalOverflow(page);

  // The Meetings page: the question first on Upcoming; the held meeting under Past.
  await page.goto("/meetings");
  await expect(page.getByRole("heading", { level: 1, name: "Meetings" })).toBeVisible();
  const upcoming = page.locator('[data-meetings-list="upcoming"]');
  await expect(upcoming.locator(`[data-meeting]`, { hasText: dropped.name }).locator("[data-meeting-question]")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.goto("/meetings?tab=past");
  await expect(page.locator('[data-meetings-list="past"]').locator("[data-meeting]", { hasText: moved.name })).toContainText("Held");

  // Answer the question on the record: Missed meeting.
  await openRecord(page, dropped);
  await question.getByRole("radio", { name: /Missed meeting/ }).check();
  await question.getByRole("button", { name: "Save answer" }).click();
  await expect(toasts(page)).toContainText("Saved.");
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("missed_meeting");
  await expect(question).toHaveCount(0);

  // Another rep doesn't see these meetings on their Meetings page; an admin does.
  const otherContext = await browser.newContext();
  const adminContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    const otherRep = await newRep(other, testInfo, "other");
    await signInAs(other, otherRep);
    await expect(other).toHaveURL(/\/today$/);
    await other.goto("/meetings?tab=past");
    await expect(other.getByRole("heading", { level: 1, name: "Meetings" })).toBeVisible();
    await expect(other.getByRole("main")).not.toContainText(moved.name);
    const admin = await adminContext.newPage();
    await signInAsAdmin(admin);
    await admin.goto("/meetings?tab=past");
    await expect(admin.locator('[data-meetings-list="past"]')).toContainText(moved.name);
  } finally {
    await otherContext.close();
    await adminContext.close();
  }
});

test("a do-not-call lead has no Book a meeting; the reason is said", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const rep = await newRep(page, testInfo, "dnc");
  const lead = await newLead(page, testInfo, rep, "dnc", { doNotCall: true, status: "do_not_call" });
  await signInAs(page, rep);
  await expect(page).toHaveURL(/\/today$/);
  await connectOnSettings(page, rep);
  await expect(calendarCard(page)).toHaveAttribute("data-calendar-connection", "connected");
  await openRecord(page, lead);
  await expect(meetingsSection(page).locator("[data-book-block]")).toContainText("do not call");
  await expect(meetingsSection(page).locator("[data-book-meeting]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  expect((await calendarState(page.request, rep)).events).toHaveLength(0);
});
