import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL } from "../helpers/accounts";
import { setClock } from "../helpers/clock";
import { admin, sessionFor } from "./helpers";

/**
 * Phase 8, section 2 (done rules docs/done/rep-workflow-fixes.md 2, "Turn
 * the 38 unscheduled leads into a list a rep can work"): the rep walkthrough
 * of checks 2A and 2B with the team-wide figures read exactly, at the
 * Working rules' clock (January 1, 2027, 11:50 AM ET), on the isolated
 * server (fresh database, no mock data, one test at a time):
 *   node scripts/e2e-rep-workflow.mjs tests/e2e/rep-workflow/decision-list.spec.ts
 *
 * The "decision-list" scenario (POST /api/test/scenario;
 * src/server/decision-scenario.ts) is the walkthrough's 49 leads without a
 * next step (38 / 3 / 2 / 2 / 1 / 3) plus 13 controls, all fictional. The
 * figures are read before seeding too and the expectations add the scenario
 * to them: run alone, the server holds nothing else, so they are the
 * assignment's 49 and 38 exactly; run after other rep-workflow files, their
 * leads are counted on top. The ids are the scenario's own.
 *
 * The browser checks on a phone, the conflicts (2C, 2D), the other reasons
 * (2E) and paging (2F) are in tests/e2e/decision-list.spec.ts; the service
 * and database half of 2A-2F is tests/unit/decision-list.test.ts.
 */

test.describe.configure({ mode: "serial" });

const NOW = "2027-01-01T16:50:00.000Z"; // Jan 1, 2027, 11:50 AM ET
const JAN_2_11AM = "2027-01-02T16:00:00.000Z"; // Jan 2, 2027, 11:00 AM ET

test.afterEach(async ({ request }) => {
  await request.post("/api/test/clock", { data: { now: null } });
});

interface Scenario {
  batchId: string;
  repA: { email: string };
  repB: { email: string };
  leads: Record<string, string>;
  groups: { attemptedA: string[]; attemptedB: string[] };
}

const teamNoNextStep = (page: Page): Locator => page.locator('tr[data-row="team"]').getByRole("link", { name: /^Leads without a next step, whole team/ });
const group = (page: Page, reason: string): Locator => page.locator(`[data-decision-groups] a[data-decision-reason="${reason}"]`);
const groupsTotal = (page: Page): Locator => page.locator("[data-decision-groups] [data-decision-total]");
const listTotal = (page: Page): Locator => page.locator("[data-decision-list-total]");
const row = (page: Page, id: string): Locator => page.locator(`li[data-decision-row="${id}"]`);

async function numberOf(locator: Locator, attribute: string): Promise<number> {
  return Number(await locator.getAttribute(attribute));
}

async function ids(locator: Locator, attribute: string): Promise<string[]> {
  return (await locator.evaluateAll((els, a) => els.map((e) => e.getAttribute(a) ?? ""), attribute)).sort();
}

/** Runs `act` and waits until the Server Action it starts has answered. */
async function saved(page: Page, act: () => Promise<void>) {
  const answered = page.waitForResponse((r) => r.request().method() === "POST" && Boolean(r.request().headers()["next-action"]));
  await act();
  await (await answered).finished();
}

test("2A and 2B — Overview → 49 → Previously called → 38; A 20, B 18; 38 → 37 → 36 and 49 → 48 → 47; Today surfaces the scheduled lead once at its time", async ({ browser, request }) => {
  await admin(request);
  const m = await sessionFor(browser, E2E_ADMIN_EMAIL, { at: NOW, path: "/overview" });
  // The figures before the scenario (zero when this file runs alone).
  const before = await numberOf(teamNoNextStep(m.page), "data-follow-up-number");
  await m.page.goto("/organizations?next=none");
  const attemptedBefore = await numberOf(group(m.page, "attempted"), "data-decision-count");
  test.info().annotations.push({ type: "before the scenario", description: `No next step ${before}, Previously called ${attemptedBefore}` });

  const response = await request.post("/api/test/scenario", { data: { name: "decision-list", key: "rep-workflow-8.2" } });
  expect(response.ok(), await response.text()).toBe(true);
  const sc = (await response.json()) as Scenario;
  const the38 = [...sc.groups.attemptedA, ...sc.groups.attemptedB].map((l) => sc.leads[l]).sort();

  // 2A, manager: Overview → 49 → Previously called → 38 distinct ids.
  await m.page.goto("/overview");
  await expect(teamNoNextStep(m.page)).toHaveAttribute("data-follow-up-number", String(before + 49));
  await teamNoNextStep(m.page).click();
  await expect(m.page).toHaveURL(/\/organizations\?next=none$/);
  await expect(groupsTotal(m.page)).toHaveAttribute("data-decision-total", String(before + 49));
  await expect(group(m.page, "attempted")).toHaveAttribute("data-decision-count", String(attemptedBefore + 38));
  await group(m.page, "attempted").click();
  await expect(m.page).toHaveURL(/next=none&reason=attempted/);
  await expect(m.page.getByText(new RegExp(`^${attemptedBefore + 38} leads`))).toBeVisible();
  if (attemptedBefore === 0) await expect.poll(() => ids(m.page.locator("tr[data-lead-row]"), "data-lead-row")).toEqual(the38);
  await m.page.goto(`/organizations?next=none&reason=attempted&batch=${sc.batchId}`);
  await expect.poll(() => ids(m.page.locator("tr[data-lead-row]"), "data-lead-row")).toEqual(the38);
  await m.page.screenshot({ path: test.info().outputPath("2a-manager-previously-called.png") });

  // 2A, rep A: 20 from Today; rep B: 18.
  const a = await sessionFor(browser, sc.repA.email, { at: NOW });
  await expect(a.page.locator('[data-today-decisions="me"] a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "20");
  await a.page.locator('[data-today-decisions="me"] a[data-decision-reason="attempted"]').click();
  await expect(listTotal(a.page)).toHaveAttribute("data-decision-list-total", "20");
  expect(await ids(a.page.locator("li[data-decision-row]"), "data-decision-row")).toEqual(sc.groups.attemptedA.map((l) => sc.leads[l]).sort());
  const b = await sessionFor(browser, sc.repB.email, { at: NOW });
  await expect(b.page.locator('[data-today-decisions="me"] a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "18");
  await b.context.close();

  // 2B: A schedules the first (by organization) for Jan 2, 11 AM ET with Save and next.
  await a.page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization");
  const order = await a.page.locator("li[data-decision-row]").evaluateAll((els) => els.map((e) => e.getAttribute("data-decision-row") ?? ""));
  const [first, second, third] = order;
  await row(a.page, first).locator('[data-decision-action="schedule"]').click();
  await row(a.page, first).locator('[data-decision-channel="call"]').check();
  await row(a.page, first).locator("[data-decision-date]").fill("2027-01-02");
  await row(a.page, first).locator("[data-decision-time]").fill("11:00");
  await expect(row(a.page, first).locator("[data-decision-preview-line]")).toContainText("due Jan 2, 2027, 11:00 AM ET");
  await saved(a.page, () => row(a.page, first).locator("[data-decision-save-next]").click());
  await expect(row(a.page, first)).toHaveCount(0);
  await expect(row(a.page, second).locator("[data-decision-focus]")).toBeFocused();
  await expect(listTotal(a.page)).toHaveAttribute("data-decision-list-total", "19");
  await m.page.goto("/overview");
  await expect(teamNoNextStep(m.page)).toHaveAttribute("data-follow-up-number", String(before + 48));
  await m.page.goto("/organizations?next=none");
  await expect(group(m.page, "attempted")).toHaveAttribute("data-decision-count", String(attemptedBefore + 37));

  // Cancel on the second writes nothing.
  await row(a.page, second).locator("[data-decision-cancel]").click();
  await a.page.reload();
  await expect(listTotal(a.page)).toHaveAttribute("data-decision-list-total", "19");
  await expect(row(a.page, first)).toHaveCount(0);
  await expect(row(a.page, second)).toBeVisible();

  // At its due time, Jan 2, 11:00 AM ET, Today surfaces it once.
  await setClock(a.page, JAN_2_11AM);
  await a.page.goto("/today");
  await expect(a.page.locator(`[data-today-work] [data-lead-row="${first}"]`)).toHaveCount(1);
  await expect(a.page.locator(`[data-lead-row="${first}"]`)).toHaveCount(1);
  await a.page.screenshot({ path: test.info().outputPath("2b-today-at-due-time.png") });

  // Back at 11:50 AM Jan 1: close the third with a reason; 37 → 36, 48 → 47.
  await setClock(a.page, NOW);
  await a.page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization");
  await row(a.page, third).locator('[data-decision-action="close"]').click();
  await row(a.page, third).locator('[data-decision-close-status="closed_for_now"]').check();
  await row(a.page, third).locator("[data-decision-close-reason]").fill("Merged with their parent organization");
  await saved(a.page, () => row(a.page, third).locator("[data-decision-save]").click());
  await expect(row(a.page, third)).toHaveCount(0);
  await expect(listTotal(a.page)).toHaveAttribute("data-decision-list-total", "18");
  await m.page.goto("/organizations?next=none");
  await expect(group(m.page, "attempted")).toHaveAttribute("data-decision-count", String(attemptedBefore + 36));
  await expect(groupsTotal(m.page)).toHaveAttribute("data-decision-total", String(before + 47));
  await a.context.close();
  await m.context.close();
});
