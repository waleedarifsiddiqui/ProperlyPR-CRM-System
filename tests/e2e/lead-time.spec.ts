import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { easternDate, easternInstant, formatDayIn, formatTimeIn } from "../../src/lib/time";
import { expectNoHorizontalOverflow, signInAsAdmin } from "./helpers/auth";

/**
 * The lead's local time next to the rep's (unit 3.0, done rules
 * docs/done/lead-time.md), on a phone and on a desktop.
 *
 * The browser is put in Karachi (where the reps are) with Playwright's
 * `timezoneId`, and its clock at 10:00 AM Eastern today, so every expected
 * time can be worked out here:
 *
 * - rule 1: the record and the slide-over show "Lead's time" with the zone
 *   and place and "Your time" in PKT, and both tick without a reload;
 * - rule 2: a Texas address wins over a New Jersey phone; no address falls
 *   back to the area code; neither gives "Lead's time unknown";
 * - rule 3: the same record in a browser on Pacific time says PT;
 * - rule 4: the agreed time shows the lead's zone first, then the viewer's,
 *   on the record, the slide-over, Today, the Interested table and the board,
 *   and the form says it takes Eastern and shows the lead's equivalent;
 * - no hydration warnings on any full page load, no sideways scrolling.
 */

test.use({ timezoneId: "Asia/Karachi" });

const KARACHI = "Asia/Karachi";
const CHICAGO = "America/Chicago";

function uniqueName(testInfo: TestInfo, label: string): string {
  const suffix = Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `Leadtime ${label} ${testInfo.project.name} ${suffix}`;
}

async function createLead(page: Page, body: Record<string, unknown>) {
  const response = await page.request.post("/api/test/fixtures", { data: body });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { leadId: string; organizationId: string; name: string };
}

/** Console errors and warnings about hydration. */
function hydrationMessages(page: Page): string[] {
  const messages: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return;
    if (/hydrat|didn't match|did not match/i.test(message.text())) messages.push(message.text());
  });
  page.on("pageerror", (error) => {
    if (/hydrat|didn't match|did not match/i.test(error.message)) messages.push(error.message);
  });
  return messages;
}

/** A screenshot kept with the test's results, for checking the look (light and dark, phone and desktop). */
async function shot(testInfo: TestInfo, name: string, target: Locator) {
  const path = testInfo.outputPath(`${name}.png`);
  await target.screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

const at = (instant: Date, zone: string) => `${formatDayIn(instant, zone)}, ${formatTimeIn(instant, zone)}`;

test("a Texas lead: both clocks tick on the record and the slide-over, and the agreed time shows in both zones everywhere", async ({
  page,
}, testInfo) => {
  const now = easternInstant(easternDate(), 10, 0);
  const agreed = easternInstant(easternDate(), 10, 30);
  await page.clock.install({ time: now });
  const errors = hydrationMessages(page);
  await signInAsAdmin(page);
  // Rule 2: the address (Texas) wins over the phone (609, New Jersey).
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Texas"),
    status: "interested",
    address: "500 Main St, Houston, TX 77002",
    phone: "6095550142",
    agreedTodayAt: "10:30",
  });

  // The organization record (a full page load: server HTML, then hydration).
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  const clocks = page.locator("[data-lead-clocks]");
  const leadClock = clocks.locator('[data-clock="lead"]');
  const yourClock = clocks.locator('[data-clock="viewer"]');
  await expect(leadClock).toHaveAttribute("data-zone", CHICAGO);
  await expect(leadClock).toContainText("Lead's time");
  await expect(leadClock.locator("[data-clock-time]")).toHaveText(formatTimeIn(now, CHICAGO)); // 9:00 AM
  await expect(leadClock).toContainText("CT");
  await expect(leadClock.locator("[data-clock-place]")).toHaveText("Houston, TX");
  await expect(yourClock).toHaveAttribute("data-zone", KARACHI);
  await expect(yourClock).toContainText("Your time");
  await expect(yourClock.locator("[data-clock-time]")).toHaveText(formatTimeIn(now, KARACHI)); // 8:00 PM
  await expect(yourClock).toContainText("PKT");

  // Ticking, without a reload.
  await page.clock.fastForward("01:00");
  const minuteLater = new Date(now.getTime() + 60_000);
  await expect(leadClock.locator("[data-clock-time]")).toHaveText(formatTimeIn(minuteLater, CHICAGO));
  await expect(yourClock.locator("[data-clock-time]")).toHaveText(formatTimeIn(minuteLater, KARACHI));

  // Rule 4 on the record: the lead's zone first, then the viewer's.
  const work = page.getByRole("region", { name: "Status and work" });
  const agreedRow = work.locator('[data-work="agreed"]');
  await expect(agreedRow.locator('[data-zone-time="lead"]')).toHaveText(`${at(agreed, CHICAGO)} CT`);
  await expect(agreedRow.locator('[data-zone-time="viewer"]')).toHaveText(`Your time ${at(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);
  await shot(testInfo, "record-light", clocks.locator(".."));
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(testInfo, "record-dark", clocks.locator(".."));
  await page.emulateMedia({ colorScheme: "light" });

  // The form says it takes Eastern, and shows the lead's and the viewer's equivalent as the rep types.
  await work.getByRole("button", { name: "Edit work details" }).click();
  const form = page.getByRole("form", { name: "Edit work details" });
  await expect(form).toContainText("Enter it in US Eastern time (ET), wherever you are.");
  const typed = easternInstant("2026-12-28", 14, 30);
  await form.getByLabel("Agreed time (ET)").fill("2026-12-28T14:30");
  await expect(form.locator('[data-preview="lead"]')).toHaveText(`Lead's time ${at(typed, CHICAGO)} CT (Houston, TX)`);
  await expect(form.locator('[data-preview="viewer"]')).toHaveText(`Your time ${at(typed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);
  await form.getByRole("button", { name: "Cancel" }).click();
  expect(errors, errors.join("\n\n")).toEqual([]);

  // The slide-over.
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}&lead=${lead.leadId}`);
  const sheet = page.getByRole("dialog", { name: lead.name });
  const sheetClocks = sheet.locator("[data-lead-clocks]");
  await expect(sheetClocks.locator('[data-clock="lead"] [data-clock-time]')).toHaveText(formatTimeIn(minuteLater, CHICAGO));
  await expect(sheetClocks.locator('[data-clock="lead"]')).toContainText("CT");
  await expect(sheetClocks.locator('[data-clock="lead"] [data-clock-place]')).toHaveText("Houston, TX");
  await expect(sheetClocks.locator('[data-clock="viewer"]')).toContainText("PKT");
  await page.clock.fastForward("01:00");
  const twoLater = new Date(now.getTime() + 120_000);
  await expect(sheetClocks.locator('[data-clock="lead"] [data-clock-time]')).toHaveText(formatTimeIn(twoLater, CHICAGO));
  await expect(sheetClocks.locator('[data-clock="viewer"] [data-clock-time]')).toHaveText(formatTimeIn(twoLater, KARACHI));
  const sheetAgreed = sheet.getByRole("region", { name: "Work", exact: true }).locator('[data-work="agreed"]');
  await expect(sheetAgreed.locator('[data-zone-time="lead"]')).toHaveText(`${at(agreed, CHICAGO)} CT`);
  await expect(sheetAgreed.locator('[data-zone-time="viewer"]')).toHaveText(`Your time ${at(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);
  await shot(testInfo, "slide-over", sheetClocks.locator(".."));

  // Today's rail.
  await page.goto("/today");
  const railLead = page.getByRole("list", { name: "Agreed times today" }).getByRole("button", { name: lead.name });
  await expect(railLead.locator('[data-zone-time="lead"]')).toHaveText(`${formatTimeIn(agreed, CHICAGO)} CT`);
  await expect(railLead.locator('[data-zone-time="viewer"]')).toContainText(`your time ${formatTimeIn(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);
  await shot(testInfo, "today-rail", railLead.locator(".."));

  // The Interested table's cell and the board's card.
  await page.goto(`/interested?q=${encodeURIComponent(lead.name)}`);
  const cell = page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="agreed"]`);
  await expect(cell.locator('[data-zone-time="lead"]')).toHaveText(`${at(agreed, CHICAGO)} CT`);
  await expect(cell.locator('[data-zone-time="viewer"]')).toHaveText(`Your time ${at(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);
  // The Organizations table's Due column shows today's agreed time the same way.
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  const due = page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="next"]`);
  await expect(due.locator('[data-zone-time="lead"]')).toHaveText(`${formatTimeIn(agreed, CHICAGO)} CT`);
  await expect(due.locator('[data-zone-time="viewer"]')).toContainText(`${formatTimeIn(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);
  await page.goto(`/organizations?view=board&q=${encodeURIComponent(lead.name)}`);
  const card = page.locator(`[data-lead-card="${lead.leadId}"]`);
  await expect(card.locator('[data-zone-time="lead"]')).toHaveText(`${formatTimeIn(agreed, CHICAGO)} CT`);
  await expect(card.locator('[data-zone-time="viewer"]')).toContainText(`${formatTimeIn(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);

  await page.waitForTimeout(300);
  expect(errors, errors.join("\n\n")).toEqual([]);
});

test("no state and no known area code: 'Lead's time unknown', the viewer's time still shows, and the agreed time stays Eastern", async ({
  page,
}, testInfo) => {
  const errors = hydrationMessages(page);
  await signInAsAdmin(page);
  const lead = await createLead(page, {
    name: uniqueName(testInfo, "Unknown"),
    status: "interested",
    address: "100 King St W, Toronto, Ontario",
    phone: "8005550142",
    agreedTodayAt: "10:30",
  });
  const agreed = easternInstant(easternDate(), 10, 30);

  await page.goto(`/organizations/${lead.organizationId}`);
  const clocks = page.locator("[data-lead-clocks]");
  await expect(clocks.locator('[data-clock="lead"]')).toHaveAttribute("data-zone", "unknown");
  await expect(clocks.locator('[data-clock="lead"]')).toContainText("Lead's time unknown");
  await expect(clocks.locator('[data-clock="lead"] [data-clock-time]')).toHaveCount(0);
  await expect(clocks.locator('[data-clock="viewer"]')).toContainText("Your time");
  await expect(clocks.locator('[data-clock="viewer"] [data-clock-time]')).toHaveText(/^\d{1,2}:\d{2} [AP]M$/);
  await expect(clocks.locator('[data-clock="viewer"]')).toContainText("PKT");
  const agreedRow = page.getByRole("region", { name: "Status and work" }).locator('[data-work="agreed"]');
  await expect(agreedRow.locator('[data-zone-time="lead"]')).toHaveText(`${at(agreed, "America/New_York")} ET`);
  await expect(agreedRow).toContainText("(lead's zone unknown)");
  await expect(agreedRow.locator('[data-zone-time="viewer"]')).toHaveText(`Your time ${at(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);

  // The form shows only the viewer's equivalent: the lead's zone isn't known.
  await page.getByRole("region", { name: "Status and work" }).getByRole("button", { name: "Edit work details" }).click();
  const form = page.getByRole("form", { name: "Edit work details" });
  await form.getByLabel("Agreed time (ET)").fill("2026-12-28T14:30");
  await expect(form.locator('[data-preview="viewer"]')).toContainText("PKT");
  await expect(form.locator('[data-preview="lead"]')).toHaveCount(0);
  await form.getByRole("button", { name: "Cancel" }).click();

  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}&lead=${lead.leadId}`);
  const sheet = page.getByRole("dialog", { name: lead.name });
  await expect(sheet.locator('[data-clock="lead"]')).toContainText("Lead's time unknown");
  await expect(sheet.locator('[data-clock="viewer"]')).toContainText("PKT");
  await expectNoHorizontalOverflow(page);

  // The compact form on Today says so too: Eastern there isn't the lead's zone.
  await page.goto("/today");
  const railLead = page.getByRole("list", { name: "Agreed times today" }).getByRole("button", { name: lead.name });
  await expect(railLead.locator('[data-zone-time="lead"]')).toHaveText(`${formatTimeIn(agreed, "America/New_York")} ET`);
  await expect(railLead).toContainText("(lead's zone unknown)");
  await expect(railLead.locator('[data-zone-time="viewer"]')).toContainText(`your time ${formatTimeIn(agreed, KARACHI)} PKT`);
  await expectNoHorizontalOverflow(page);

  // The Interested table's cell says so on its own line, and the table still fits tablet and small-laptop widths.
  await page.goto(`/interested?q=${encodeURIComponent(lead.name)}`);
  const cell = page.locator(`[data-lead-row="${lead.leadId}"] [data-cell="agreed"]`);
  await expect(cell).toContainText("(lead's zone unknown)");
  await expect(cell.locator('[data-zone-time="viewer"]')).toContainText("PKT");
  await expectNoHorizontalOverflow(page);
  if (testInfo.project.name === "desktop") {
    for (const width of [768, 820, 1024, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await expectNoHorizontalOverflow(page);
    }
  }
  expect(errors, errors.join("\n\n")).toEqual([]);
});

test("no usable address: the area code gives the zone, and a browser elsewhere shows its own time", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsAdmin(page);
  const lead = await createLead(page, { name: uniqueName(testInfo, "Areacode"), address: null, phone: "3035550142" });

  await page.goto(`/organizations/${lead.organizationId}`);
  const leadClock = page.locator('[data-lead-clocks] [data-clock="lead"]');
  await expect(leadClock).toHaveAttribute("data-zone", "America/Denver");
  await expect(leadClock).toContainText("MT");
  await expect(leadClock.locator("[data-clock-place]")).toHaveText("CO (area code 303)");
  await expect(page.locator('[data-lead-clocks] [data-clock="viewer"]')).toContainText("PKT");

  // Rule 3: the viewer's zone is the browser's; the same record on Pacific time says PT.
  const elsewhere = await browser.newContext({ timezoneId: "America/Los_Angeles" });
  try {
    const other = await elsewhere.newPage();
    await signInAsAdmin(other);
    await other.goto(`/organizations/${lead.organizationId}`);
    const theirClock = other.locator('[data-lead-clocks] [data-clock="viewer"]');
    await expect(theirClock).toHaveAttribute("data-zone", "America/Los_Angeles");
    await expect(theirClock).toContainText("PT");
    await expect(other.locator('[data-lead-clocks] [data-clock="lead"]')).toContainText("MT");
  } finally {
    await elsewhere.close();
  }
});
