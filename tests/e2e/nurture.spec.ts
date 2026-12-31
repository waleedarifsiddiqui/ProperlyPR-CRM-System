import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { KARACHI } from "../../src/lib/time";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";

/**
 * The Nurture page (unit 3.7d, docs/done/nurture.md 1–4 and all-features.md 3
 * and 4), on a phone (Pixel 7) and on a desktop, with the browser in Karachi.
 *
 * - A rep: their leads in Nurture, soonest check-in first (an overdue one
 *   first, red with the Overdue chip, then a later one, then one with no
 *   check-in running); another rep's lead and a lead in another status are
 *   not listed; the check-ins done; a lead logged Nurture with a note on its
 *   record in another tab appears without a reload, with its 30-day
 *   check-in and the outcome as its last contact; a row opens the lead's
 *   slide-over (the whole screen on a phone); nothing on the page changes a
 *   lead (no status control, no Complete).
 * - An admin: everyone's leads, filtered by owner (one rep, another,
 *   Unassigned).
 * - No sideways scrolling, and at 320 px on the phone.
 */

test.use({ timezoneId: KARACHI });

type Fixture = { leadId: string; organizationId: string; name: string };

const DAY = 86_400_000;

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, status: "nurture", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A rep; the test sign-in names people after their address, so `shown` is the address's first part. */
async function makeRep(page: Page, label: string, testInfo: TestInfo) {
  const shown = `nurture${label}${testInfo.project.name[0]}${letters(5)}`;
  const email = `${shown}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email, name: shown, role: "rep", status: "approved" } })).ok()).toBe(true);
  return { email, shown };
}

function rows(page: Page, tag: string): Locator {
  return page.locator("tr[data-nurture-row]").filter({ hasText: tag });
}

function rowFor(page: Page, lead: Fixture): Locator {
  return page.locator(`tr[data-nurture-row="${lead.leadId}"]`);
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** On the phone, also checks the narrowest phone (320 px) and goes back to the project's size. */
async function expectFits(page: Page, isMobile: boolean) {
  await expectNoHorizontalOverflow(page);
  if (!isMobile) return;
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: size.height });
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize(size);
}

test("a rep's Nurture page: their leads soonest check-in first, overdue in red, check-ins done, a new one live, a row opens the lead, nothing changes here", async ({
  page,
  isMobile,
}, testInfo) => {
  test.setTimeout(180_000);
  const tag = `Nur${letters()}`;
  const p = testInfo.project.name;
  const rep = await makeRep(page, "own", testInfo);
  const other = await makeRep(page, "other", testInfo);
  // A long name, so the row must wrap it rather than widen the page (all-features rule 3).
  const overdue = await fixture(page, {
    name: `${tag} Overdue ${p} Friends of the Hudson County Community Garden and Food Pantry Association`,
    repEmail: rep.email,
    followUp: { kind: "nurture", step: 1, done: 1, dueAt: new Date(Date.now() - 3 * DAY - 3_600_000).toISOString() },
  });
  const later = await fixture(page, {
    name: `${tag} Later ${p}`,
    repEmail: rep.email,
    followUp: { kind: "nurture", step: 0, dueAt: new Date(Date.now() + 10 * DAY).toISOString() },
  });
  const none = await fixture(page, { name: `${tag} Nothing running ${p}`, repEmail: rep.email });
  const othersLead = await fixture(page, {
    name: `${tag} Another rep ${p}`,
    repEmail: other.email,
    followUp: { kind: "nurture", step: 0, dueAt: new Date(Date.now() - DAY).toISOString() },
  });
  const interested = await fixture(page, { name: `${tag} Interested ${p}`, repEmail: rep.email, status: "interested" });

  await signInAs(page, rep.email);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/nurture");
  await expect(page.getByRole("heading", { level: 1, name: "Nurture" })).toBeVisible();
  await waitForLive(page);
  await page.evaluate(() => ((window as unknown as { __noReload?: boolean }).__noReload = true));

  // Rule 1 and 2: only their leads in Nurture, soonest check-in first, none running last.
  await expect(rows(page, tag)).toHaveCount(3);
  expect(await rows(page, tag).evaluateAll((els) => els.map((el) => el.getAttribute("data-nurture-row")))).toEqual([
    overdue.leadId,
    later.leadId,
    none.leadId,
  ]);
  await expect(rowFor(page, othersLead)).toHaveCount(0);
  await expect(rowFor(page, interested)).toHaveCount(0);
  // Reps get no owner filter.
  await expect(page.getByRole("button", { name: "Owner", exact: true })).toHaveCount(0);

  // The overdue check-in: red, with the Overdue chip, as on Today; one check-in done before it.
  const first = rowFor(page, overdue);
  await expect(first).toHaveAttribute("data-overdue", "true");
  await expect(first.locator("[data-task-overdue]")).toHaveText(/^Overdue · 3 days$/);
  await expect(first.locator("[data-nurture-step]")).toHaveText("Nurture: Call and email after 60 days");
  await expect(first.locator('[data-zone-time="pkt"]')).toHaveClass(/text-stop/);
  await expect(first.locator('[data-zone-time="pkt"]')).toContainText("PKT");
  await expect(first.locator("[data-nurture-check-ins]")).toHaveAttribute("data-nurture-check-ins", "1");
  await expect(first).toContainText("Test Contact");
  await expect(first).toContainText(rep.shown);
  await expect(first).toContainText("None recorded");
  const second = rowFor(page, later);
  await expect(second).not.toHaveAttribute("data-overdue", "true");
  await expect(second.locator("[data-task-overdue]")).toHaveCount(0);
  await expect(second.locator("[data-nurture-step]")).toHaveText("Nurture: Call and email after 30 days");
  await expect(second.locator("[data-nurture-check-ins]")).toHaveText("None yet");
  await expect(rowFor(page, none).locator('[data-nurture-step="none"]')).toContainText("None running");
  await expectFits(page, isMobile);

  // Rule 3: nothing on the page changes a lead: each row's only button opens it; no status field, no Complete.
  const list = page.locator("[data-nurture-list]");
  await expect(list.locator("select")).toHaveCount(0);
  await expect(list.getByRole("button", { name: /Complete|Change status|Move/ })).toHaveCount(0);
  for (const r of await rows(page, tag).all()) await expect(r.getByRole("button")).toHaveCount(1);

  // Live: the lead is logged Nurture with a note on its record in another tab; the engine starts its check-ins and it appears here.
  const record = await page.context().newPage();
  await record.goto(`/organizations/${interested.organizationId}`);
  await expect(record.getByRole("heading", { level: 1, name: interested.name })).toBeVisible();
  await waitForLive(record);
  await record.getByRole("button", { name: "Change status with a note" }).click();
  const form = record.getByRole("form", { name: "Change status with a note" });
  await form.getByLabel("New status").selectOption("nurture");
  await form.getByLabel("Note with the change").fill("Bad timing, budget opens in spring");
  await form.getByRole("button", { name: "Save status and note" }).click();
  await expect(form).toHaveCount(0);
  await expect(record.getByRole("combobox", { name: "Status" })).toHaveValue("nurture");
  await record.close();

  const moved = rowFor(page, interested);
  await expect(moved).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  await expect(moved.locator("[data-nurture-step]")).toHaveText("Nurture: Call and email after 30 days");
  await expect(moved.locator('[data-cell="last-contact"]')).toContainText("Outcome logged, today");
  await expect(rows(page, tag)).toHaveCount(4);
  // Its check-in is about 30 days away: after the one due in 10 days, before the lead with none.
  expect(await rows(page, tag).evaluateAll((els) => els.map((el) => el.getAttribute("data-nurture-row")))).toEqual([
    overdue.leadId,
    later.leadId,
    interested.leadId,
    none.leadId,
  ]);

  // Rule 3: a row opens the lead in the slide-over (on a phone it fills the screen), as the other lists do.
  await expect(async () => {
    await first.locator("[data-nurture-lead]").click({ timeout: 2_000 });
    await expect(page.getByRole("dialog").getByRole("heading", { name: overdue.name })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 15_000 });
  await expect(page).toHaveURL(new RegExp(`[?&]lead=${overdue.leadId}`));
  const sheet = await page.getByRole("dialog").boundingBox();
  const width = page.viewportSize()!.width;
  if (isMobile) expect(Math.round(sheet!.width)).toBe(width);
  else expect(sheet!.width).toBeLessThan(width);
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(/\/nurture$/);
});

test("an admin sees everyone's leads in Nurture and filters by owner", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `NurA${letters()}`;
  const p = testInfo.project.name;
  const repA = await makeRep(page, "a", testInfo);
  const repB = await makeRep(page, "b", testInfo);
  const leadA = await fixture(page, {
    name: `${tag} Rep A ${p}`,
    repEmail: repA.email,
    followUp: { kind: "nurture", step: 2, done: 2, dueAt: new Date(Date.now() + 5 * DAY).toISOString() },
  });
  const leadB = await fixture(page, {
    name: `${tag} Rep B ${p}`,
    repEmail: repB.email,
    followUp: { kind: "nurture", step: 0, dueAt: new Date(Date.now() + 2 * DAY).toISOString() },
  });

  await signInAs(page, E2E_ADMIN_EMAIL);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/nurture");
  await expect(page.getByRole("heading", { level: 1, name: "Nurture" })).toBeVisible();
  await expect(rowFor(page, leadA)).toBeVisible();
  await expect(rowFor(page, leadB)).toBeVisible();
  await expect(rowFor(page, leadA).locator("[data-nurture-check-ins]")).toHaveText("2");
  await expect(rowFor(page, leadA).locator("[data-nurture-step]")).toHaveText("Nurture: Call and email, every 90 days");

  // The owner filter: one rep, then another, then Unassigned (none of these). A single choice closes the menu.
  await page.getByRole("button", { name: "Owner", exact: true }).click();
  await page.getByRole("group", { name: "Owner" }).getByLabel(repA.shown).click();
  await expect(page).toHaveURL(/[?&]owner=/);
  await expect(page.locator("[data-nurture-summary]")).toHaveText(`1 lead in Nurture for ${repA.shown}.`);
  await expect(rows(page, tag)).toHaveCount(1);
  await expect(rowFor(page, leadA)).toContainText(repA.shown);
  await expectFits(page, isMobile);

  await page.getByRole("button", { name: /^Owner: / }).click();
  await page.getByRole("group", { name: "Owner" }).getByLabel(repB.shown).click();
  await expect(rowFor(page, leadB)).toBeVisible();
  await expect(rows(page, tag)).toHaveCount(1);

  await page.getByRole("button", { name: /^Owner: / }).click();
  await page.getByRole("group", { name: "Owner" }).getByLabel("Unassigned").click();
  await expect(page).toHaveURL(/owner=unassigned/);
  await expect(rows(page, tag)).toHaveCount(0);

  await page.getByRole("button", { name: "Clear filter" }).first().click();
  await expect(page).toHaveURL(/\/nurture$/);
  await expect(rows(page, tag)).toHaveCount(2);
  await expectFits(page, isMobile);
});
