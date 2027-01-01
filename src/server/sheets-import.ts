import { createHash } from "node:crypto";
import { getDb } from "@/db/client";
import { toCsv } from "@/lib/csv";
import { parseSheetLink } from "@/lib/google-sheets";
import type { ImportPreview, ImportResult } from "@/lib/import-types";
import { IMPORT_MAX_BYTES } from "@/lib/org-import";
import { requireUser } from "./auth";
import { ConflictError, InvalidInputError } from "./errors";
import { GoogleApiError } from "./google-api";
import { tabRange } from "./google-sheets";
import { importOrganizations, previewOrganizationImport } from "./imports";
import { withPersonSheets } from "./sheets-connect";

/**
 * Import from a Google Sheet link (unit 6.5; done rule
 * docs/done/google-sheets.md 2): the CSV import's rules, unchanged. The chosen
 * tab (the one the link points at, else the first) is read with the
 * person's own Google Sheets connection (`spreadsheets.readonly`), as its
 * cells show (formatted values), turned into CSV text with `toCsv`, and handed
 * to the very functions the CSV upload uses (`previewOrganizationImport`,
 * `importOrganizations`, src/server/imports.ts): the same columns, the same
 * 10 MB cap, the same Review items, the same rep rules, and every imported
 * lead starts as New (hard-coded there). The Sheet's title and tab stand in
 * for the file name.
 *
 * Preview and import each read the Sheet: the import reads it again and
 * goes ahead only when the tab still holds exactly what was previewed (a
 * SHA-256 of the CSV text, `sheetHash`); otherwise it refuses with
 * `code: "changed"` and nothing is saved, so what is imported is always what
 * the person checked.
 *
 * A Sheet the person can't open (Google answers 403 or 404): "Share the Sheet
 * with <their connected address> or download it as CSV".
 */

export interface SheetImportSource {
  url: unknown;
  /** The tab's `sheetId`; null or absent: the link's tab, else the first. */
  tab?: unknown;
}

export interface SheetInfo {
  title: string;
  tabs: { sheetId: number; title: string }[];
  tab: number;
  hash: string;
}

export type SheetImportPreview = ImportPreview & { sheet: SheetInfo };

const NOT_A_LINK = "That isn't a Google Sheet link. Copy the link from the Sheet's address bar (it starts with https://docs.google.com/spreadsheets/).";
const TOO_LARGE = "The tab is larger than 10 MB. Split it into smaller tabs and import them one at a time.";

/** The file name the import records: the Sheet's title and tab, without slashes (the import keeps the last path part). */
function sheetFileName(title: string, tab: string): string {
  const clean = (text: string) => text.replace(/[\\/]+/g, "-").replace(/\s+/g, " ").trim();
  return `${clean(title) || "Google Sheet"} (${clean(tab) || "tab"})`.slice(0, 200);
}

async function readSheet(source: SheetImportSource): Promise<{ text: string; fileName: string; sheet: SheetInfo }> {
  const user = await requireUser();
  const link = parseSheetLink(source.url);
  if (!link) throw new InvalidInputError(NOT_A_LINK);
  const wanted = typeof source.tab === "number" && Number.isInteger(source.tab) ? source.tab : typeof source.tab === "string" && /^\d{1,12}$/.test(source.tab) ? Number(source.tab) : null;
  const db = await getDb();
  return withPersonSheets(db, user, async (token, sheets, googleEmail) => {
    const cannotOpen = () =>
      new InvalidInputError(`The CRM can't open that Sheet with ${googleEmail}. Share the Sheet with ${googleEmail} or download it as CSV and import the file.`);
    let info;
    try {
      info = await sheets.getSpreadsheet(token, link.spreadsheetId);
    } catch (error) {
      if (error instanceof GoogleApiError && (error.kind === "not_found" || (error.kind === "rejected" && (error.status === 403 || error.status === 400)))) {
        throw cannotOpen();
      }
      throw error;
    }
    if (info.tabs.length === 0) throw new InvalidInputError("That Sheet has no tabs to import.");
    const tab = info.tabs.find((t) => t.sheetId === wanted) ?? info.tabs.find((t) => t.sheetId === link.gid) ?? info.tabs[0];
    let values: string[][];
    try {
      values = await sheets.readValues(token, link.spreadsheetId, tabRange(tab.title));
    } catch (error) {
      if (error instanceof GoogleApiError && (error.kind === "not_found" || (error.kind === "rejected" && error.status === 403))) throw cannotOpen();
      throw error;
    }
    const [header = [], ...rows] = values;
    const width = rows.reduce((max, r) => Math.max(max, r.length), header.length);
    const pad = (row: string[]) => [...row, ...Array<string>(Math.max(0, width - row.length)).fill("")];
    const text = header.length === 0 && rows.length === 0 ? "" : toCsv(pad(header), rows.map(pad));
    if (text.length > IMPORT_MAX_BYTES) throw new InvalidInputError(TOO_LARGE);
    return {
      text,
      fileName: sheetFileName(info.title, tab.title),
      sheet: {
        title: info.title,
        tabs: info.tabs.map((t) => ({ sheetId: t.sheetId, title: t.title })),
        tab: tab.sheetId,
        hash: createHash("sha256").update(text).digest("hex"),
      },
    };
  });
}

/** The preview, as for a CSV file, plus the Sheet's tabs (to pick another) and the hash the import checks. */
export async function previewSheetImport(source: SheetImportSource): Promise<SheetImportPreview> {
  const { text, fileName, sheet } = await readSheet(source);
  const preview = await previewOrganizationImport({ fileName, text });
  return { ...preview, sheet };
}

/** Thrown when the tab changed between the preview and the import; nothing was saved. */
export class SheetChangedError extends ConflictError {
  constructor() {
    super("The Sheet changed since the preview, so nothing was imported. Check the new preview, then import.");
    this.name = "SheetChangedError";
  }
}

/** Imports the tab, if it still holds what was previewed (`hash`). */
export async function importFromSheet(source: SheetImportSource & { hash: unknown }): Promise<ImportResult> {
  const { text, fileName, sheet } = await readSheet(source);
  if (typeof source.hash !== "string" || source.hash !== sheet.hash) throw new SheetChangedError();
  return importOrganizations({ fileName, text });
}
