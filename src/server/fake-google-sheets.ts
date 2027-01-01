import { randomBytes } from "node:crypto";

/**
 * A pretend Google Sheets and Drive (permissions), for the end-to-end tests'
 * fake Google only (unit 6.5; src/app/api/test/google/[...path]/route.ts,
 * "not found" in a production build). Pure: no I/O. In the shapes the Sheets
 * API v4 and Drive API v3 answer with, as far as the CRM reads them.
 *
 * How it behaves like Google:
 * - a spreadsheet belongs to the account whose token created it (`owner`);
 *   others can open it only with a permission on it (403 otherwise);
 * - `values.batchUpdate` refuses a range past a tab's grid ("exceeds grid
 *   limits"), records the `valueInputOption`, and with `RAW` stores every
 *   value as given (with `USER_ENTERED` a text starting with "=" would be a
 *   formula: recorded as `formula: true` so a test can tell);
 * - `batchUpdate` does `addSheet` and `updateSheetProperties` (grid size,
 *   cells outside the new grid are dropped);
 * - Drive permissions: list, create (`writer`, `sendNotificationEmail`
 *   recorded), delete (404 when gone).
 * For the tests: `seed` (a Sheet someone else made and maybe shared) and
 * `deleteFile` (deleted in Drive).
 */

export interface FakeTab {
  sheetId: number;
  title: string;
  index: number;
  rowCount: number;
  columnCount: number;
  /** Rows of cells; missing cells are empty. */
  values: (string | number)[][];
}

export interface FakePermission {
  id: string;
  type: "user";
  role: "owner" | "writer" | "reader";
  emailAddress: string;
  notified: boolean;
}

export interface FakeSpreadsheet {
  id: string;
  title: string;
  owner: string;
  tabs: FakeTab[];
  permissions: FakePermission[];
  nextSheetId: number;
  /** Made through the API with the CRM's client (what `drive.file` covers); a seeded Sheet isn't. */
  appCreated: boolean;
}

export interface FakeWrite {
  spreadsheetId: string;
  account: string;
  valueInputOption: string;
  ranges: string[];
  rows: number;
  formula: boolean;
}

export interface FakeSheets {
  files: Record<string, FakeSpreadsheet>;
  writes: FakeWrite[];
}

export function createFakeSheets(): FakeSheets {
  return { files: {}, writes: [] };
}

const id = (n = 22) => randomBytes(n).toString("base64url").slice(0, 44);

function urlOf(file: FakeSpreadsheet): string {
  return `https://docs.google.com/spreadsheets/d/${file.id}/edit`;
}

function toJson(file: FakeSpreadsheet) {
  return {
    spreadsheetId: file.id,
    spreadsheetUrl: urlOf(file),
    properties: { title: file.title },
    sheets: file.tabs.map((t) => ({
      properties: { sheetId: t.sheetId, title: t.title, index: t.index, gridProperties: { rowCount: t.rowCount, columnCount: t.columnCount } },
    })),
  };
}

/** Whether `account` may open the file (owner, or any permission). */
export function canOpen(file: FakeSpreadsheet, account: string): boolean {
  const who = account.toLowerCase();
  return file.owner === who || file.permissions.some((p) => p.emailAddress === who);
}

export function fakeCreate(s: FakeSheets, account: string, body: Record<string, unknown>) {
  const props = (body.properties && typeof body.properties === "object" ? body.properties : {}) as Record<string, unknown>;
  const sheets = Array.isArray(body.sheets) ? body.sheets : [];
  const file: FakeSpreadsheet = {
    id: id(),
    title: typeof props.title === "string" ? props.title : "Untitled spreadsheet",
    owner: account.toLowerCase(),
    tabs: [],
    permissions: [],
    nextSheetId: 1,
    appCreated: true,
  };
  file.permissions.push({ id: id(10), type: "user", role: "owner", emailAddress: file.owner, notified: false });
  const list = sheets.length ? sheets : [{ properties: { title: "Sheet1" } }];
  list.forEach((entry: unknown, index: number) => {
    const p = ((entry as Record<string, unknown>)?.properties ?? {}) as Record<string, unknown>;
    const grid = (p.gridProperties ?? {}) as Record<string, unknown>;
    file.tabs.push({
      sheetId: index === 0 ? 0 : file.nextSheetId++ * 1000,
      title: typeof p.title === "string" ? p.title : `Sheet${index + 1}`,
      index,
      rowCount: typeof grid.rowCount === "number" ? grid.rowCount : 1000,
      columnCount: typeof grid.columnCount === "number" ? grid.columnCount : 26,
      values: [],
    });
  });
  s.files[file.id] = file;
  return toJson(file);
}

export function fakeSeed(s: FakeSheets, input: { owner: string; title: string; tabs: { title: string; values: string[][] }[]; shareWith: string[] }) {
  const file: FakeSpreadsheet = { id: id(), title: input.title, owner: input.owner.toLowerCase(), tabs: [], permissions: [], nextSheetId: 1, appCreated: false };
  file.permissions.push({ id: id(10), type: "user", role: "owner", emailAddress: file.owner, notified: false });
  for (const email of input.shareWith) file.permissions.push({ id: id(10), type: "user", role: "reader", emailAddress: email.toLowerCase(), notified: false });
  input.tabs.forEach((t, index) => {
    file.tabs.push({
      sheetId: index === 0 ? 0 : 1000 + index,
      title: t.title,
      index,
      rowCount: Math.max(1000, t.values.length),
      columnCount: Math.max(26, ...t.values.map((r) => r.length)),
      values: t.values,
    });
  });
  s.files[file.id] = file;
  return { id: file.id, url: `${urlOf(file)}#gid=0` };
}

export function fakeGet(file: FakeSpreadsheet) {
  return toJson(file);
}

/** "'Tab name'!B3" / "Tab" / "'It''s'" → the tab title and the top-left cell (0-based). */
export function parseRange(range: string): { title: string; row: number; col: number } | null {
  const m = /^(?:'((?:[^']|'')*)'|([^!]+?))(?:!([A-Z]+)(\d+)(?::[A-Z]+\d+)?)?$/.exec(range);
  if (!m) return null;
  const title = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
  if (!m[3]) return { title, row: 0, col: 0 };
  let col = 0;
  for (const ch of m[3]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { title, row: Number(m[4]) - 1, col: col - 1 };
}

export function fakeReadValues(file: FakeSpreadsheet, range: string): { range: string; majorDimension: string; values?: string[][] } | null {
  const r = parseRange(range);
  const t = r && file.tabs.find((x) => x.title === r.title);
  if (!t) return null;
  // Like Google: trailing empty cells and rows are left out; every value comes back formatted (a string).
  const rows = t.values.map((row) => {
    const out = row.map((v) => String(v ?? ""));
    while (out.length && out[out.length - 1] === "") out.pop();
    return out;
  });
  while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
  return rows.length ? { range, majorDimension: "ROWS", values: rows } : { range, majorDimension: "ROWS" };
}

export function fakeWriteValues(s: FakeSheets, file: FakeSpreadsheet, account: string, body: Record<string, unknown>): { ok: true } | { error: string } {
  const option = typeof body.valueInputOption === "string" ? body.valueInputOption : "";
  if (option !== "RAW" && option !== "USER_ENTERED") return { error: "Invalid valueInputOption" };
  const data = Array.isArray(body.data) ? body.data : [];
  const ranges: string[] = [];
  let rows = 0;
  let formula = false;
  for (const entry of data) {
    const d = (entry ?? {}) as Record<string, unknown>;
    const range = typeof d.range === "string" ? d.range : "";
    const r = parseRange(range);
    const t = r && file.tabs.find((x) => x.title === r.title);
    if (!r || !t) return { error: `Unable to parse range: ${range}` };
    const values = (Array.isArray(d.values) ? d.values : []) as (string | number)[][];
    const width = values.reduce((max, v) => Math.max(max, v.length), 0);
    // Like Google: no cell may hold more than 50,000 characters.
    if (values.some((row) => row.some((v) => typeof v === "string" && v.length > 50_000))) {
      return { error: "Your input contains more than the maximum of 50000 characters in a single cell." };
    }
    if (r.row + values.length > t.rowCount || r.col + width > t.columnCount) {
      return { error: `Range (${range}) exceeds grid limits. Max rows: ${t.rowCount}, max columns: ${t.columnCount}` };
    }
    values.forEach((row, i) => {
      const target = (t.values[r.row + i] ??= []);
      row.forEach((v, j) => {
        if (option === "USER_ENTERED" && typeof v === "string" && v.startsWith("=")) formula = true;
        target[r.col + j] = v;
      });
    });
    for (let i = 0; i < t.values.length; i++) t.values[i] ??= [];
    ranges.push(range);
    rows += values.length;
  }
  s.writes.push({ spreadsheetId: file.id, account, valueInputOption: option, ranges, rows, formula });
  return { ok: true };
}

export function fakeBatchUpdate(file: FakeSpreadsheet, body: Record<string, unknown>): { replies: Record<string, unknown>[] } | { error: string } {
  const replies: Record<string, unknown>[] = [];
  for (const entry of Array.isArray(body.requests) ? body.requests : []) {
    const req = (entry ?? {}) as Record<string, Record<string, unknown>>;
    if (req.addSheet) {
      const p = (req.addSheet.properties ?? {}) as Record<string, unknown>;
      const grid = (p.gridProperties ?? {}) as Record<string, unknown>;
      const title = typeof p.title === "string" ? p.title : `Sheet${file.tabs.length + 1}`;
      if (file.tabs.some((t) => t.title === title)) return { error: `A sheet with the name "${title}" already exists.` };
      const tab: FakeTab = {
        sheetId: file.nextSheetId++ * 1000,
        title,
        index: file.tabs.length,
        rowCount: typeof grid.rowCount === "number" ? grid.rowCount : 1000,
        columnCount: typeof grid.columnCount === "number" ? grid.columnCount : 26,
        values: [],
      };
      file.tabs.push(tab);
      replies.push({ addSheet: { properties: { sheetId: tab.sheetId, title: tab.title, index: tab.index } } });
    } else if (req.updateSheetProperties) {
      const p = (req.updateSheetProperties.properties ?? {}) as Record<string, unknown>;
      const grid = (p.gridProperties ?? {}) as Record<string, unknown>;
      const tab = file.tabs.find((t) => t.sheetId === p.sheetId);
      if (!tab) return { error: `No grid with id: ${String(p.sheetId)}` };
      if (typeof grid.rowCount === "number") tab.rowCount = grid.rowCount;
      if (typeof grid.columnCount === "number") tab.columnCount = grid.columnCount;
      tab.values = tab.values.slice(0, tab.rowCount).map((row) => (row ?? []).slice(0, tab.columnCount));
      replies.push({});
    } else {
      return { error: "Unsupported request" };
    }
  }
  return { replies };
}

export function fakeListPermissions(file: FakeSpreadsheet) {
  return { permissions: file.permissions.map((p) => ({ id: p.id, type: p.type, role: p.role, emailAddress: p.emailAddress })) };
}

export function fakeAddPermission(file: FakeSpreadsheet, body: Record<string, unknown>, notify: boolean) {
  const email = typeof body.emailAddress === "string" ? body.emailAddress.toLowerCase() : "";
  if (!email || body.type !== "user") return null;
  const role = body.role === "writer" ? "writer" : "reader";
  const found = file.permissions.find((p) => p.emailAddress === email);
  if (found) {
    if (found.role !== "owner") found.role = role;
    return { id: found.id, type: found.type, role: found.role, emailAddress: found.emailAddress };
  }
  const p: FakePermission = { id: id(10), type: "user", role, emailAddress: email, notified: notify };
  file.permissions.push(p);
  return { id: p.id, type: p.type, role: p.role, emailAddress: p.emailAddress };
}

export function fakeRemovePermission(file: FakeSpreadsheet, permissionId: string): boolean {
  const before = file.permissions.length;
  file.permissions = file.permissions.filter((p) => p.id !== permissionId || p.role === "owner");
  return file.permissions.length < before;
}
