import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leads, liveSheet, organizations, userEmails, users } from "@/db/schema";
import { analyticsExportTable, fixedPeriod } from "@/lib/analytics";
import { forecastExportTable } from "@/lib/forecast";
import { GOAL_METRIC_INFO, GOAL_METRICS, LEADERBOARD_PERIOD_LABEL, LEADERBOARD_PERIODS } from "@/lib/goals";
import { LIVE_SHEET_ACCOUNT, LIVE_SHEET_TITLE, sheetCell, type LiveSheetTab } from "@/lib/google-sheets";
import { statusLabel } from "@/lib/statuses";
import { LEAD_STATUSES } from "@/lib/status-values";
import { easternDate, formatEasternCsv } from "@/lib/time";
import { loadSalesAnalytics } from "./analytics";
import type { CurrentUser } from "./auth";
import { loadForecast } from "./forecast";
import { loadLeaderboardRanks, loadTodayPace } from "./goals";
import { GoogleApiError } from "./google-api";
import { tabRange, type SheetCellValue, type SheetsClient } from "./google-sheets";
import { displayName } from "./lead-summary";
import { LiveSheetNotConnectedError, withLiveSheet } from "./sheets-connect";

/**
 * The live reporting Sheet's job, `sheets.live_report` (unit 6.5; done rule
 * docs/done/google-sheets.md 3), every 15 minutes on the in-app timer.
 *
 * With social@properlypr.com's connection (src/server/sheets-connect.ts) it:
 * 1. builds the four tabs from the database, with no session: a synthetic
 *    admin viewer (an id that matches no user, as N8N's import does) so the
 *    loaders return everyone's numbers. The user chose "One Sheet, everyone
 *    sees all", so reporting.md rule 4 (reps see only their own numbers) does
 *    not apply to this Sheet; it still applies to every screen in the app.
 *    - Pipeline: leads by current status × assigned person (Unassigned and
 *      Team total too), in Trash left out, with a separate Do not call column;
 *    - Sales Analytics: every person and Team total, this week and this
 *      month, in the CSV's columns (`analyticsExportTable`);
 *    - Forecast: the admin table (`loadForecast().table`, `forecastExportTable`);
 *    - Goals & leaderboard: the team goal and each rep's goal with progress
 *      (`loadTodayPace`), then the full leaderboard per metric and period;
 *    each starts with "Refreshed <time> US Eastern";
 * 2. creates the spreadsheet once in that account's Drive (its id and link
 *    are stored; a Sheet deleted in Drive is made again), adds a missing tab,
 *    sizes each tab to its data and rewrites all four in full, RAW;
 * 3. re-syncs editors: every approved person's sign-in addresses (primary
 *    and extra) get editor permission; the permissions the CRM granted to
 *    anyone no longer approved (disabled, pending, removed, an address taken
 *    off) are removed. Permissions added by hand in Google are left alone.
 *
 * Bounded: at most `MAX_CALLS` Google requests and `MAX_PERMISSION_CHANGES`
 * sharing changes per run, nothing started after `DEADLINE_MS`; a 429 or a
 * 5xx stops the run (what was done is kept) and the next run continues. No
 * sleeps. When Google no longer accepts the permission the connection is
 * marked `needsReconnect` and the card says so.
 */

export const LIVE_SHEET_JOB = "sheets.live_report";
export const LIVE_SHEET_INTERVAL_MS = 15 * 60_000;
const MAX_CALLS = 40;
const MAX_PERMISSION_CHANGES = 20;
const DEADLINE_MS = 40_000;
const MAX_PERMISSION_PAGES = 5;

/** The loaders' viewer: an admin with an id no user has (nothing is "their own"). */
const LIVE_SHEET_VIEWER: CurrentUser = Object.freeze({
  id: "00000000-0000-0000-0000-000000000000",
  email: LIVE_SHEET_ACCOUNT,
  name: "Live reporting Sheet",
  image: null,
  role: "admin" as const,
  status: "approved" as const,
  canAssignReps: true,
});

type Cell = string | number | null | undefined;

export interface LiveTab {
  title: LiveSheetTab;
  /** Every row of the tab as written, the "Refreshed" line first. */
  values: SheetCellValue[][];
  /** Data rows (not the Refreshed line, blank lines or headers), for the summary. */
  dataRows: number;
}

function tab(title: LiveSheetTab, refreshed: string, blocks: { header: readonly string[]; rows: readonly (readonly Cell[])[] }[]): LiveTab {
  const lines: Cell[][] = [[refreshed]];
  let dataRows = 0;
  for (const block of blocks) {
    lines.push([]);
    lines.push([...block.header]);
    for (const row of block.rows) lines.push([...row]);
    dataRows += block.rows.length;
  }
  const width = lines.reduce((max, r) => Math.max(max, r.length), 1);
  const values = lines.map((r) => {
    const cells: SheetCellValue[] = r.map((v) => sheetCell(v));
    while (cells.length < width) cells.push("");
    return cells;
  });
  return { title, values, dataRows };
}

/** Pipeline: leads by status × person; do-not-call (the flag, or the No call-back status) in its own column. */
export async function pipelineTable(db: Database): Promise<{ header: string[]; rows: (string | number)[][] }> {
  const grouped = await db
    .select({ repId: leads.assignedRepId, status: leads.status, dnc: leads.doNotCall, n: count() })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .groupBy(leads.assignedRepId, leads.status, leads.doNotCall);
  const statuses = LEAD_STATUSES.filter((s) => s !== "do_not_call");
  const holders = [...new Set(grouped.map((g) => g.repId).filter((id): id is string => id !== null))];
  // Whoever holds a lead (any status); approved reps are listed below even with none.
  const people = holders.length
    ? await db
        .select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status })
        .from(users)
        .where(inArray(users.id, holders))
        .orderBy(asc(users.name), asc(users.email))
    : [];
  const approvedReps = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status })
    .from(users)
    .where(and(eq(users.role, "rep"), eq(users.status, "approved")))
    .orderBy(asc(users.name), asc(users.email));
  const listed = new Map<string, { id: string; name: string | null; email: string; role: string; status: string }>();
  for (const p of [...approvedReps, ...people]) listed.set(p.id, p);
  const ordered = [...listed.values()].sort((a, b) => (displayName(a) ?? a.email).localeCompare(displayName(b) ?? b.email));

  const cells = new Map<string, Map<string, number>>();
  const add = (key: string, column: string, n: number) => {
    const row = cells.get(key) ?? new Map<string, number>();
    row.set(column, (row.get(column) ?? 0) + n);
    cells.set(key, row);
  };
  for (const g of grouped) {
    const key = g.repId ?? "unassigned";
    const column = g.dnc || g.status === "do_not_call" ? "dnc" : g.status;
    add(key, column, Number(g.n));
    add("team", column, Number(g.n));
  }
  const line = (name: string, role: string, key: string) => {
    const row = cells.get(key) ?? new Map<string, number>();
    const counts = statuses.map((s) => row.get(s) ?? 0);
    const dnc = row.get("dnc") ?? 0;
    return [name, role, ...counts, dnc, counts.reduce((a, b) => a + b, 0) + dnc];
  };
  const header = ["Person", "Role", ...statuses.map(statusLabel), "Do not call", "Total"];
  const rows = [
    ...ordered.map((p) => {
      const name = displayName(p) ?? p.email;
      const role = `${p.role === "admin" ? "Admin" : "Rep"}${p.status === "approved" ? "" : ` (${p.status})`}`;
      return line(name, role, p.id);
    }),
    line("Unassigned", "", "unassigned"),
    line("Team total", "", "team"),
  ];
  return { header, rows };
}

/** The four tabs, as of `now`, with no Google call. */
export async function buildLiveTabs(db: Database, now: Date): Promise<LiveTab[]> {
  const refreshed = `Refreshed ${formatEasternCsv(now)} US Eastern`;
  const today = easternDate(now);
  const viewer = LIVE_SHEET_VIEWER;

  const pipeline = await pipelineTable(db);

  const week = fixedPeriod("week", today);
  const month = fixedPeriod("month", today);
  const weekData = await loadSalesAnalytics(db, viewer, week, now);
  const monthData = await loadSalesAnalytics(db, viewer, month, now);
  const weekTable = analyticsExportTable(weekData.rows, week);
  const monthTable = analyticsExportTable(monthData.rows, month);

  const forecast = await loadForecast(db, viewer, { rep: null, month: null }, now);
  const forecastTable = forecastExportTable(forecast.months, forecast.table ?? []);

  const pace = await loadTodayPace(db, viewer, now);
  const goalRows: Cell[][] = [];
  if (pace.kind === "admin") {
    for (const line of pace.lines) {
      const pct = (done: number, goal: number | null) => (goal && goal > 0 ? Math.round((done / goal) * 100) : "");
      goalRows.push([line.label, line.when, "Team", line.target ?? "", line.total, pct(line.total, line.target), ""]);
      for (const rep of line.reps) {
        goalRows.push([line.label, line.when, rep.name, rep.goal ?? "", rep.count, pct(rep.count, rep.goal), rep.ramp ? rep.ramp.text : ""]);
      }
    }
  }
  const boardRows: Cell[][] = [];
  for (const metric of GOAL_METRICS) {
    for (const period of LEADERBOARD_PERIODS) {
      const { ranked } = await loadLeaderboardRanks(db, metric, period, now);
      for (const r of ranked) boardRows.push([GOAL_METRIC_INFO[metric].countLabel, LEADERBOARD_PERIOD_LABEL[period], r.rank, r.name, r.count]);
    }
  }

  return [
    tab("Pipeline", refreshed, [pipeline]),
    tab("Sales Analytics", refreshed, [{ header: weekTable.header, rows: [...weekTable.rows, ...monthTable.rows] }]),
    tab("Forecast", refreshed, [forecastTable]),
    tab("Goals & leaderboard", refreshed, [
      { header: ["Goal", "Period", "Who", "Goal target", "Done so far", "Progress (%)", "Ramp"], rows: goalRows },
      { header: ["Leaderboard", "Period", "Rank", "Rep", "Count"], rows: boardRows },
    ]),
  ];
}

/** Every approved person's sign-in addresses (primary and extra), lower case: who should be an editor. */
export async function editorAddresses(db: Database): Promise<Set<string>> {
  const primary = await db.select({ email: users.email }).from(users).where(eq(users.status, "approved"));
  const extra = await db
    .select({ email: userEmails.email })
    .from(userEmails)
    .innerJoin(users, eq(userEmails.userId, users.id))
    .where(eq(users.status, "approved"));
  return new Set([...primary, ...extra].map((r) => r.email.trim().toLowerCase()));
}

class Budget {
  private calls = 0;
  constructor(
    private readonly started: number,
    private readonly clock: () => number,
  ) {}
  /** Whether one more Google request may start. */
  ok(): boolean {
    return this.calls < MAX_CALLS && this.clock() - this.started < DEADLINE_MS;
  }
  take(): void {
    if (!this.ok()) throw new BudgetSpent();
    this.calls += 1;
  }
}

class BudgetSpent extends Error {}

const EDITOR_ROLES = new Set(["owner", "organizer", "fileOrganizer", "writer"]);

/** Google busy or down: stop this run, the next one continues. */
function isTransient(error: unknown): boolean {
  return error instanceof GoogleApiError && ["rate_limited", "server", "network", "timeout"].includes(error.kind);
}

export interface LiveSheetRunResult {
  summary: string;
  state: "refreshed" | "not_connected" | "reconnect" | "partial";
  tabs: number;
  rows: number;
  editors: number;
  added: number;
  removed: number;
  [key: string]: unknown;
}

interface Deps {
  sheetsDeps?: Parameters<typeof withLiveSheet>[2];
  clock?: () => number;
}

export async function runLiveSheetJob({ db, now = new Date(), deps = {} }: { db: Database; now?: Date; deps?: Deps }): Promise<LiveSheetRunResult> {
  const base = { tabs: 0, rows: 0, editors: 0, added: 0, removed: 0 };
  const [row] = await db.select().from(liveSheet).limit(1);
  if (!row || !row.refreshTokenEnc) {
    return { ...base, state: "not_connected", summary: `Not connected: ${LIVE_SHEET_ACCOUNT} connects the live Sheet on Settings.` };
  }
  if (row.needsReconnect) {
    return { ...base, state: "reconnect", summary: `Waiting for ${LIVE_SHEET_ACCOUNT} to connect the live Sheet again on Settings.` };
  }

  const tabs = await buildLiveTabs(db, now);
  const desired = await editorAddresses(db);
  const rows = tabs.reduce((sum, t) => sum + t.dataRows, 0);
  const clock = deps.clock ?? Date.now;
  const budget = new Budget(clock(), clock);

  // Carried across withLiveSheet's retry after a 401, so a retry never makes a second spreadsheet.
  const state = {
    spreadsheetId: row.spreadsheetId,
    url: row.spreadsheetUrl,
    permissionIds: { ...(row.permissionIds ?? {}) } as Record<string, string>,
    written: false,
    editors: 0,
    added: 0,
    removed: 0,
    stopped: null as string | null,
  };
  const save = async (extra: Partial<typeof liveSheet.$inferInsert> = {}) => {
    await db
      .update(liveSheet)
      .set({ spreadsheetId: state.spreadsheetId, spreadsheetUrl: state.url, permissionIds: state.permissionIds, updatedAt: new Date(), ...extra })
      .where(eq(liveSheet.id, row.id));
  };

  const work = async (token: string, sheets: SheetsClient) => {
    if (!state.written) await writeTabs(token, sheets);
    await syncEditors(token, sheets);
  };

  const writeTabs = async (token: string, sheets: SheetsClient) => {
    const size = (t: LiveTab) => ({ rowCount: Math.max(1, t.values.length), columnCount: Math.max(1, t.values[0]?.length ?? 1) });
    let existing: { sheetId: number; title: string }[] | null = null;
    if (state.spreadsheetId) {
      budget.take();
      try {
        existing = (await sheets.getSpreadsheet(token, state.spreadsheetId)).tabs;
      } catch (error) {
        // Deleted in Drive (or no longer this account's): make a new one below.
        if (!(error instanceof GoogleApiError && error.kind === "not_found")) throw error;
        state.spreadsheetId = null;
        state.url = null;
        state.permissionIds = {};
      }
    }
    if (!state.spreadsheetId) {
      budget.take();
      const made = await sheets.createSpreadsheet(token, { title: LIVE_SHEET_TITLE, tabs: tabs.map((t) => ({ title: t.title, ...size(t) })) });
      state.spreadsheetId = made.spreadsheetId;
      state.url = made.url;
      state.permissionIds = {};
      // Stored at once: a failure after this must never lead to a second spreadsheet.
      await save();
    } else if (existing) {
      const requests = tabs.map((t) => {
        const found = existing!.find((e) => e.title === t.title);
        return found
          ? {
              updateSheetProperties: {
                properties: { sheetId: found.sheetId, gridProperties: size(t) },
                fields: "gridProperties.rowCount,gridProperties.columnCount",
              },
            }
          : { addSheet: { properties: { title: t.title, gridProperties: size(t) } } };
      });
      budget.take();
      await sheets.batchUpdate(token, state.spreadsheetId, requests);
    }
    budget.take();
    await sheets.writeValues(
      token,
      state.spreadsheetId!,
      tabs.map((t) => ({ range: tabRange(t.title, "A1"), values: t.values })),
    );
    state.written = true;
  };

  const syncEditors = async (token: string, sheets: SheetsClient) => {
    const fileId = state.spreadsheetId!;
    const current = new Map<string, { id: string; role: string }>();
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PERMISSION_PAGES; page++) {
      budget.take();
      const listed = await sheets.listPermissions(token, fileId, pageToken);
      for (const p of listed.permissions) if (p.type === "user" && p.emailAddress) current.set(p.emailAddress, { id: p.id, role: p.role });
      pageToken = listed.nextPageToken;
      if (!pageToken) break;
    }
    // Forget granted permissions that are gone (removed by hand in Google); re-granted below if still wanted.
    // Only when the whole list was read: a permission missing from a partial list may still exist, and its
    // stored id is what lets a later run remove it when the person is disabled.
    if (!pageToken) {
      for (const [email, id] of Object.entries(state.permissionIds)) {
        if (current.get(email)?.id !== id) delete state.permissionIds[email];
      }
    }
    // Known from the stored ids even when the list was cut short: a granted address counts as present.
    for (const [email, id] of Object.entries(state.permissionIds)) if (!current.has(email)) current.set(email, { id, role: "writer" });
    let changes = 0;
    // Removals first: someone who lost access loses the Sheet before anyone new is added.
    for (const [email, id] of Object.entries(state.permissionIds)) {
      if (desired.has(email)) continue;
      if (changes >= MAX_PERMISSION_CHANGES || !budget.ok()) {
        state.stopped ??= "sharing changes continue on the next run";
        break;
      }
      budget.take();
      await sheets.removePermission(token, fileId, id);
      delete state.permissionIds[email];
      current.delete(email);
      changes += 1;
      state.removed += 1;
    }
    let failed = 0;
    for (const email of [...desired].sort()) {
      const has = current.get(email);
      if (has && EDITOR_ROLES.has(has.role)) continue;
      if (changes >= MAX_PERMISSION_CHANGES || !budget.ok()) {
        state.stopped ??= "sharing changes continue on the next run";
        break;
      }
      budget.take();
      try {
        const granted = await sheets.addEditor(token, fileId, email);
        state.permissionIds[email] = granted.id;
        current.set(email, { id: granted.id, role: granted.role || "writer" });
        state.added += 1;
      } catch (error) {
        // One address Google won't share with (not a Google account yet): skip it, try again next run.
        if (!(error instanceof GoogleApiError) || error.kind !== "rejected") throw error;
        failed += 1;
      }
      changes += 1;
    }
    if (failed) state.stopped ??= `${failed} ${failed === 1 ? "address" : "addresses"} couldn't be shared with`;
    state.editors = [...desired].filter((e) => EDITOR_ROLES.has(current.get(e)?.role ?? "")).length;
  };

  try {
    await withLiveSheet(db, work, deps.sheetsDeps);
  } catch (error) {
    if (error instanceof LiveSheetNotConnectedError) {
      // Marked needsReconnect (or disconnected meanwhile); keep what was done.
      await save().catch(() => undefined);
      return { ...base, state: "reconnect", summary: error.message };
    }
    const reason =
      error instanceof BudgetSpent
        ? "The run reached its limit of Google requests; the next run continues."
        : isTransient(error)
          ? `${(error as GoogleApiError).message} The next run continues.`
          : error instanceof GoogleApiError
            ? error.message
            : "The live Sheet couldn't be refreshed.";
    await save({ lastError: reason.slice(0, 300), ...(state.written ? { lastRefreshAt: now } : {}) });
    if (error instanceof BudgetSpent) {
      return { ...base, tabs: state.written ? tabs.length : 0, rows, editors: state.editors, added: state.added, removed: state.removed, state: "partial", summary: reason };
    }
    if (error instanceof GoogleApiError) throw new Error(reason);
    throw error;
  }
  await save({ lastRefreshAt: now, lastError: state.stopped ? `Refreshed; ${state.stopped}.` : null });
  const summary = `${tabs.length} tabs, ${rows} ${rows === 1 ? "row" : "rows"}, ${state.editors} ${state.editors === 1 ? "editor" : "editors"}${state.stopped ? ` (${state.stopped})` : ""}`;
  return { tabs: tabs.length, rows, editors: state.editors, added: state.added, removed: state.removed, state: state.stopped ? "partial" : "refreshed", summary };
}
