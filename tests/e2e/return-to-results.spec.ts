import { expect, test, type Page } from "@playwright/test";
import { expectNoHorizontalOverflow } from "./helpers/auth";
import {
  closePanel,
  expectBackAt,
  expectTotal,
  focusedRow,
  leadAt,
  leadRow,
  listQuery,
  listTotal,
  newLeadsZtoA,
  openFromRow,
  panel,
  placeNow,
  returnToResultsWalkthrough,
  rowIds,
  scrollToRow,
  scrollY,
  seedReturnToResults,
  expectSelection,
  selectedCount,
  tickedRows,
  signInTo,
  type Scenario,
  type ScenarioLead,
} from "./helpers/return-to-results";

/**
 * Unit 8.7: the remaining return-to-results path (docs/done/rep-workflow-fixes.md
 * section 7, checks 7A–7C).
 *
 * The deepest record view a list opens is the slide-over (Run 4, R10: rows
 * open the lead in the side panel only; the full record page at
 * /organizations/<id> stays for direct links, with "All organizations" back
 * to page one). Its return control is Close (and Escape, and browser Back).
 *
 * Fixture: the named seed scenario "return-to-results" (62 organizations, 46
 * New, all rep A's; src/server/scenarios/return-to-results.ts), a fresh copy
 * per test, scoped by its search prefix. Signed in as the ordinary rep A
 * unless a check needs the manager (owner filter) or rep B (another rep).
 * Nothing here reads the time of day (no due dates, agreed times or tasks in
 * the fixture); the browser's clock is pinned to the Working rules' instant
 * anyway.
 */

const FIXED_NOW = new Date("2027-01-01T16:50:00Z"); // January 1, 2027, 11:50 AM ET

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(FIXED_NOW);
});

function scoped(scenario: Scenario, extra: Record<string, string> = {}): string {
  return new URLSearchParams({ q: scenario.prefix, ...extra }).toString();
}

/** Ticks one status in the list's Status filter, as a rep does. */
async function applyFilter(page: Page, menu: "Status" | "Rep", label: string) {
  await filterBar(page).getByRole("button", { name: menu, exact: true }).click();
  // The filters live in the address: the box shows ticked once the list has moved there.
  const box = page.getByRole("group", { name: menu }).getByRole("checkbox", { name: label, exact: true });
  await box.click();
  await expect(box).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("group", { name: menu })).toHaveCount(0);
}

/** The list's search and filter chips (the table's column headers have buttons named Status and Rep too). */
function filterBar(page: Page) {
  return page.locator('[data-tour="list-filters"]');
}

/** Sorts by organization, Z to A: the column header on a computer; phones have no header row, so the address. */
async function sortZtoA(page: Page, isMobile: boolean) {
  if (isMobile) {
    const url = new URL(page.url());
    url.searchParams.set("sort", "organization");
    url.searchParams.set("dir", "desc");
    await page.goto(url.pathname + url.search);
  } else {
    const header = page.getByRole("columnheader", { name: "Organization" }).getByRole("button");
    await header.click();
    await expect(page).toHaveURL(/sort=organization/);
    await expect(page.getByRole("columnheader", { name: "Organization" })).toHaveAttribute("aria-sort", "ascending");
    await header.click();
    await expect(page).toHaveURL(/dir=desc/);
  }
  await expect(page.locator("table caption")).toHaveText(/sorted by organization/);
}

/** Logs "No answer" from the open slide-over (one click; takes a New lead out of the New filter). */
async function logNoAnswer(page: Page) {
  await panel(page).getByRole("button", { name: "No answer", exact: true }).first().click();
}

/**
 * Records every total the list line shows from now on, to prove the count changes once. Kept in sessionStorage
 * and installed on every page load too, so a reload by the dev server (it reloads pages while it compiles)
 * can't hide a number.
 */
async function watchTotals(page: Page) {
  const install = () => {
    const KEY = "r7:totals";
    const note = () => {
      const line = [...document.querySelectorAll('p[aria-live="polite"]')].find((p) => /^(No leads|\d+ leads?)/.test(p.textContent ?? ""));
      if (!line) return;
      const total = (line.textContent ?? "").match(/^(No leads|\d+)/)?.[1] ?? "?";
      const seen = JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[];
      if (seen[seen.length - 1] !== total) sessionStorage.setItem(KEY, JSON.stringify([...seen, total]));
    };
    note();
    new MutationObserver(note).observe(document, { characterData: true, childList: true, subtree: true });
  };
  await page.addInitScript(install);
  await page.evaluate(install);
}

async function totalsSeen(page: Page): Promise<string[]> {
  return page.evaluate(() => JSON.parse(sessionStorage.getItem("r7:totals") ?? "[]") as string[]);
}

/** The ids the list should show, in order. */
const ids = (leads: ScenarioLead[]) => leads.map((l) => l.leadId);

test.describe("7A · rep walkthrough", () => {
  test("7A Organizations: New, sorted and scrolled; Close returns to the same 46, filter, scroll and focus; All organizations starts over at 62 from the top", async ({
    page,
    isMobile,
  }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await page.goto(`/organizations?${scoped(s)}`);
    await expectTotal(page, 62);

    await applyFilter(page, "Status", "New");
    await expect(page).toHaveURL(/status=new/);
    await expectTotal(page, 46);
    await sortZtoA(page, isMobile);
    await expect.poll(() => rowIds(page)).toEqual(ids(newLeadsZtoA(s)));

    // A known lead well down the list: Org 10, the 39th of the 46 from Z to A.
    const known = leadAt(s, 10);
    const before = await returnToResultsWalkthrough(page, { lead: known, total: 46, tick: leadAt(s, 11) });
    expect(before.query).toEqual([`dir=desc`, `q=${s.prefix}`, `sort=organization`, `status=new`].sort());

    // A deliberate reset: the full record (the one record view deeper than the panel, for direct links) and its
    // "All organizations" link go back to page one of every organization, with no filter, from the top.
    await page.goto(`/organizations/${known.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: known.name })).toBeVisible();
    await page.getByRole("link", { name: "All organizations" }).click();
    await expect(page).toHaveURL(/\/organizations$/);
    await expect(filterBar(page).getByRole("button", { name: "Status", exact: true })).toBeVisible();
    expect(await scrollY(page)).toBe(0);
    // Within the scenario, that is all 62 (the server has other tests' organizations too).
    await page.getByRole("searchbox").fill(s.prefix);
    await expect.poll(() => listQuery(page.url())).toEqual([`q=${s.prefix}`]);
    await expectTotal(page, 62);
    expect(await scrollY(page)).toBe(0);
  });

  test("7A Interested Leads: filtered, sorted and scrolled; Close returns to the same rows, filter, scroll and focus", async ({ page, isMobile }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await page.goto(`/interested?${scoped(s)}`);
    await expectTotal(page, 16);
    await applyFilter(page, "Status", "Interested");
    await expect(page).toHaveURL(/status=interested/);
    await expectTotal(page, 16);
    await sortZtoA(page, isMobile);
    const interested = s.leads.filter((l) => l.status === "interested").reverse();
    await expect.poll(() => rowIds(page)).toEqual(ids(interested));
    // Org 08: the 15th of the 16, near the bottom.
    await returnToResultsWalkthrough(page, { lead: leadAt(s, 8), total: 16, tick: leadAt(s, 12) });
  });

  // Unit 8.2 (cloud lane A) is building "My leads needing a decision" at the same time. When it lands, point
  // DECISION_LIST at its list (it must draw rows with data-lead-row and open the lead from a data-lead-open
  // button, the lead-sequence contract) and turn this on; the helper is the same one the two lists above use.
  test.fixme("7A the decision list (pending unit 8.2): Close returns to the same rows, filter, scroll and focus", async ({ page }) => {
    const DECISION_LIST = "/organizations?decision=mine"; // placeholder until 8.2 names it
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await page.goto(`${DECISION_LIST}&${scoped(s)}`);
    await returnToResultsWalkthrough(page, { lead: leadAt(s, 10), total: 46, tick: leadAt(s, 11) });
  });
});

test.describe("7B · refresh and browser history", () => {
  test("7B row 48 closes in place; row 2 of page two survives a reload and closes to page two; no history loop", async ({ page }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await page.goto(`/organizations?${scoped(s, { sort: "organization" })}`);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 1 of 2/);
    await expect.poll(() => rowIds(page)).toEqual(ids(s.leads.slice(0, 50)));

    const row48 = leadAt(s, 48);
    await scrollToRow(page, row48.leadId);
    const onPageOne = await placeNow(page, 62, row48.leadId);
    await openFromRow(page, row48);
    await closePanel(page);
    await expectBackAt(page, onPageOne);

    await page.getByRole("button", { name: "Next page" }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 2 of 2/);
    await expect.poll(() => rowIds(page)).toEqual(ids(s.leads.slice(50)));

    const row52 = leadAt(s, 52); // row 2 on page two
    // The selection: rows 1 and 3 of page two ticked.
    const ticked = [leadAt(s, 51).leadId, leadAt(s, 53).leadId];
    for (const id of ticked) await leadRow(page, id).getByRole("checkbox").check();
    await expectSelection(page, ticked, "2 leads selected");
    await openFromRow(page, row52);
    await expect(panel(page)).toContainText("Lead 2 of 12");
    await page.reload();
    await expect(panel(page)).toHaveAttribute("aria-label", row52.name);
    await expect(panel(page)).toContainText("Lead 2 of 12");
    await expect(page).toHaveURL(/page=2/);
    await expect(selectedCount(page)).toHaveText("2 leads selected");
    await closePanel(page);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 2 of 2/);
    await expect.poll(() => rowIds(page)).toEqual(ids(s.leads.slice(50)));
    expect(listQuery(page.url())).toEqual([`page=2`, `q=${s.prefix}`, `sort=organization`]);
    await expect.poll(() => focusedRow(page)).toBe(row52.leadId);
    await expect(leadRow(page, row52.leadId)).toBeInViewport();
    await expectSelection(page, ticked, "2 leads selected");

    // No loop: Back never brings the closed panel back; it leaves the list for Today.
    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    if (new URL(page.url()).pathname === "/organizations") {
      expect(listQuery(page.url())).toEqual([`page=2`, `q=${s.prefix}`, `sort=organization`]);
      await page.goBack();
    }
    await expect(page).toHaveURL(/\/today$/);
    await expect(panel(page)).toHaveCount(0);
  });

  test("7B Back closes and Forward reopens the same lead, on page one and on page two after a reload", async ({ page }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await page.goto(`/organizations?${scoped(s, { sort: "organization" })}`);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 1 of 2/);

    const row48 = leadAt(s, 48);
    const tick47 = leadAt(s, 47).leadId;
    await scrollToRow(page, row48.leadId);
    await leadRow(page, tick47).getByRole("checkbox").check();
    const onPageOne = await placeNow(page, 62, row48.leadId);
    await openFromRow(page, row48);
    await page.goBack();
    await expectBackAt(page, onPageOne);
    await expectSelection(page, [tick47], "1 lead selected");
    await page.goForward();
    await expect(panel(page)).toHaveAttribute("aria-label", row48.name);
    await expect(panel(page)).toContainText("Lead 48 of 50");
    await closePanel(page);
    await expectBackAt(page, onPageOne);
    await expectSelection(page, [tick47], "1 lead selected");
    // Close went back in history, so Back now leaves the list.
    await page.goBack();
    await expect(page).toHaveURL(/\/today$/);
    await page.goForward();
    await expect(panel(page)).toHaveCount(0);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 1 of 2/);
    // Back on the list after leaving it: the tick is still there.
    await expectSelection(page, [tick47], "1 lead selected");

    await page.getByRole("button", { name: "Next page" }).click();
    await expect(page).toHaveURL(/page=2/);
    const row52 = leadAt(s, 52);
    await openFromRow(page, row52);
    await page.reload();
    await expect(panel(page)).toHaveAttribute("aria-label", row52.name);
    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 2 of 2/);
    expect(listQuery(page.url())).toEqual([`page=2`, `q=${s.prefix}`, `sort=organization`]);
    await page.goForward();
    await expect(panel(page)).toHaveAttribute("aria-label", row52.name);
    await expect(panel(page)).toContainText("Lead 2 of 12");
    await closePanel(page);
    await expect.poll(() => rowIds(page)).toEqual(ids(s.leads.slice(50)));
    await expect.poll(() => focusedRow(page)).toBe(row52.leadId);
    // The tick on page one is kept through all of it (the selection spans pages).
    await page.getByRole("button", { name: "Previous page" }).click();
    await expect(page).not.toHaveURL(/page=2/);
    await expectSelection(page, [tick47], "1 lead selected");
  });

  test("7B an owner filter (manager) and a saved view (rep) keep the row, order, page and selection through a reload; rep B gets none of it", async ({
    page,
    browser,
  }) => {
    const s = await seedReturnToResults(page.request);

    // The manager, with the Rep filter on rep A.
    await signInTo(page, s.manager.email);
    await page.goto(`/organizations?${scoped(s, { sort: "organization" })}`);
    await applyFilter(page, "Rep", s.repA.name);
    await expect(page).toHaveURL(new RegExp(`rep=${s.repA.id}`));
    await expect(listTotal(page)).toHaveText(/^62 leads, page 1 of 2/);
    const row48 = leadAt(s, 48);
    await scrollToRow(page, row48.leadId);
    // The selection: every one of the 62 that match, across both pages.
    await leadRow(page, leadAt(s, 49).leadId).getByRole("checkbox").check();
    await page.getByRole("region", { name: "Selected leads" }).locator("[data-select-all-matching]").click();
    await expect(selectedCount(page)).toHaveText("62 leads selected (all matching)");
    await scrollToRow(page, row48.leadId);
    const filtered = await placeNow(page, 62, row48.leadId);
    await openFromRow(page, row48);
    await page.reload();
    await expect(panel(page)).toHaveAttribute("aria-label", row48.name);
    await expect(panel(page)).toContainText("Lead 48 of 50");
    await closePanel(page);
    await expect.poll(() => listQuery(page.url())).toEqual(filtered.query);
    await expect.poll(() => rowIds(page)).toEqual(filtered.ids);
    await expect.poll(() => focusedRow(page)).toBe(row48.leadId);
    await expect(leadRow(page, row48.leadId)).toBeInViewport();
    await expectSelection(page, filtered.ids, "62 leads selected (all matching)");
    // Back and Forward with the filter on: the same row, order and selection.
    await openFromRow(page, row48);
    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(() => listQuery(page.url())).toEqual(filtered.query);
    await expect.poll(() => focusedRow(page)).toBe(row48.leadId);
    await page.goForward();
    await expect(panel(page)).toHaveAttribute("aria-label", row48.name);
    await closePanel(page);
    await expect.poll(() => rowIds(page)).toEqual(filtered.ids);
    await expectSelection(page, filtered.ids, "62 leads selected (all matching)");
    // Another filter is another list: the selection is dropped, as before (it doesn't come back with the filter).
    // (By keyboard: on a phone the sticky selection bar sits over the filter chips.)
    await filterBar(page).getByRole("button", { name: /^Rep: / }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("group", { name: "Rep" }).getByRole("button", { name: "Clear", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page).not.toHaveURL(/rep=/);
    await expect(selectedCount(page)).toHaveCount(0);
    await expect.poll(() => tickedRows(page)).toEqual([]);
    await applyFilter(page, "Rep", s.repA.name);
    await expect(listTotal(page)).toHaveText(/^62 leads, page 1 of 2/);
    await expect(selectedCount(page)).toHaveCount(0);

    // Rep A, with a saved view of New, Z to A.
    const rep = await browser.newContext();
    try {
      const a = await rep.newPage();
      await a.clock.setFixedTime(FIXED_NOW);
      await signInTo(a, s.repA.email);
      await a.goto(`/organizations?${scoped(s, { status: "new", sort: "organization", dir: "desc" })}`);
      await expectTotal(a, 46);
      await a.getByRole("button", { name: /^Saved views/ }).click();
      await a.getByPlaceholder("e.g. My overdue calls").fill("New Z to A");
      await a.getByRole("button", { name: "Save view" }).click();
      await a.keyboard.press("Escape");
      await a.goto("/organizations");
      await a.getByRole("button", { name: /^Saved views/ }).click();
      await a.getByRole("group", { name: "Saved views" }).getByRole("button", { name: "New Z to A", exact: true }).click();
      await expect(a).toHaveURL(/status=new/);
      await expectTotal(a, 46);
      await expect.poll(() => rowIds(a)).toEqual(ids(newLeadsZtoA(s)));
      const known = leadAt(s, 10);
      const tick = leadAt(s, 11).leadId;
      await scrollToRow(a, known.leadId);
      await leadRow(a, tick).getByRole("checkbox").check();
      const viewPlace = await placeNow(a, 46, known.leadId);
      await openFromRow(a, known);
      await a.reload();
      await expect(panel(a)).toHaveAttribute("aria-label", known.name);
      await closePanel(a);
      await expect.poll(() => listQuery(a.url())).toEqual(viewPlace.query);
      await expect.poll(() => rowIds(a)).toEqual(viewPlace.ids);
      await expect.poll(() => focusedRow(a)).toBe(known.leadId);
      await expect(leadRow(a, known.leadId)).toBeInViewport();
      await expectSelection(a, [tick], "1 lead selected");
      // Back and Forward from the saved view: the same row, order and selection.
      await openFromRow(a, known);
      await a.goBack();
      await expect(panel(a)).toHaveCount(0);
      await expect.poll(() => listQuery(a.url())).toEqual(viewPlace.query);
      await expect.poll(() => focusedRow(a)).toBe(known.leadId);
      await a.goForward();
      await expect(panel(a)).toHaveAttribute("aria-label", known.name);
      await closePanel(a);
      await expect.poll(() => rowIds(a)).toEqual(viewPlace.ids);
      await expectSelection(a, [tick], "1 lead selected");
      // Another list (every organization in the scenario), then the saved view again: the selection was dropped.
      await a.goto(`/organizations?${scoped(s)}`);
      await expectTotal(a, 62);
      await expect(selectedCount(a)).toHaveCount(0);
      await a.getByRole("button", { name: /^Saved views/ }).click();
      await a.getByRole("group", { name: "Saved views" }).getByRole("button", { name: "New Z to A", exact: true }).click();
      await expect(a).toHaveURL(/status=new/);
      await expectTotal(a, 46);
      await expect.poll(() => tickedRows(a)).toEqual([]);
      await expect(selectedCount(a)).toHaveCount(0);
    } finally {
      await rep.close();
    }

    // Rep B: none of rep A's rows, by list or by address.
    const other = await browser.newContext();
    try {
      const b = await other.newPage();
      await signInTo(b, s.repB.email);
      await b.goto(`/organizations?${scoped(s)}`);
      await expectTotal(b, 0);
      await b.goto(`/organizations?${scoped(s)}&lead=${row48.leadId}`);
      await expect(panel(b)).toContainText("no longer exists or isn't yours to see");
      await expect(panel(b)).not.toContainText(row48.name);
    } finally {
      await other.close();
    }
  });
});

test.describe("7C · changed membership", () => {
  async function newZtoA(page: Page, s: Scenario) {
    await page.goto(`/organizations?${scoped(s, { status: "new", sort: "organization", dir: "desc" })}`);
    await expectTotal(page, 46);
    await expect.poll(() => rowIds(page)).toEqual(ids(newLeadsZtoA(s)));
  }

  test("7C a resolved lead leaves the filter: the count drops once, its selection clears, the panel and then the focus move to the next row", async ({
    page,
  }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await newZtoA(page, s);
    const resolved = leadAt(s, 10);
    const next = leadAt(s, 9); // the next row from Z to A
    await scrollToRow(page, resolved.leadId);
    await leadRow(page, resolved.leadId).getByRole("checkbox").check();
    await expect(selectedCount(page)).toHaveText("1 lead selected");

    await watchTotals(page);
    await openFromRow(page, resolved);
    await logNoAnswer(page);
    // The panel moves on to the next lead still in the list; the resolved row and its selection are gone.
    await expect(panel(page)).toHaveAttribute("aria-label", next.name);
    await expect(leadRow(page, resolved.leadId)).toHaveCount(0);
    await expectTotal(page, 45);
    await expect(selectedCount(page)).toHaveCount(0);

    await closePanel(page);
    await expect.poll(() => focusedRow(page)).toBe(next.leadId);
    await expect(leadRow(page, next.leadId)).toBeInViewport();
    await expectTotal(page, 45);
    await expect.poll(() => rowIds(page)).toEqual(ids(newLeadsZtoA(s).filter((l) => l.leadId !== resolved.leadId)));
    // Once: 46, then 45, never lower, and no flash of another number.
    await page.waitForTimeout(1000);
    expect(await totalsSeen(page)).toEqual(["46", "45"]);
    // Ticking a row again starts a new selection: the resolved lead isn't in it.
    await leadRow(page, next.leadId).getByRole("checkbox").check();
    await expect(selectedCount(page)).toHaveText("1 lead selected");

    await page.reload();
    await expectTotal(page, 45);
    await expect(leadRow(page, resolved.leadId)).toHaveCount(0);
  });

  test("7C a selection made across pages (Select all 46 matching) drops a lead resolved in another tab: 45 stay selected", async ({ page }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await newZtoA(page, s);
    const resolved = leadAt(s, 10);
    await scrollToRow(page, resolved.leadId);
    await leadRow(page, resolved.leadId).getByRole("checkbox").check();
    await page.getByRole("region", { name: "Selected leads" }).locator("[data-select-all-matching]").click();
    await expect(selectedCount(page)).toHaveText("46 leads selected (all matching)");

    // The same rep resolves it in another tab; this tab hears it live, with no panel open here.
    const other = await page.context().newPage();
    await other.clock.setFixedTime(FIXED_NOW);
    await other.goto(`/organizations?lead=${resolved.leadId}`);
    await expect(panel(other)).toHaveAttribute("aria-label", resolved.name);
    await logNoAnswer(other);

    await expect(leadRow(page, resolved.leadId)).toHaveCount(0);
    await expectTotal(page, 45);
    await expect(selectedCount(page)).toHaveText("45 leads selected (all matching)");
    await expect(leadRow(page, leadAt(s, 9).leadId).getByRole("checkbox")).toBeChecked();
    await other.close();
  });

  test("7C the removed row was the last one: the panel and the focus move to the row before it", async ({ page }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    await newZtoA(page, s);
    const last = leadAt(s, 1); // Org 01 is last from Z to A
    const previous = leadAt(s, 2);
    await scrollToRow(page, last.leadId);
    await openFromRow(page, last);
    await expect(panel(page)).toContainText("Lead 46 of 46");
    await logNoAnswer(page);
    await expect(panel(page)).toHaveAttribute("aria-label", previous.name);
    await expect(panel(page)).toContainText("Lead 45 of 45");
    await expectTotal(page, 45);
    await closePanel(page);
    await expect.poll(() => focusedRow(page)).toBe(previous.leadId);
    await expect(leadRow(page, previous.leadId)).toBeInViewport();
  });

  test("7C the only lead of the result is resolved: the panel closes on the empty result, which takes the focus", async ({ page }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    const only = leadAt(s, 5);
    await page.goto(`/organizations?${new URLSearchParams({ q: only.name, status: "new" })}`);
    await expectTotal(page, 1);
    await openFromRow(page, only);
    await logNoAnswer(page);
    await expect(panel(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]lead=/);
    await expectTotal(page, 0);
    await expect(page.getByText("No leads match these filters")).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest("[data-lead-list-empty]") !== null)).toBe(true);
    await page.reload();
    await expectTotal(page, 0);
  });

  test("7C direct URLs with no return context: the panel closes to Organizations page one with no filter, and the full record's link goes there too", async ({
    page,
  }) => {
    const s = await seedReturnToResults(page.request);
    await signInTo(page, s.repA.email);
    const lead = leadAt(s, 33);
    const elsewhere = leadAt(s, 34);

    // The panel's address, opened straight from the address bar, for a lead that isn't on the list behind it
    // (page one of every organization, searched for another one): Close leaves that list as it is, at the top.
    await page.goto(`/organizations?${new URLSearchParams({ q: elsewhere.name, lead: lead.leadId })}`);
    await expect(panel(page)).toHaveAttribute("aria-label", lead.name);
    await expect(panel(page)).toContainText(/^Lead/);
    await expect(panel(page).locator("[data-lead-place]")).toHaveCount(0);
    await closePanel(page);
    expect(listQuery(page.url())).toEqual([`q=${elsewhere.name}`]);
    await expectTotal(page, 1);
    expect(await scrollY(page)).toBe(0);
    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/today$/);

    // The bare panel address: the list behind is Organizations page one with no filter; Close leaves it there,
    // at the lead's row if that row is on the page (no filter was kept from anywhere).
    await page.goto(`/organizations?lead=${lead.leadId}`);
    await expect(panel(page)).toHaveAttribute("aria-label", lead.name);
    await closePanel(page);
    await expect(page).toHaveURL(/\/organizations$/);
    await expect(filterBar(page).getByRole("button", { name: "Status", exact: true })).toBeVisible();
    if ((await leadRow(page, lead.leadId).count()) > 0) {
      await expect.poll(() => focusedRow(page)).toBe(lead.leadId);
      await expect(leadRow(page, lead.leadId)).toBeInViewport();
    }
    // Close didn't step back out of the app, and Back doesn't reopen the panel.
    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/today$/);

    // The full record's address.
    await page.goto(`/organizations/${lead.organizationId}`);
    await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
    await page.getByRole("link", { name: "All organizations" }).click();
    await expect(page).toHaveURL(/\/organizations$/);
    expect(await scrollY(page)).toBe(0);
  });
});

test("7A–7C fit a 390 px screen: the list after Close, and the list that has just emptied", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const s = await seedReturnToResults(page.request);
  await signInTo(page, s.repA.email);
  await page.goto(`/organizations?${scoped(s, { status: "new", sort: "organization", dir: "desc" })}`);
  await expectTotal(page, 46);
  const known = leadAt(s, 10);
  await scrollToRow(page, known.leadId);
  await openFromRow(page, known);
  await expectNoHorizontalOverflow(page);
  await closePanel(page);
  await expect.poll(() => focusedRow(page)).toBe(known.leadId);
  await expectNoHorizontalOverflow(page);

  const only = leadAt(s, 5);
  await page.goto(`/organizations?${new URLSearchParams({ q: only.name, status: "new" })}`);
  await openFromRow(page, only);
  await logNoAnswer(page);
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByText("No leads match these filters")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
