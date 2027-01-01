/**
 * The full export (unit 6.4; done rule platform.md 8) as the Settings card
 * shows it. Plain JSON only, safe in the browser.
 */

export type DataExportStatus = "requested" | "running" | "done" | "failed";

/** How long a finished zip can be downloaded; the `exports.purge` job deletes it after. */
export const EXPORT_KEEP_DAYS = 7;

/** Runs the card lists. */
export const EXPORT_HISTORY_LIMIT = 10;

export interface DataExportView {
  id: string;
  status: DataExportStatus;
  /** The admin who started it ("a removed user" once their account is gone). */
  requestedByName: string;
  /** ISO instants. */
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  /** CSV files written so far, of `tableCount`: one per table plus files.csv. */
  tablesDone: number;
  tableCount: number;
  /** The table being written while it runs. */
  currentTable: string | null;
  /** Rows written (every table, not files.csv). */
  rowCount: number;
  /** The zip's size (so far, while it runs). */
  bytes: number;
  error: string | null;
  /** Done and not past `expiresAt`: the Download link is shown. */
  downloadable: boolean;
  /** Done, but past its 7 days (or already deleted). */
  expired: boolean;
  /** Unit 6.5: a zip of CSVs, or one Google Sheet (a tab per table) in the requesting admin's Drive. */
  target: DataExportTarget;
  /** Unit 6.5: the Sheet's link, once a Sheet export is done. */
  sheetUrl: string | null;
}

export type DataExportTarget = "zip" | "sheet";

export interface DataExportsOverview {
  /** The newest first, at most EXPORT_HISTORY_LIMIT. */
  runs: DataExportView[];
  /** The one requested or running, if any (also in `runs`). */
  active: DataExportView | null;
}

export function isActiveExport(status: DataExportStatus): boolean {
  return status === "requested" || status === "running";
}
