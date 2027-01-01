import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { DEFAULT_TEST_NOW, setClock } from "./helpers/clock";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2): the rep walkthrough
 * of the 38 previously called leads with nothing scheduled, in the browser,
 * on a phone and on a desktop, at the Working rules' clock (Jan 1, 2027,
 * 11:50 AM ET).
 *
 * Each test seeds its own copy of the "decision-list" scenario (49 leads
 * without a next step plus 13 controls, a manager, rep A and rep B; POST
 * /api/test/scenario) under its own key, beside the shared mock data. So the
 * team-wide figures on Overview and Organizations include other tests' leads:
 * the manager's walkthrough clicks through Overview's real link, then narrows
 * to the scenario's import batch to check the exact 49 / 38. The exact
 * unscoped figures are asserted on a database holding only the scenario in
 * tests/unit/decision-list.test.ts.
 *
 * - 2A: manager Overview → No next step → Previously called → 38 distinct ids;
 *   rep A's list from Today is 20, rep B's 18; search; sort by last contact;
 *   a previously contacted lead still New; the Review queue is reachable.
 * - 2B: rep A schedules Jan 2, 11 AM ET with Save and next (20 → 19; team
 *   38 → 37, No next step 49 → 48), the lead is future work after a reload,
 *   closes a second with a reason (37 → 36), and cancels a third (no write).
 * - 2C: someone else decides first in another session: the live refresh
 *   keeps the open draft, and the save is refused with the current owner
 *   and step.
 * - 2D: a contact stop made in a second session wins over the open draft.
 * - 2E: recover an overdue step, open the specific Review item (alone on
 *   Review) and come back.
 * - 2F: more than one page (Save and next on a page's last row moves to the
 *   next page's first; the list's last row moves back to the one before), and
 *   the empty state after the last lead.
 * - No sideways scrolling.
 */

interface Scenario {
  key: string;
  batchId: string;
  prefix: string;
  manager: { id: string; email: string };
  repA: { id: string; email: string };
  repB: { id: string; email: string };
  leads: Record<string, string>;
  names: Record<string, string>;
  items: Record<string, string>;
  groups: { attemptedA: string[]; attemptedB: string[]; staleStep: string[]; reviewItem: string[] };
}

async function seed(page: Page, testInfo: TestInfo, extra: Record<string, unknown> = {}): Promise<Scenario> {
  const key = `e2e-${testInfo.project.name}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  const response = await page.request.post("/api/test/scenario", { data: { name: "decision-list", key, ...extra } });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as Scenario;
}

async function signIn(page: Page, email: string) {
  await setClock(page, DEFAULT_TEST_NOW);
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today/);
}

async function otherSession(browser: Browser, page: Page, email: string): Promise<Page> {
  const viewport = page.viewportSize() ?? { width: 1366, height: 900 };
  const context = await browser.newContext({ viewport, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 });
  const other = await context.newPage();
  await signIn(other, email);
  return other;
}

function rows(page: Page): Locator {
  return page.locator("li[data-decision-row]");
}

function row(page: Page, leadId: string): Locator {
  return page.locator(`li[data-decision-row="${leadId}"]`);
}

async function rowIds(page: Page): Promise<string[]> {
  return rows(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-decision-row") ?? ""));
}

async function tableIds(page: Page): Promise<string[]> {
  return page.locator("tr[data-lead-row]").evaluateAll((els) => els.map((el) => el.getAttribute("data-lead-row") ?? ""));
}

function listTotal(page: Page): Locator {
  return page.locator("[data-decision-list-total]");
}

test.describe("2A: the 38 previously called leads", () => {
  test("a manager goes Overview → Leads without a next step → Previously called, and gets exactly the 38", async ({ page }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.manager.email);

    await page.goto("/overview");
    const team = page.locator('tr[data-row="team"]');
    await team.getByRole("link", { name: /^Leads without a next step, whole team/ }).click();
    await expect(page).toHaveURL(/\/organizations\?next=none$/);
    const groups = page.locator("[data-decision-groups]");
    await expect(groups).toBeVisible();
    await groups.locator('a[data-decision-reason="attempted"]').click();
    await expect(page).toHaveURL(/next=none&reason=attempted/);
    await expect(groups.locator('a[data-decision-reason="attempted"]')).toHaveAttribute("aria-current", "true");

    // The same link narrowed to this scenario's import: the 49 and the 38, exactly.
    await page.goto(`/organizations?next=none&reason=attempted&batch=${sc.batchId}`);
    await expect(page.locator("[data-decision-groups] [data-decision-total]")).toHaveAttribute("data-decision-total", "49");
    await expect(groups.locator('a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "38");
    for (const [reason, n] of [["stale_step", "3"], ["no_owner", "2"], ["review_item", "2"], ["stale_agreement", "1"], ["nurture", "3"]]) {
      await expect(groups.locator(`a[data-decision-reason="${reason}"]`)).toHaveAttribute("data-decision-count", n);
    }
    await expect(page.getByText(/^38 leads/)).toBeVisible();
    const expected = [...sc.groups.attemptedA, ...sc.groups.attemptedB].map((l) => sc.leads[l]).sort();
    await expect.poll(async () => (await tableIds(page)).sort()).toEqual(expected);

    // The decision list for everyone, searched to this scenario: the same 38.
    await page.goto(`/organizations/decisions?owner=all&reason=attempted&q=${encodeURIComponent(sc.prefix)}`);
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "38");
    expect((await rowIds(page)).sort()).toEqual(expected);
    await expect(page.locator("[data-decision-preview]")).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // The separate Review queue stays reachable.
    await page.locator("[data-decision-review-link]").click();
    await expect(page).toHaveURL(/\/review$/);
    await expect(page.getByRole("heading", { name: "Review", level: 1 })).toBeVisible();
  });

  test("on a database holding only the scenario, Overview's team number is exactly 49 and Previously called exactly 38", async ({ page }, testInfo) => {
    // Run alone on a fresh server without the mock data:
    // DECISION_ISOLATED=1 npx playwright test tests/e2e/decision-list.spec.ts --project=desktop --no-deps -g "only the scenario"
    test.skip(process.env.DECISION_ISOLATED !== "1", "needs a server holding only this scenario (DECISION_ISOLATED=1, --no-deps)");
    const sc = await seed(page, testInfo);
    await signIn(page, sc.manager.email);
    await page.goto("/overview");
    const link = page.locator('tr[data-row="team"]').getByRole("link", { name: /^Leads without a next step, whole team/ });
    await expect(link).toHaveAttribute("data-follow-up-number", "49");
    await link.click();
    await expect(page.getByText(/^49 leads/)).toBeVisible();
    await page.locator('[data-decision-groups] a[data-decision-reason="attempted"]').click();
    await expect(page).toHaveURL(/next=none&reason=attempted/);
    await expect(page.getByText(/^38 leads/)).toBeVisible();
    const expected = [...sc.groups.attemptedA, ...sc.groups.attemptedB].map((l) => sc.leads[l]).sort();
    await expect.poll(async () => (await tableIds(page)).sort()).toEqual(expected);
  });

  test("rep A reaches their own 20 from Today; search and sort by last contact; a called lead still New shows its history", async ({ page }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repA.email);

    const card = page.locator('[data-today-decisions="me"]');
    await expect(card.locator('a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "20");
    await card.locator('a[data-decision-reason="attempted"]').click();
    await expect(page).toHaveURL(/\/organizations\/decisions\?owner=me&reason=attempted/);
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "20");
    expect((await rowIds(page)).sort()).toEqual(sc.groups.attemptedA.map((l) => sc.leads[l]).sort());
    await expectNoHorizontalOverflow(page);

    // Sort by last contact, newest first.
    await page.locator("[data-decision-sort]").selectOption("last_contact:desc");
    await expect(page).toHaveURL(/sort=last_contact&dir=desc|dir=desc/);
    await expect
      .poll(async () => {
        const times = await page.locator("[data-decision-last-contact]").evaluateAll((els) => els.map((el) => Date.parse(el.getAttribute("data-decision-last-contact") ?? "")));
        return times.length === 20 && times.every((t, i) => i === 0 || times[i - 1] >= t);
      })
      .toBe(true);

    // Search.
    await page.locator("[data-decision-search]").fill("ATT-A07");
    await page.locator("[data-decision-search]").press("Enter");
    await expect(rows(page)).toHaveCount(1);
    await expect(row(page, sc.leads["ATT-A07"])).toBeVisible();

    // A previously contacted lead still labeled New: its logged outcome and where it's recorded.
    await page.goto("/organizations/decisions?owner=me&reason=attempted&q=ATT-A03");
    const a03 = row(page, sc.leads["ATT-A03"]);
    await expect(a03).toContainText("Status New");
    await expect(a03.locator("[data-decision-outcome]")).toHaveText("No answer");
    await expect(a03).toContainText("Outcome logged in the CRM");
    await expect(a03.locator("[data-decision-assigned]")).not.toHaveAttribute("data-decision-assigned", "");
    // A call with no disposition says so.
    await page.goto("/organizations/decisions?owner=me&reason=attempted&q=ATT-A02");
    await expect(row(page, sc.leads["ATT-A02"]).locator("[data-decision-outcome]")).toHaveText("Outcome unknown");
    await expect(row(page, sc.leads["ATT-A02"]).locator('[data-decision-action="history"]')).toBeVisible();
  });

  test("rep B's own list is 18, and B never sees A's leads", async ({ page }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repB.email);
    await expect(page.locator('[data-today-decisions="me"] a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "18");
    // Even asking for everyone's, a rep gets their own.
    await page.goto("/organizations/decisions?owner=all&reason=attempted");
    await expect(page.locator("[data-decision-scope]")).toHaveAttribute("data-decision-scope", "me");
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "18");
    expect((await rowIds(page)).sort()).toEqual(sc.groups.attemptedB.map((l) => sc.leads[l]).sort());
    await expect(page.locator("[data-decision-owner]")).toHaveCount(0);
  });
});

test.describe("2B: working the list", () => {
  test("rep A schedules one for Jan 2, 11 AM ET with Save and next, closes one with a reason, cancels one", async ({ page, browser }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repA.email);
    await page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization");
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "20");
    const order = await rowIds(page);
    const [first, second, third, fourth] = order;
    const names = Object.fromEntries(Object.entries(sc.leads).map(([label, id]) => [id, sc.names[label]]));

    // Schedule the first: Call, Jan 2, 11:00 AM ET, Save and next.
    await row(page, first).locator('[data-decision-action="schedule"]').click();
    const form = row(page, first).locator('[data-decision-form="schedule"]');
    await form.locator('[data-decision-channel="call"]').check();
    await form.locator("[data-decision-date]").fill("2027-01-02");
    await form.locator("[data-decision-time]").fill("11:00");
    await expect(form.locator("[data-decision-preview-line]")).toContainText("due Jan 2, 2027, 11:00 AM ET");
    await form.locator("[data-decision-save-next]").click();
    await expect(row(page, first)).toHaveCount(0);
    // The next eligible row in the original order is focused, with its form open.
    await expect(row(page, second).locator('[data-decision-form="schedule"]')).toBeVisible();
    await expect(row(page, second).locator("[data-decision-focus]")).toBeFocused();
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "19");
    await expect(page.locator('button[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "19");

    // The manager's figures for this scenario: the team 38 → 37, No next step 49 → 48.
    const manager = await otherSession(browser, page, sc.manager.email);
    await manager.goto(`/organizations?next=none&batch=${sc.batchId}`);
    await expect(manager.locator("[data-decision-groups] [data-decision-total]")).toHaveAttribute("data-decision-total", "48");
    await expect(manager.locator('[data-decision-groups] a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "37");

    // Cancel on the second: nothing is written, the row stays.
    await row(page, second).locator("[data-decision-cancel]").click();
    await expect(row(page, second).locator('[data-decision-form="schedule"]')).toHaveCount(0);
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "19");

    // After a reload, the scheduled lead is future work: not in the list, its task on the record.
    await page.reload();
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "19");
    await expect(row(page, first)).toHaveCount(0);
    await expect(row(page, second)).toBeVisible();
    await page.goto(`/organizations?q=${encodeURIComponent(names[first])}`);
    await expect(page.locator(`tr[data-lead-row="${first}"]`)).toContainText("Follow-up call");

    // Close the third with a reason: Closed for now.
    await page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization");
    await row(page, third).locator('[data-decision-action="close"]').click();
    const close = row(page, third).locator('[data-decision-form="close"]');
    await close.locator('[data-decision-close-status="closed_for_now"]').check();
    await close.locator("[data-decision-save]").click();
    await expect(row(page, third).locator("[data-decision-error]")).toContainText("Say why");
    await close.locator("[data-decision-close-reason]").fill("Merged with their parent organization");
    await close.locator("[data-decision-save]").click();
    await expect(row(page, third)).toHaveCount(0);
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "18");
    await manager.reload();
    await expect(manager.locator('[data-decision-groups] a[data-decision-reason="attempted"]')).toHaveAttribute("data-decision-count", "36");
    await expect(manager.locator("[data-decision-groups] [data-decision-total]")).toHaveAttribute("data-decision-total", "47");

    // The untouched second and fourth are still there after a reload (the cancel wrote nothing).
    await page.reload();
    await expect(row(page, second)).toBeVisible();
    await expect(row(page, fourth)).toBeVisible();
    await manager.context().close();
  });
});

test.describe("2C and 2E: conflicts and the other reasons", () => {
  test("a stale draft is kept with the current owner and step when someone else decided first", async ({ page, browser }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repB.email);
    const target = sc.leads["ATT-B01"];
    await page.goto(`/organizations/decisions?owner=me&reason=attempted&q=${encodeURIComponent(sc.names["ATT-B01"])}`);
    await row(page, target).locator('[data-decision-action="schedule"]').click();
    const form = row(page, target).locator('[data-decision-form="schedule"]');
    await form.locator("[data-decision-date]").fill("2027-01-04");
    await form.locator("[data-decision-time]").fill("09:30");
    await form.locator("[data-decision-note]").fill("Ask about the spring program");

    // Meanwhile the manager schedules it in another session.
    const manager = await otherSession(browser, page, sc.manager.email);
    await manager.goto(`/organizations/decisions?owner=all&reason=attempted&q=${encodeURIComponent(sc.names["ATT-B01"])}`);
    await row(manager, target).locator('[data-decision-action="schedule"]').click();
    await row(manager, target).locator("[data-decision-date]").fill("2027-01-02");
    await row(manager, target).locator("[data-decision-time]").fill("11:00");
    await row(manager, target).locator("[data-decision-save]").click();
    await expect(row(manager, target)).toHaveCount(0);
    await manager.context().close();

    // The rep's page hears about it live and refreshes; the lead leaves the server's list, but the open draft stays.
    await expect(row(page, target).locator("[data-decision-changed]")).toBeVisible();
    await expect(form.locator("[data-decision-note]")).toHaveValue("Ask about the spring program");
    await form.locator("[data-decision-save]").click();
    const error = row(page, target).locator("[data-decision-error]");
    await expect(error).toContainText("now has “Follow-up call” due Jan 2, 2027, 11:00 AM ET, owned by");
    await expect(error).toContainText("nothing was saved");
    // The draft and the row stay where they were.
    await expect(form.locator("[data-decision-note]")).toHaveValue("Ask about the spring program");
    await expect(form.locator("[data-decision-date]")).toHaveValue("2027-01-04");
  });

  test("2D: a contact stop made in a second session wins over the open draft; nothing is scheduled", async ({ page, browser }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repA.email);
    const target = sc.leads["ATT-A09"];
    await page.goto(`/organizations/decisions?owner=me&reason=attempted&q=${encodeURIComponent(sc.names["ATT-A09"])}`);
    await row(page, target).locator('[data-decision-action="schedule"]').click();
    const form = row(page, target).locator('[data-decision-form="schedule"]');
    await form.locator("[data-decision-date]").fill("2027-01-02");
    await form.locator("[data-decision-time]").fill("11:00");

    // The same rep, in a second session, marks the lead do not call from its panel.
    const second = await otherSession(browser, page, sc.repA.email);
    await second.goto(`/organizations?q=${encodeURIComponent(sc.names["ATT-A09"])}&lead=${target}`);
    const outcomes = second.locator(`[data-outcome-buttons="${target}"]`).first();
    await outcomes.locator('[data-outcome="do_not_call"]').click();
    await second.locator('[data-outcome-details="do_not_call"]').getByRole("button", { name: "Mark do not call" }).click();
    await expect(second.getByRole("note", { name: "Do not call" }).first()).toBeVisible();
    await second.context().close();

    // The stale draft is refused with the stop; the draft stays; nothing was scheduled.
    await form.locator("[data-decision-save]").click();
    await expect(row(page, target).locator("[data-decision-error]")).toContainText("do not call");
    await expect(form.locator("[data-decision-date]")).toHaveValue("2027-01-02");
    await page.goto(`/organizations?q=${encodeURIComponent(sc.names["ATT-A09"])}`);
    await expect(page.locator(`tr[data-lead-row="${target}"]`)).not.toContainText("Follow-up call");
  });

  test("recover an overdue step once; open a Review item and come back to the list", async ({ page }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repA.email);
    await page.goto("/organizations/decisions?owner=me&reason=stale_step");
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "2");
    const os1 = row(page, sc.leads.OS1);
    await expect(os1).toContainText("Stored step “Day 3 follow-up call” was due Dec 28, 2026");
    await os1.locator('[data-decision-action="recover"]').click();
    await expect(os1).toHaveCount(0);
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "1");
    await page.reload();
    await expect(row(page, sc.leads.OS1)).toHaveCount(0);

    await page.goto("/organizations/decisions?owner=me&reason=review_item");
    const ri1 = row(page, sc.leads.RI1);
    await ri1.locator('[data-decision-action="review-item"]').click();
    // That one item, alone on Review, then back to the list.
    await expect(page).toHaveURL(new RegExp(`/review\\?item=${sc.items.RI1}&from=`));
    await expect(page.locator("[data-review-item]")).toHaveCount(1);
    await expect(page.locator(`[data-review-item="${sc.items.RI1}"]`)).toBeVisible();
    await page.locator("[data-decision-return]").click();
    await expect(page).toHaveURL(/\/organizations\/decisions\?owner=me&reason=review_item/);
    await expect(row(page, sc.leads.RI1)).toBeVisible();
  });

  test("more than one page: Save and next on a page's last row moves to the next page's first; the list's last row moves back", async ({ page }, testInfo) => {
    const sc = await seed(page, testInfo, { extraAttempted: 40 });
    await signIn(page, sc.repA.email);
    await page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization");
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "60");
    await expect(rows(page)).toHaveCount(50);
    const pageOne = await rowIds(page);
    const last = pageOne[49];
    await page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization&page=2");
    const nextPageFirst = (await rowIds(page))[0];
    await page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization");
    await row(page, last).locator('[data-decision-action="schedule"]').click();
    await row(page, last).locator("[data-decision-date]").fill("2027-01-02");
    await row(page, last).locator("[data-decision-time]").fill("11:00");
    await row(page, last).locator("[data-decision-save-next]").click();
    await expect(row(page, last)).toHaveCount(0);
    // The refresh brings the next page's first lead onto this page, focused, with the same form open.
    await expect(row(page, nextPageFirst).locator('[data-decision-form="schedule"]')).toBeVisible();
    await expect(row(page, nextPageFirst).locator("[data-decision-focus]")).toBeFocused();
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "59");
    await row(page, nextPageFirst).locator("[data-decision-cancel]").click();

    // The last lead in the whole list: after it, focus goes to the one before it.
    await page.goto("/organizations/decisions?owner=me&reason=attempted&sort=organization&page=2");
    const pageTwo = await rowIds(page);
    expect(pageTwo).toHaveLength(9);
    const final = pageTwo[8];
    await row(page, final).locator('[data-decision-action="close"]').click();
    await row(page, final).locator("[data-decision-close-reason]").fill("Duplicate of another record");
    await row(page, final).locator("[data-decision-save-next]").click();
    await expect(row(page, final)).toHaveCount(0);
    await expect(row(page, pageTwo[7]).locator("[data-decision-focus]")).toBeFocused();
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "58");
  });

  test("the last lead resolved leaves an honest empty state", async ({ page }, testInfo) => {
    const sc = await seed(page, testInfo);
    await signIn(page, sc.repB.email);
    await page.goto("/organizations/decisions?owner=me&reason=stale_agreement");
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "1");
    const sa1 = row(page, sc.leads.SA1);
    await expect(sa1).toContainText("nothing says it happened");
    await sa1.locator('[data-decision-action="schedule"]').click();
    await sa1.locator("[data-decision-date]").fill("2027-01-02");
    await sa1.locator("[data-decision-time]").fill("10:00");
    await sa1.locator("[data-decision-save-next]").click();
    await expect(page.locator("[data-decision-empty]")).toBeVisible();
    await expect(page.locator("#decision-list-title")).toBeFocused();
    await page.reload();
    await expect(listTotal(page)).toHaveAttribute("data-decision-list-total", "0");
    await expect(page.locator('button[data-decision-reason="stale_agreement"]')).toHaveAttribute("data-decision-count", "0");
  });
});
