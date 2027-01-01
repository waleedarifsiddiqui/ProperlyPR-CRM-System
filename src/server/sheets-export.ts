import { getDb, type Database } from "@/db/client";
import { analyticsExportName, analyticsExportTable, parsePeriod } from "@/lib/analytics";
import { parseCallQuery } from "@/lib/calls";
import { forecastExportName, forecastExportTable } from "@/lib/forecast";
import { SHEET_CELL_LIMIT, sheetCell, type SheetExportKind, type SheetExportResult, type SheetTable } from "@/lib/google-sheets";
import { parseLeadQuery } from "@/lib/lead-query";
import { easternDate } from "@/lib/time";
import { getSalesAnalytics } from "./analytics";
import { requireUser, type CurrentUser } from "./auth";
import { exportCallsTable } from "./calls";
import { InvalidInputError } from "./errors";
import { GoogleApiError } from "./google-api";
import { getForecastRows } from "./forecast";
import { tabRange, type SheetCellValue, type SpreadsheetInfo } from "./google-sheets";
import { exportLeadsTable } from "./leads";
import { SheetsReconnectError, withPersonSheets } from "./sheets-connect";

/**
 * Send to Google Sheet (unit 6.5; done rule docs/done/google-sheets.md 1):
 * beside each Download CSV, the same export as a new spreadsheet in the
 * person's own Drive, made with their own Google Sheets connection
 * (src/server/sheets-connect.ts, `drive.file`).
 *
 * The header and rows come from the very builders the CSV download uses
 * (`exportLeadsTable`, `exportCallsTable`, `analyticsExportTable`,
 * `forecastExportTable`), so the Sheet and the CSV can never differ: the same
 * visibility (each builder runs `requireUser()` and the role rules), the same
 * cap (EXPORT_LIMIT), the same do-not-call rule (do-not-call leads are never
 * in a leads export; a do-not-call call keeps its row without contact
 * details). Cells are written with `valueInputOption=RAW`, so nothing in a
 * cell runs as a formula; the CSV's apostrophe guard (`csvCell`) isn't needed
 * and isn't added. The spreadsheet is named like the CSV file, with the
 * Eastern date. The one difference Google forces: a cell over 50,000
 * characters is cut, with a note in the cell (`sheetCell`).
 *
 * `sendTablesToSheet` takes several tabs (one spreadsheet, one tab each) and
 * refuses, before calling Google, anything over Google's 10-million-cell limit.
 */

export const TOO_LARGE_FOR_SHEET = "This export is too large for a Google Sheet (Google allows 10 million cells in one spreadsheet). Download the CSV instead.";

/** Roughly how much JSON one write request carries (Google suggests staying near 2 MB). */
const WRITE_BYTES = 1_800_000;

export interface SheetTabInput extends SheetTable {
  title: string;
}

function width(tab: SheetTable): number {
  return tab.rows.reduce((max, r) => Math.max(max, r.length), Math.max(1, tab.header.length));
}

/** How many cells the tabs take as written (each tab a full rectangle: header plus rows). */
export function cellCount(tabs: readonly SheetTable[]): number {
  return tabs.reduce((sum, t) => sum + (t.rows.length + 1) * width(t), 0);
}

/**
 * The write requests for a tab: header and rows as one rectangle from A1,
 * in pieces of about `WRITE_BYTES`, each piece starting where the last ended.
 */
export function writeRanges(tab: SheetTabInput): { range: string; values: SheetCellValue[][]; bytes: number }[] {
  const cols = width(tab);
  const all = [tab.header, ...tab.rows].map((row) => {
    const cells: SheetCellValue[] = row.map((v) => sheetCell(v));
    while (cells.length < cols) cells.push("");
    return cells;
  });
  const out: { range: string; values: SheetCellValue[][]; bytes: number }[] = [];
  let start = 0;
  let piece: SheetCellValue[][] = [];
  let bytes = 0;
  all.forEach((row, i) => {
    const size = JSON.stringify(row).length + 1;
    if (piece.length && bytes + size > WRITE_BYTES) {
      out.push({ range: tabRange(tab.title, `A${start + 1}`), values: piece, bytes });
      start = i;
      piece = [];
      bytes = 0;
    }
    piece.push(row);
    bytes += size;
  });
  if (piece.length) out.push({ range: tabRange(tab.title, `A${start + 1}`), values: piece, bytes });
  return out;
}

/**
 * A new spreadsheet named `title` in `user`'s Drive, one tab per table, every
 * cell written RAW. Throws SheetsNotConnectedError / SheetsReconnectError
 * (src/server/sheets-connect.ts), InvalidInputError over the cell limit, and
 * GoogleApiError for Google's other refusals.
 */
export async function sendTablesToSheet(
  db: Database,
  user: CurrentUser,
  title: string,
  tabs: readonly SheetTabInput[],
): Promise<SpreadsheetInfo> {
  if (tabs.length === 0) throw new InvalidInputError("There is nothing to send.");
  if (cellCount(tabs) > SHEET_CELL_LIMIT) throw new InvalidInputError(TOO_LARGE_FOR_SHEET);
  // After a 401 the work runs once more with a fresh token: the spreadsheet made the first time is reused.
  let created: SpreadsheetInfo | null = null;
  const made = (): SpreadsheetInfo | null => created;
  try {
    return await withPersonSheets(db, user, async (token, sheets) => {
      created ??= await sheets.createSpreadsheet(token, {
        title,
        tabs: tabs.map((t) => ({ title: t.title, rowCount: t.rows.length + 1, columnCount: width(t) })),
      });
      const spreadsheetId = created.spreadsheetId;
      // One request per ~2 MB of cells, tabs one after another (a 10,000-row export is a handful of requests).
      let batch: { range: string; values: SheetCellValue[][] }[] = [];
      let bytes = 0;
      for (const tab of tabs) {
        for (const piece of writeRanges(tab)) {
          if (batch.length && bytes + piece.bytes > WRITE_BYTES) {
            await sheets.writeValues(token, spreadsheetId, batch);
            batch = [];
            bytes = 0;
          }
          batch.push({ range: piece.range, values: piece.values });
          bytes += piece.bytes;
        }
      }
      if (batch.length) await sheets.writeValues(token, spreadsheetId, batch);
      return created;
    });
  } catch (error) {
    // Made, then a write failed: say so, so the person can delete the partly filled Sheet.
    const left = `A partly filled Sheet, ${title}, was left in your Drive: delete it and try again.`;
    if (made() && error instanceof GoogleApiError) throw new GoogleApiError(error.kind, `${error.message} ${left}`, error.status);
    // Google stopped accepting the permission mid-way (401 twice, or a scope removed).
    if (made() && error instanceof SheetsReconnectError) throw new SheetsReconnectError(`${error.message} ${left}`);
    throw error;
  }
}

/**
 * Send to Google Sheet for one export. `params` is the export's own query
 * string (the filters Download CSV would use); `ids` the leads selection
 * (leads only, as POST /api/leads/export takes it).
 */
export async function sendExportToSheet(kind: SheetExportKind, params: URLSearchParams, ids?: unknown): Promise<SheetExportResult> {
  const user = await requireUser();
  const db = await getDb();
  const date = easternDate();
  let title: string;
  let tab: SheetTabInput;
  let counts = { leftOutDoNotCall: 0, leftOutNotFound: 0, truncated: false, matchingRows: -1 };
  switch (kind) {
    case "leads": {
      const query = parseLeadQuery(params);
      let table;
      if (ids !== undefined) {
        if (!Array.isArray(ids)) throw new InvalidInputError("Select at least one lead to send.");
        table = await exportLeadsTable(query, { ids: ids.filter((id): id is string => typeof id === "string") });
      } else {
        table = await exportLeadsTable(query, { warm: params.get("list") === "interested" });
      }
      title = `properlypr-organizations-${date}`;
      tab = { title: "Organizations", header: table.header, rows: table.rows };
      counts = { leftOutDoNotCall: table.leftOutDoNotCall, leftOutNotFound: table.leftOutNotFound, truncated: table.truncated, matchingRows: table.matchingRows };
      break;
    }
    case "calls": {
      const table = await exportCallsTable(parseCallQuery(params));
      title = `properlypr-calls-${date}`;
      tab = { title: "Calls", header: table.header, rows: table.rows };
      counts = { ...counts, truncated: table.truncated, matchingRows: table.matchingRows };
      break;
    }
    case "analytics": {
      const period = parsePeriod(params);
      // Runs `requireUser()` and shapes the rows by role, exactly as the CSV's route.
      const data = await getSalesAnalytics(period);
      const table = analyticsExportTable(data.rows, period);
      title = `${analyticsExportName(period)} (${date})`;
      tab = { title: "Sales Analytics", ...table };
      break;
    }
    case "forecast": {
      const { months, rows } = await getForecastRows();
      const table = forecastExportTable(months, rows);
      title = `${forecastExportName(months)} (${date})`;
      tab = { title: "Forecast", ...table };
      break;
    }
  }
  const sheet = await sendTablesToSheet(db, user, title, [tab]);
  return {
    url: sheet.url,
    title,
    rowCount: tab.rows.length,
    leftOutDoNotCall: counts.leftOutDoNotCall,
    leftOutNotFound: counts.leftOutNotFound,
    truncated: counts.truncated,
    matchingRows: counts.matchingRows < 0 ? tab.rows.length : counts.matchingRows,
  };
}
