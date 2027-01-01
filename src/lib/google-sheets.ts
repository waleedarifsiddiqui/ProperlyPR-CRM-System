import { isOneOfTheirEmails, type PersonEmails } from "./user-emails";

/**
 * Google Sheets (unit 6.5; done rules docs/done/google-sheets.md 1, 2, 3 and
 * 5). The pure parts, safe in the browser and on the server: the scopes each
 * connection asks for, what the connect trip says, the Sheet link parser,
 * the live Sheet's account and tabs, and the views the Settings cards get.
 *
 * Two Google connections, both on Settings:
 * - "Google Sheets", one per person: a new spreadsheet in their own Drive for
 *   any export (rule 1, `drive.file`: the CRM can only touch files it made),
 *   and reading a Sheet they paste a link to for the import (rule 2,
 *   `spreadsheets.readonly`: read only, any Sheet the person can open);
 * - "Live reporting Sheet", one for the team (rule 3): social@properlypr.com's
 *   Drive, `drive.file` to create the Sheet and share it with the team, and
 *   `spreadsheets` to rewrite its tabs every 15 minutes.
 */

/** Create, write and share files the CRM made; nothing else in the Drive. */
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
/** Read any Sheet the person can open (the import from a link). */
export const SHEETS_READ_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
/** Read and write Sheets (the live Sheet's account). */
export const SHEETS_WRITE_SCOPE = "https://www.googleapis.com/auth/spreadsheets";

/** The per-person connection's scopes (besides `openid email`). */
export const PERSON_SHEETS_SCOPES = [DRIVE_FILE_SCOPE, SHEETS_READ_SCOPE] as const;
/** The live Sheet's connection's scopes (besides `openid email`). */
export const LIVE_SHEET_SCOPES = [DRIVE_FILE_SCOPE, SHEETS_WRITE_SCOPE] as const;

export type SheetsConnectionKind = "person" | "live";

/** Whether a space-separated scope list holds every scope in `needed`. */
export function hasScopes(scope: string, needed: readonly string[]): boolean {
  const granted = new Set(scope.split(/\s+/).filter(Boolean));
  return needed.every((s) => granted.has(s));
}

/** The account whose Drive holds the live reporting Sheet (the user's decision, rule 3). */
export const LIVE_SHEET_ACCOUNT = "social@properlypr.com";

/** Whether this person signs in with the live Sheet's account (primary or extra email). Only they may connect it. */
export function isLiveSheetPerson(person: PersonEmails): boolean {
  return isOneOfTheirEmails(person, LIVE_SHEET_ACCOUNT);
}

/** The live Sheet's four tabs, in order (rule 3). */
export const LIVE_SHEET_TABS = ["Pipeline", "Sales Analytics", "Forecast", "Goals & leaderboard"] as const;
export type LiveSheetTab = (typeof LIVE_SHEET_TABS)[number];

/** The live Sheet's file name in social@properlypr.com's Drive. */
export const LIVE_SHEET_TITLE = "ProperlyPR CRM live report";

/** Google's limit: at most 10 million cells in one spreadsheet, across its tabs. */
export const SHEET_CELL_LIMIT = 10_000_000;

/** What `/api/sheets/connect`'s return trip says, per connection, and what Settings shows for it. */
export const SHEETS_CONNECT_RESULTS = {
  connected: "Google Sheets is connected. Send to Google Sheet and the import from a Sheet link now work for you.",
  denied: "Google wasn't given permission, so Google Sheets is still not connected. Nothing was stored.",
  no_scope:
    "Google didn't give the CRM every permission it needs. Nothing was stored. Connect again and leave every box on Google's page ticked.",
  wrong_account: "That Google account isn't one you sign in to the CRM with. Choose your own properlypr.com account. Nothing was stored.",
  not_allowed: "You can't connect this. Nothing was stored.",
  no_refresh:
    "Google didn't give the CRM lasting permission. Nothing was stored. Connect again; if it keeps happening, remove the CRM at myaccount.google.com/permissions first.",
  expired: "That took too long or was started in another tab. Connect again.",
  not_configured: "Google isn't set up on this server. Ask an admin.",
  failed: "Connecting Google Sheets didn't finish. Nothing was stored. Try again in a moment.",
} as const;

export type SheetsConnectResult = keyof typeof SHEETS_CONNECT_RESULTS;

/** The live Sheet's card words where they differ from the person's. */
export const LIVE_SHEET_RESULT_TEXT: Partial<Record<SheetsConnectResult, string>> = {
  connected: "The live reporting Sheet is connected. The CRM creates it and fills its four tabs on the next run, within 15 minutes (or press Run now under Scheduled jobs).",
  wrong_account: `Choose ${LIVE_SHEET_ACCOUNT} on Google's page: the live Sheet lives in that account's Drive. Nothing was stored.`,
  not_allowed: `Only ${LIVE_SHEET_ACCOUNT}, signed in to the CRM as that account, can connect the live Sheet. Nothing was stored.`,
  denied: "Google wasn't given permission, so the live Sheet is still not connected. Nothing was stored.",
};

export function sheetsResultText(kind: SheetsConnectionKind, result: SheetsConnectResult): string {
  return (kind === "live" ? LIVE_SHEET_RESULT_TEXT[result] : undefined) ?? SHEETS_CONNECT_RESULTS[result];
}

export function isSheetsConnectResult(value: unknown): value is SheetsConnectResult {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SHEETS_CONNECT_RESULTS, value);
}

/** Two minutes, readable by the page, no secret in it: `<kind>.<result>` ("person.connected"). */
export const SHEETS_RESULT_COOKIE = "ppcrm.sheets-result";
export const SHEETS_RESULT_MAX_AGE_S = 120;

/** The connect result for `kind` in a `document.cookie` string, if there is one. */
export function readSheetsResult(cookieHeader: string, kind: SheetsConnectionKind): SheetsConnectResult | null {
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== SHEETS_RESULT_COOKIE) continue;
    const value = decodeURIComponent(rest.join("="));
    const [k, result] = value.split(".");
    return k === kind && isSheetsConnectResult(result) ? result : null;
  }
  return null;
}

/**
 * A Google Sheet link (or a bare spreadsheet id) → its id and the tab it
 * points at (`gid`), or null when it isn't one.
 * "https://docs.google.com/spreadsheets/d/<id>/edit#gid=123".
 */
export function parseSheetLink(input: unknown): { spreadsheetId: string; gid: number | null } | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text || text.length > 2000) return null;
  if (/^[A-Za-z0-9_-]{25,100}$/.test(text)) return { spreadsheetId: text, gid: null };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "docs.google.com") return null;
  const match = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,100})(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  const gidText = /(?:^|[#&?])gid=(\d{1,12})/.exec(`${url.search}${url.hash}`)?.[1];
  return { spreadsheetId: match[1], gid: gidText !== undefined ? Number(gidText) : null };
}

/** A table as both an export's CSV and its Sheet are written from (the shared builders). */
export interface SheetTable {
  header: readonly string[];
  rows: readonly (readonly (string | number | null | undefined)[])[];
}

/** Google Sheets refuses a cell holding more than 50,000 characters. */
export const SHEET_CELL_MAX_CHARS = 50_000;

/**
 * A cell as written to a Sheet: the CSV's value before quoting (numbers stay
 * numbers; empty for nothing). Text over Google's 50,000-character limit per
 * cell (a long call transcript, a long email's HTML) is cut, ending with a
 * note that says so: the only place a Sheet can differ from the CSV.
 */
export function sheetCell(value: string | number | null | undefined): string | number {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? value : "";
  if (value.length <= SHEET_CELL_MAX_CHARS) return value;
  const note = ` … [cut here: ${value.length.toLocaleString("en-US")} characters in all, over Google Sheets' 50,000 per cell; the CSV has the full text]`;
  return value.slice(0, SHEET_CELL_MAX_CHARS - note.length) + note;
}

/** Whether `sheetCell` cut this value. */
export function isCutForSheet(value: string | number | null | undefined): boolean {
  return typeof value === "string" && value.length > SHEET_CELL_MAX_CHARS;
}

/** The person's card on Settings: their own connection, and the live Sheet's link (everyone sees it). */
export interface SheetsConnectionView {
  configured: boolean;
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
  needsReconnect: boolean;
  lastError: string | null;
  /** The person's sign-in email Google's account chooser opens on. */
  hint: string;
  liveSheet: LiveSheetLink | null;
}

/** The live Sheet as everyone may see it: its link and when it was last written. */
export interface LiveSheetLink {
  url: string;
  lastRefreshAt: string | null;
}

/** The admins' "Live reporting Sheet" card. */
export interface LiveSheetView {
  configured: boolean;
  /** A stored permission (the refresh token) exists. */
  connected: boolean;
  email: string;
  connectedAt: string | null;
  connectedByName: string | null;
  needsReconnect: boolean;
  lastError: string | null;
  url: string | null;
  lastRefreshAt: string | null;
  editors: number;
  /** Only social@properlypr.com (primary or extra sign-in email) may connect. */
  canConnect: boolean;
  /** Admins and social@ may disconnect (the CRM forgets its token; nothing is revoked). */
  canDisconnect: boolean;
}

/** What Send to Google Sheet answers. */
export interface SheetExportResult {
  url: string;
  title: string;
  rowCount: number;
  /** Do-not-call leads left out (leads only). */
  leftOutDoNotCall: number;
  /** Selected leads no longer visible (leads selection only). */
  leftOutNotFound: number;
  /** The rows stop at the export cap. */
  truncated: boolean;
  /** Rows the filter matched before the cap (leads and calls), else `rowCount`. */
  matchingRows: number;
}

/** The exports that can go to a Sheet (rule 1). */
// Batch 8 merge: `analytics_source` is 4.3b's Conversion by source table on Sales Analytics (rule 1: every export).
export const SHEET_EXPORTS = ["leads", "calls", "analytics", "analytics_source", "forecast"] as const;
export type SheetExportKind = (typeof SHEET_EXPORTS)[number];

export function isSheetExportKind(value: unknown): value is SheetExportKind {
  return typeof value === "string" && (SHEET_EXPORTS as readonly string[]).includes(value);
}

/** The error codes the Sheets routes answer with, so a button can say what to do. */
export type SheetsErrorCode = "not_connected" | "reconnect" | "not_configured" | "cannot_open" | "changed";
