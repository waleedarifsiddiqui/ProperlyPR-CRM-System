import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { signInAs } from "./auth";

/**
 * Unit 8.7 (docs/done/rep-workflow-fixes.md section 7, 7A–7C): helpers for
 * the return-to-results walkthroughs. The fixture is the named seed scenario
 * "return-to-results" (src/server/scenarios/return-to-results.ts): 62
 * organizations owned by rep A, 46 New and 16 Interested, named
 * `<prefix> Org 01` … `Org 62`. Searching for the prefix is the scenario's
 * whole list, so parallel tests never see each other's rows.
 *
 * The walkthrough itself (`returnToResultsWalkthrough`) only needs a list
 * that draws its rows with `data-lead-row` and opens a lead in the slide-over
 * from a button carrying `data-lead-open` (the lead sequence contract,
 * src/components/workspace/lead-sequence.tsx), so the same check runs on
 * Organizations, Interested Leads and, once unit 8.2 lands, the decision list.
 */

export interface ScenarioUser {
  id: string;
  email: string;
  name: string;
}

export interface ScenarioLead {
  leadId: string;
  organizationId: string;
  name: string;
  status: "new" | "interested";
  row: number;
}

export interface Scenario {
  token: string;
  prefix: string;
  repA: ScenarioUser;
  repB: ScenarioUser;
  manager: ScenarioUser;
  leads: ScenarioLead[];
}

function letters(n: number): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/** Loads a fresh copy of the scenario (its own people and 62 leads). */
export async function seedReturnToResults(request: APIRequestContext): Promise<Scenario> {
  const response = await request.post("/api/test/seed", { data: { scenario: "return-to-results", token: letters(12) } });
  expect(response.ok(), await response.text()).toBe(true);
  const scenario = (await response.json()) as Scenario;
  expect(scenario.leads).toHaveLength(62);
  expect(scenario.leads.filter((l) => l.status === "new")).toHaveLength(46);
  return scenario;
}

export async function signInTo(page: Page, email: string) {
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);
}

/** The scenario's lead at a 1-based row of the A-to-Z list. */
export function leadAt(scenario: Scenario, row: number): ScenarioLead {
  return scenario.leads[row - 1];
}

/** The New leads, Z to A (the order the 7A walkthrough sorts them in). */
export function newLeadsZtoA(scenario: Scenario): ScenarioLead[] {
  return scenario.leads.filter((l) => l.status === "new").reverse();
}

export function leadRow(page: Page, leadId: string): Locator {
  return page.locator(`[data-lead-row="${leadId}"]`);
}

/** The open slide-over (a native modal <dialog>). */
export function panel(page: Page): Locator {
  return page.locator("dialog[open]");
}

/** The list's "N leads" line (not the selection bar's "N leads selected"). */
export function listTotal(page: Page): Locator {
  return page.locator('p[aria-live="polite"]:not([data-selected-count])').filter({ hasText: /^(No leads|\d+ leads?)/ });
}

/**
 * The selection bar's count ("3 leads selected"). Read by its element, not its role: while the slide-over is open
 * (a modal dialog) the page behind is inert, so it has no accessible role to find.
 */
export function selectedCount(page: Page): Locator {
  return page.locator("[data-selected-count]");
}

export async function expectTotal(page: Page, total: number) {
  if (total === 0) await expect(listTotal(page)).toHaveText(/^No leads\./);
  else await expect(listTotal(page)).toHaveText(new RegExp(`^${total} leads?[,.]`));
}

/** The ids of the rows on screen, in order. */
export async function rowIds(page: Page): Promise<string[]> {
  return page.locator("[data-lead-row]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-lead-row") ?? ""));
}

export async function scrollY(page: Page): Promise<number> {
  return page.evaluate(() => Math.round(window.scrollY));
}

/** Which row has the keyboard focus (the lead id), or null when focus is outside every row. */
export async function focusedRow(page: Page): Promise<string | null> {
  return page.evaluate(() => document.activeElement?.closest("[data-lead-row]")?.getAttribute("data-lead-row") ?? null);
}

/** Scrolls the page so the lead's row sits mid-screen, and answers the scroll position. */
export async function scrollToRow(page: Page, leadId: string): Promise<number> {
  await leadRow(page, leadId).evaluate((row) => row.scrollIntoView({ block: "center" }));
  // Let the scroll settle (no smooth scrolling here, but a frame for layout).
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return scrollY(page);
}

/** Opens the lead from its row (the organization's name), as a rep does, and waits for the slide-over. */
export async function openFromRow(page: Page, lead: Pick<ScenarioLead, "leadId" | "name">) {
  await leadRow(page, lead.leadId).locator("[data-lead-open]").click();
  await expect(panel(page)).toHaveAttribute("aria-label", lead.name);
  await expect(page).toHaveURL(new RegExp(`[?&]lead=${lead.leadId}`));
}

/** The app's return control: the slide-over's Close. */
export async function closePanel(page: Page) {
  await panel(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]lead=/);
}

/** The page's query, without the slide-over's ?lead=, as sorted key=value pairs. */
export function listQuery(url: string): string[] {
  const params = new URL(url).searchParams;
  params.delete("lead");
  return [...params.entries()].map(([k, v]) => `${k}=${v}`).sort();
}

export interface ListPlace {
  path: string;
  query: string[];
  total: number;
  ids: string[];
  scroll: number;
  /** The lead whose row should have the focus. */
  focus: string | null;
}

/** Where the rep is on the list right now. */
export async function placeNow(page: Page, total: number, focus: string | null): Promise<ListPlace> {
  const url = new URL(page.url());
  return { path: url.pathname, query: listQuery(page.url()), total, ids: await rowIds(page), scroll: await scrollY(page), focus };
}

/** The ticked rows on screen (lead ids, in order). */
export async function tickedRows(page: Page): Promise<string[]> {
  return page
    .locator("[data-lead-row]")
    .evaluateAll((rows) =>
      rows.filter((r) => r.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).map((r) => r.getAttribute("data-lead-row") ?? ""),
    );
}

/** The selection is as the rep left it: these rows ticked, and the bar's count. */
export async function expectSelection(page: Page, ticked: string[], count: string) {
  await expect.poll(() => tickedRows(page), { message: "ticked rows" }).toEqual(ticked);
  await expect(selectedCount(page)).toHaveText(count);
}

/** The list is where the rep left it: same path and filters, count, rows in order, scroll (±4 px) and focused row. */
export async function expectBackAt(page: Page, place: ListPlace) {
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).pathname).toBe(place.path);
  await expect.poll(() => listQuery(page.url())).toEqual(place.query);
  await expectTotal(page, place.total);
  await expect.poll(() => rowIds(page)).toEqual(place.ids);
  await expect.poll(async () => Math.abs((await scrollY(page)) - place.scroll), { message: `scroll near ${place.scroll}` }).toBeLessThanOrEqual(4);
  await expect.poll(() => focusedRow(page), { message: "focused row" }).toBe(place.focus);
}

/**
 * 7A's walkthrough on one list: from the list as set up (filter and sort
 * already applied), scroll to `lead`, open it in the deepest record view a
 * list offers (the slide-over), use the return control (Close), and expect
 * the same count, filter, rows, scroll, focus and ticked row. Then again
 * with Escape.
 */
export async function returnToResultsWalkthrough(
  page: Page,
  { lead, total, tick }: { lead: Pick<ScenarioLead, "leadId" | "name">; total: number; tick: Pick<ScenarioLead, "leadId"> },
) {
  await expectTotal(page, total);
  await expect(leadRow(page, lead.leadId)).toBeVisible();
  await scrollToRow(page, lead.leadId);
  // A selection to keep: the row beside the lead, ticked.
  await leadRow(page, tick.leadId).getByRole("checkbox").check();
  await expectSelection(page, [tick.leadId], "1 lead selected");
  await scrollToRow(page, lead.leadId);
  const before = await placeNow(page, total, lead.leadId);
  expect(before.scroll, "the list is scrolled down to the lead").toBeGreaterThan(0);

  await openFromRow(page, lead);
  await closePanel(page);
  await expectBackAt(page, before);
  await expectSelection(page, [tick.leadId], "1 lead selected");

  // The keyboard's return: Escape closes the slide-over the same way.
  await openFromRow(page, lead);
  await page.keyboard.press("Escape");
  await expectBackAt(page, before);
  await expectSelection(page, [tick.leadId], "1 lead selected");
  return before;
}

