import { ORGANIZATION_CSV_COLUMNS, parseCsv, type OrganizationCsvColumn } from "./csv";
import { normalizePhone } from "./phone";
import { parseStatus } from "./statuses";
import { easternInstant } from "./time";

/**
 * Reading the organizations CSV (unit 1.4): which columns a file has, and
 * what each row becomes. Pure, no database: the import server functions
 * (src/server/imports.ts) and the mock seed (src/db/seed-data.ts) both use it.
 *
 * - Headers are matched by name, ignoring case, spaces and punctuation
 *   ("ORGANIZATION", "email allowed", "Agreed time ET" all match). Only
 *   "Organization" is required; unknown columns are ignored and listed.
 * - Every imported lead starts as New (docs/decisions.md). The file's Status
 *   is kept as `importedStatus`, for reference.
 * - A Status (or Work tab) of "Do not call" or "No call-back" sets the lead's
 *   do-not-call flag, so nothing can call, text, email or export it later
 *   (done rules 2 and 5).
 * - Dates are YYYY-MM-DD (M/D/YYYY from a spreadsheet is accepted too);
 *   "Agreed time (ET)" is a US Eastern wall-clock time. A date that can't be
 *   read makes the row invalid, and the row is skipped.
 */

export const REQUIRED_COLUMNS: readonly OrganizationCsvColumn[] = ["Organization"];

/** Files larger than this are refused before they are read. */
export const IMPORT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * UTF-8 (what Google Sheets and "CSV UTF-8" in Excel write). A file that isn't
 * valid UTF-8 is read as Windows-1252, the "CSV (Comma delimited)" Excel
 * writes on Windows, so "Café" doesn't become "Caf\uFFFD".
 */
export function decodeCsv(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** How a header is compared: lower case, letters and digits only. */
export function headerKey(header: string): string {
  return header
    .replace(/^\uFEFF/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Other spellings people use for the same column (by headerKey). */
const ALIASES: Record<string, OrganizationCsvColumn> = {
  organizationname: "Organization",
  orgname: "Organization",
  agreedtime: "Agreed time (ET)",
  reportedrevenue: "Reported revenue (USD)",
  revenue: "Reported revenue (USD)",
  emailallowed: "Email allowed?",
  mission: "Mission / programs",
  phonenumber: "Phone",
  rep: "Assigned rep",
};

const BY_KEY = new Map<string, OrganizationCsvColumn>([
  ...Object.entries(ALIASES),
  ...ORGANIZATION_CSV_COLUMNS.map((c) => [headerKey(c), c] as const),
]);

export interface ColumnMapping {
  /** Column → index in each row. */
  index: Partial<Record<OrganizationCsvColumn, number>>;
  /** Headers that matched, as written in the file. */
  matched: { header: string; column: OrganizationCsvColumn }[];
  /** Required columns the file lacks; the import can't go ahead without them. */
  missingRequired: OrganizationCsvColumn[];
  /** Optional columns the file lacks; those fields stay empty. */
  missingOptional: OrganizationCsvColumn[];
  /** Headers that matched nothing (or repeated a column already matched). */
  ignored: string[];
}

export function mapHeaders(headers: readonly string[]): ColumnMapping {
  const index: ColumnMapping["index"] = {};
  const matched: ColumnMapping["matched"] = [];
  const ignored: string[] = [];
  headers.forEach((raw, i) => {
    const header = raw.replace(/^\uFEFF/, "").trim();
    const column = BY_KEY.get(headerKey(header));
    if (column && index[column] === undefined) {
      index[column] = i;
      matched.push({ header, column });
    } else if (header) {
      ignored.push(header);
    }
  });
  const missing = ORGANIZATION_CSV_COLUMNS.filter((c) => index[c] === undefined);
  return {
    index,
    matched,
    missingRequired: missing.filter((c) => REQUIRED_COLUMNS.includes(c)),
    missingOptional: missing.filter((c) => !REQUIRED_COLUMNS.includes(c)),
    ignored,
  };
}

// --- Cells ----------------------------------------------------------------------

/**
 * A cell as text: trimmed, and without the apostrophe that Download CSV puts
 * before a cell starting with =, +, -, @ (formula protection), so an exported
 * file re-imports with the same values.
 */
export function cleanCell(value: string | undefined): string {
  const text = (value ?? "").trim();
  return /^'[=+\-@\t\r]/.test(text) ? text.slice(1) : text;
}

function orNull(text: string): string | null {
  return text ? text : null;
}

const pad = (n: number) => String(n).padStart(2, "0");

function validDate(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** "2026-12-03" or "12/3/2026" → "2026-12-03"; "" → null; anything else → undefined (unreadable). */
export function parseCsvDate(text: string): string | null | undefined {
  if (!text) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3])) ?? undefined;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (m) return validDate(Number(m[3]), Number(m[1]), Number(m[2])) ?? undefined;
  return undefined;
}

/**
 * "Agreed time (ET)": an Eastern wall-clock time with its date, e.g.
 * "2026-12-19 14:30", "2026-12-19T14:30:00", "2026-12-19 2:30 PM" or
 * "12/19/2026 2:30 PM". Returns the instant; "" → null; unreadable → undefined.
 */
export function parseEasternDateTime(text: string): Date | null | undefined {
  if (!text) return null;
  const m = /^(\S+?)(?:[ T]+)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/.exec(text);
  if (!m) return undefined;
  const date = parseCsvDate(m[1]);
  if (!date) return undefined;
  let hour = Number(m[2]);
  const minute = Number(m[3]);
  if (minute > 59) return undefined;
  if (m[5]) {
    if (hour < 1 || hour > 12) return undefined;
    const pm = m[5].toLowerCase() === "pm";
    hour = (hour % 12) + (pm ? 12 : 0);
  } else if (hour > 23) {
    return undefined;
  }
  return easternInstant(date, hour, minute);
}

/** "$1,234" → 1234; "" → null; not a whole-ish number → undefined. */
export function parseRevenue(text: string): number | null | undefined {
  const plain = text.replace(/[$,\s]/g, "");
  if (!plain) return null;
  if (!/^-?\d+(\.\d+)?$/.test(plain)) return undefined;
  const value = Math.round(Number(plain));
  return Number.isSafeInteger(value) ? value : undefined;
}

export function parseEmailAllowed(text: string): "yes" | "no" | "unknown" {
  const key = text.toLowerCase();
  if (["yes", "y", "true", "allowed"].includes(key)) return "yes";
  if (["no", "n", "false", "not allowed"].includes(key)) return "no";
  return "unknown";
}

/**
 * Whether a Status or Work tab value means do not call. Errs on the side of
 * caution, because contacting someone who asked not to be is the costly
 * mistake (done rules 2 and 5): any value that *contains* "do not call",
 * "don't call", "no call-back"/"no callback" or the word "DNC" counts, so
 * "Do Not Call - requested" and "DNC (asked twice)" are caught too.
 */
export function meansDoNotCall(text: string): boolean {
  if (!text) return false;
  if (parseStatus(text) === "do_not_call") return true;
  const words = ` ${text.toLowerCase().replace(/[’']/g, "").replace(/[^a-z]+/g, " ").trim()} `;
  return (
    words.includes(" do not call ") ||
    words.includes(" dont call ") ||
    words.includes(" no call back ") ||
    words.includes(" no callback ") ||
    words.includes(" dnc ")
  );
}

/** EINs are compared and stored as their nine digits ("23-7057664" → "237057664"). */
export function normalizeEin(text: string): string | null {
  if (!text) return null;
  const digits = text.replace(/\D/g, "");
  return digits.length === 9 ? digits : text;
}

/** "https://www.Fund101.org/" → "fund101.org": how domains are compared. */
export function domainKey(text: string | null | undefined): string | null {
  if (!text) return null;
  const host = text
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#]/)[0];
  return host || null;
}

/** Names are compared ignoring case and repeated spaces. */
export function nameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

// --- Rows -----------------------------------------------------------------------

export interface ParsedOrganization {
  name: string;
  ein: string | null;
  website: string | null;
  domain: string | null;
  mailingAddress: string | null;
  focusArea: string | null;
  mission: string | null;
  reportedRevenueUsd: number | null;
  taxPeriod: string | null;
  researchNotes: string | null;
  researchSource: string | null;
}

export interface ParsedLead {
  personName: string | null;
  contactRole: string | null;
  /** Ten digits, or null. */
  phone: string | null;
  workingEmail: string | null;
  publishedEmailCandidate: string | null;
  emailAllowed: "yes" | "no" | "unknown";
  permissionEvidence: string | null;
  workTab: string | null;
  /** The file's Status, for reference; the lead's status is New. */
  importedStatus: string | null;
  nextStep: string | null;
  dueDate: string | null;
  agreedTime: Date | null;
  doNotCall: boolean;
}

/** Why a row is skipped. */
export type RowErrorCode = "missing_name" | "bad_due_date" | "bad_agreed_time";

export const ROW_ERROR_LABELS: Record<RowErrorCode, string> = {
  missing_name: "Organization name missing",
  bad_due_date: "Due date isn't a date",
  bad_agreed_time: "Agreed time isn't a date and time",
};

export interface RowError {
  code: RowErrorCode;
  message: string;
}

export interface ParsedRow {
  /** Line number in the file (the header is line 1). */
  line: number;
  /** Problems that skip the row. Empty when the row can be imported. */
  errors: RowError[];
  organization: ParsedOrganization;
  lead: ParsedLead;
  /** The "Assigned rep" cell (a first name), or "". */
  repName: string;
  /** The Phone cell when it had something that isn't a 10-digit US number. */
  invalidPhone: string | null;
}

export function parseRow(cells: readonly string[], mapping: ColumnMapping, line: number): ParsedRow {
  const get = (column: OrganizationCsvColumn) => {
    const i = mapping.index[column];
    return i === undefined ? "" : cleanCell(cells[i]);
  };
  const errors: RowError[] = [];

  const name = get("Organization").replace(/\s+/g, " ");
  if (!name) errors.push({ code: "missing_name", message: "Organization name is missing" });

  const dueText = get("Due date");
  const dueDate = parseCsvDate(dueText);
  if (dueDate === undefined) {
    errors.push({ code: "bad_due_date", message: `Due date "${dueText}" isn't a date (use YYYY-MM-DD)` });
  }

  const agreedText = get("Agreed time (ET)");
  const agreedTime = parseEasternDateTime(agreedText);
  if (agreedTime === undefined) {
    errors.push({
      code: "bad_agreed_time",
      message: `Agreed time "${agreedText}" isn't a date and time (use YYYY-MM-DD HH:MM, Eastern)`,
    });
  }

  // A Reported revenue that can't be read ("about 2M") doesn't skip the row:
  // the row is imported with revenue left empty (user decision, 2026-12-19).
  // Revenue is optional (nonprofits only), so an empty value loses nothing the
  // CRM relies on.
  const revenue = parseRevenue(get("Reported revenue (USD)"));

  const phoneText = get("Phone");
  const phone = normalizePhone(phoneText);
  const status = get("Status");
  const workTab = get("Work tab");

  return {
    line,
    errors,
    organization: {
      name,
      ein: normalizeEin(get("EIN")),
      website: orNull(get("Website")),
      domain: orNull(get("Domain")),
      mailingAddress: orNull(get("Mailing address")),
      focusArea: orNull(get("Focus area")),
      mission: orNull(get("Mission / programs")),
      reportedRevenueUsd: revenue ?? null,
      taxPeriod: orNull(get("Tax period")),
      researchNotes: orNull(get("Research notes")),
      researchSource: orNull(get("Research source")),
    },
    lead: {
      personName: orNull(get("Person name")),
      contactRole: orNull(get("Contact role")),
      phone,
      workingEmail: orNull(get("Working email")),
      publishedEmailCandidate: orNull(get("Published email candidate")),
      emailAllowed: parseEmailAllowed(get("Email allowed?")),
      permissionEvidence: orNull(get("Permission evidence")),
      workTab: orNull(workTab),
      importedStatus: orNull(status),
      nextStep: orNull(get("Next step")),
      dueDate: dueDate ?? null,
      agreedTime: agreedTime ?? null,
      doNotCall: meansDoNotCall(status) || meansDoNotCall(workTab),
    },
    repName: get("Assigned rep").replace(/\s+/g, " "),
    invalidPhone: phoneText && !phone ? phoneText : null,
  };
}

export interface ParsedFile {
  mapping: ColumnMapping;
  rows: ParsedRow[];
  /** Why the file can't be imported at all, or null. */
  blocked: string | null;
}

/** Reads a whole file: the header, then every row that has anything in it. */
export function parseOrganizationsCsv(input: string): ParsedFile {
  // NUL characters can't be stored in Postgres text and never mean anything in a CSV.
  const text = input.replace(/^\uFEFF/, "").replace(/\u0000/g, "");
  // Quotes come in pairs (a quote inside a cell is written twice), so an odd
  // number means one is never closed and the rest of the file would end up in
  // one cell. Refuse the file rather than import a garbled row.
  let quotes = 0;
  for (let i = text.indexOf('"'); i !== -1; i = text.indexOf('"', i + 1)) quotes++;
  if (quotes % 2 === 1) {
    return {
      mapping: mapHeaders(parseCsv(text.split(/\r?\n/, 1)[0] ?? "")[0] ?? []),
      rows: [],
      blocked:
        "A quotation mark in the file is never closed, so the rows after it can't be told apart. Open the file in a spreadsheet, save it as CSV again, and retry.",
    };
  }
  const table = parseCsv(text);
  const [header = [], ...body] = table;
  const mapping = mapHeaders(header);
  const rows: ParsedRow[] = [];
  body.forEach((cells, i) => {
    if (cells.every((c) => !c.trim())) return;
    rows.push(parseRow(cells, mapping, i + 2));
  });
  let blocked: string | null = null;
  if (header.length === 0) {
    blocked = "The file is empty.";
  } else if (mapping.missingRequired.length) {
    blocked = `The file has no ${mapping.missingRequired.map((c) => `"${c}"`).join(" or ")} column, so there is nothing to import. Check that the first line holds the column names.`;
  } else if (rows.length === 0) {
    blocked = "The file has column names but no rows under them.";
  }
  return { mapping, rows, blocked };
}

// --- Reps -----------------------------------------------------------------------

export interface TeamCandidate {
  id: string;
  name: string | null;
  email: string;
}

/** The first name a person is known by: the first word of their name, or of their address. */
export function firstNameOf(user: TeamCandidate): string {
  const fromName = user.name?.trim().split(/\s+/)[0];
  if (fromName) return fromName;
  return user.email.split("@")[0].split(/[._-]/)[0];
}

export type RepMatch =
  | { kind: "none" }
  | { kind: "matched"; user: TeamCandidate }
  | { kind: "unmatched"; candidates: number };

/**
 * Matches the "Assigned rep" cell to one approved user by first name,
 * ignoring case. Blank → none (left unassigned, nothing to review). No one or
 * several people with that first name → unmatched (left unassigned, with a
 * review item). For someone with no name, the whole part of their address
 * before the @ matches too ("sam.lee"), because that is what Download CSV
 * writes for them.
 */
export function matchRep(repName: string, team: readonly TeamCandidate[]): RepMatch {
  const key = repName.trim().toLowerCase();
  if (!key) return { kind: "none" };
  const hits = team.filter(
    (u) => firstNameOf(u).toLowerCase() === key || (!u.name?.trim() && u.email.split("@")[0].toLowerCase() === key),
  );
  if (hits.length === 1) return { kind: "matched", user: hits[0] };
  return { kind: "unmatched", candidates: hits.length };
}
