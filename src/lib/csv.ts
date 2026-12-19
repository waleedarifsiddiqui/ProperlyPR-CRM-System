/**
 * CSV writing for "Download CSV". Every field is quoted, like the sample files
 * in docs/samples/, and lines end with CRLF (RFC 4180).
 *
 * Spreadsheet formula injection: a cell that starts with =, +, -, @, a tab or
 * a carriage return is prefixed with an apostrophe so Excel and Google Sheets
 * show it as text instead of running it. Plain numbers (phone, revenue) are
 * left alone.
 */

/** The 24 columns of the organizations CSV, in the order of docs/samples/organizations.csv. */
export const ORGANIZATION_CSV_COLUMNS = [
  "Organization",
  "EIN",
  "Person name",
  "Contact role",
  "Phone",
  "Working email",
  "Published email candidate",
  "Email allowed?",
  "Permission evidence",
  "Website",
  "Domain",
  "Mailing address",
  "Assigned rep",
  "Focus area",
  "Mission / programs",
  "Reported revenue (USD)",
  "Tax period",
  "Research notes",
  "Research source",
  "Work tab",
  "Status",
  "Next step",
  "Due date",
  "Agreed time (ET)",
] as const;

export type OrganizationCsvColumn = (typeof ORGANIZATION_CSV_COLUMNS)[number];
export type OrganizationCsvRow = Record<OrganizationCsvColumn, string>;

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: string | number | null | undefined): string {
  let text = value == null ? "" : String(value);
  if (FORMULA_START.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(header: readonly string[], rows: readonly (readonly (string | number | null | undefined)[])[]): string {
  const lines = [header.map(csvCell).join(","), ...rows.map((row) => row.map(csvCell).join(","))];
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Minimal RFC 4180 parser (quoted fields, doubled quotes, CRLF or LF). Used by
 * the seed to read docs/samples/organizations.csv and by tests to read
 * exports back. The CSV import (roadmap 1.4) may replace it with a fuller one.
 */
export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}
