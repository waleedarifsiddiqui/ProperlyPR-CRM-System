import { googleConfig, GoogleApiError, GOOGLE_TIMEOUT_MS, type GoogleConfig } from "./google-api";

/**
 * A small client for the Google Sheets API v4 and Drive API v3 requests unit
 * 6.5 needs, and nothing else (raw `fetch`, like src/server/google-calendar.ts):
 *
 * - `spreadsheets.create` (a new spreadsheet with its tabs sized to the data);
 * - `spreadsheets.get` with `fields` (the title and the tabs, never cells);
 * - `spreadsheets.values.get` with `valueRenderOption=FORMATTED_VALUE` (the
 *   import reads a tab as the person sees it);
 * - `spreadsheets.values.batchUpdate` with `valueInputOption=RAW`, always:
 *   nothing written is parsed, so a cell starting with "=" stays text and
 *   never runs as a formula;
 * - `spreadsheets.batchUpdate` with `addSheet` and `updateSheetProperties`
 *   (the live Sheet's tabs and their sizes);
 * - Drive `permissions.list`, `permissions.create` (an editor, no
 *   notification email) and `permissions.delete`, on the live Sheet only.
 *
 * OAuth is src/server/google-api.ts's; nothing here revokes anything. Every
 * request times out after 15 seconds and nothing is retried. Tokens are never
 * logged or put in an error message. `GOOGLE_API_BASE_URL` points it at the
 * e2e fake (src/app/api/test/google), only where the test routes are on.
 */

export interface SheetTab {
  sheetId: number;
  title: string;
  index: number;
}

export interface SpreadsheetInfo {
  spreadsheetId: string;
  url: string;
  title: string;
  tabs: SheetTab[];
}

export interface DrivePermission {
  id: string;
  type: string;
  role: string;
  emailAddress: string | null;
}

export type SheetCellValue = string | number;

export interface SheetsClient {
  createSpreadsheet(
    accessToken: string,
    input: { title: string; tabs: { title: string; rowCount: number; columnCount: number }[] },
  ): Promise<SpreadsheetInfo>;
  /** Throws `not_found` (404) or `rejected` with status 403 when the person can't open it. */
  getSpreadsheet(accessToken: string, spreadsheetId: string): Promise<SpreadsheetInfo>;
  /** A range's formatted values, rows as Google returns them (trailing empty cells left out). */
  readValues(accessToken: string, spreadsheetId: string, range: string): Promise<string[][]>;
  /** Writes each range with `valueInputOption=RAW`. */
  writeValues(accessToken: string, spreadsheetId: string, data: { range: string; values: SheetCellValue[][] }[]): Promise<void>;
  /** `spreadsheets.batchUpdate`; returns the replies (an `addSheet` reply carries the new tab's properties). */
  batchUpdate(accessToken: string, spreadsheetId: string, requests: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
  listPermissions(accessToken: string, fileId: string, pageToken?: string | null): Promise<{ permissions: DrivePermission[]; nextPageToken: string | null }>;
  /** An editor (`writer`) permission for one address, with no notification email. */
  addEditor(accessToken: string, fileId: string, email: string): Promise<DrivePermission>;
  /** Gone already (404) counts as done. */
  removePermission(accessToken: string, fileId: string, permissionId: string): Promise<void>;
}

function short(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 240 ? `${one.slice(0, 240)}…` : one;
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Google's error answer (Sheets or Drive) as a GoogleApiError with a message people can read. */
export function sheetsError(status: number, body: Record<string, unknown>): GoogleApiError {
  const error = (body.error && typeof body.error === "object" ? body.error : {}) as Record<string, unknown>;
  const message = typeof error.message === "string" ? short(error.message) : "";
  const details = JSON.stringify(body).toLowerCase();
  if (status === 401) return new GoogleApiError("unauthorized", "Google didn't accept the CRM's permission for Google Sheets.", 401);
  if (status === 403 && /accessnotconfigured|service_disabled|has not been used in project|is disabled/.test(details)) {
    return new GoogleApiError(
      "api_disabled",
      "Google Sheets isn't switched on for the CRM yet (the Google Sheets API or the Google Drive API isn't enabled in its Google Cloud project). Ask an admin.",
      403,
    );
  }
  if (status === 403 && /scope_insufficient|insufficient authentication scope|insufficientpermissions/.test(details)) {
    return new GoogleApiError("insufficient_scope", "The CRM's permission doesn't cover Google Sheets any more. Connect Google Sheets again on Settings.", 403);
  }
  if (status === 429 || (status === 403 && /ratelimit|rate limit|quota|limit exceeded|resource_exhausted/.test(details))) {
    return new GoogleApiError("rate_limited", "Google Sheets is busy. Try again in a minute.", status);
  }
  if (status === 404) return new GoogleApiError("not_found", "Google has no Sheet with that link.", 404);
  if (status >= 500) return new GoogleApiError("server", "Google Sheets had a problem. Try again in a moment.", status);
  return new GoogleApiError("rejected", `Google Sheets refused: ${message || `HTTP ${status}`}`, status);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function readTabs(body: Record<string, unknown>): SheetTab[] {
  return (Array.isArray(body.sheets) ? body.sheets : []).flatMap((s: unknown) => {
    const sheet = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    const p = (sheet.properties && typeof sheet.properties === "object" ? sheet.properties : {}) as Record<string, unknown>;
    const title = str(p.title);
    const sheetId = typeof p.sheetId === "number" ? p.sheetId : p.sheetId === undefined ? 0 : NaN;
    if (title === null || !Number.isInteger(sheetId)) return [];
    return [{ sheetId, title, index: typeof p.index === "number" ? p.index : 0 }];
  });
}

function readSpreadsheet(body: Record<string, unknown>, fallbackId: string): SpreadsheetInfo {
  const props = (body.properties && typeof body.properties === "object" ? body.properties : {}) as Record<string, unknown>;
  const spreadsheetId = str(body.spreadsheetId) ?? fallbackId;
  if (!spreadsheetId) throw new GoogleApiError("server", "Google's answer had no spreadsheet id.");
  return {
    spreadsheetId,
    url: str(body.spreadsheetUrl) ?? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`,
    title: str(props.title) ?? "",
    tabs: readTabs(body).sort((a, b) => a.index - b.index),
  };
}

function readPermission(value: unknown): DrivePermission | null {
  const p = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const id = str(p.id);
  if (!id) return null;
  return { id, type: str(p.type) ?? "", role: str(p.role) ?? "", emailAddress: str(p.emailAddress)?.toLowerCase() ?? null };
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export function createSheetsClient(config: Pick<GoogleConfig, "sheetsUrl" | "driveUrl">, fetchImpl: FetchLike = (i, init) => fetch(i, init)): SheetsClient {
  const sheetsBase = config.sheetsUrl.replace(/\/+$/, "");
  const driveBase = config.driveUrl.replace(/\/+$/, "");

  async function call(url: string, accessToken: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(url, {
        ...init,
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
        cache: "no-store",
        signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new GoogleApiError("timeout", `Google Sheets didn't answer within ${GOOGLE_TIMEOUT_MS / 1000} seconds.`);
      }
      throw new GoogleApiError("network", "Google Sheets couldn't be reached. Check the connection and try again.");
    }
  }

  async function json(url: string, accessToken: string, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await call(url, accessToken, init);
    const body = await readBody(response);
    if (!response.ok) throw sheetsError(response.status, body);
    return body;
  }

  const sheet = (id: string) => `${sheetsBase}/spreadsheets/${encodeURIComponent(id)}`;
  const permissions = (fileId: string) => `${driveBase}/files/${encodeURIComponent(fileId)}/permissions`;

  return {
    async createSpreadsheet(accessToken, { title, tabs }) {
      const body = await json(`${sheetsBase}/spreadsheets`, accessToken, {
        method: "POST",
        body: JSON.stringify({
          properties: { title },
          sheets: tabs.map((t, index) => ({
            properties: {
              title: t.title,
              index,
              gridProperties: { rowCount: Math.max(1, t.rowCount), columnCount: Math.max(1, t.columnCount), frozenRowCount: 0 },
            },
          })),
        }),
      });
      return readSpreadsheet(body, "");
    },

    async getSpreadsheet(accessToken, spreadsheetId) {
      const fields = "spreadsheetId,spreadsheetUrl,properties.title,sheets.properties(sheetId,title,index)";
      const body = await json(`${sheet(spreadsheetId)}?${new URLSearchParams({ fields })}`, accessToken, { method: "GET" });
      return readSpreadsheet(body, spreadsheetId);
    },

    async readValues(accessToken, spreadsheetId, range) {
      const params = new URLSearchParams({ valueRenderOption: "FORMATTED_VALUE", majorDimension: "ROWS" });
      const body = await json(`${sheet(spreadsheetId)}/values/${encodeURIComponent(range)}?${params}`, accessToken, { method: "GET" });
      return (Array.isArray(body.values) ? body.values : []).map((row: unknown) =>
        (Array.isArray(row) ? row : []).map((cell: unknown) => (cell === null || cell === undefined ? "" : String(cell))),
      );
    },

    async writeValues(accessToken, spreadsheetId, data) {
      if (data.length === 0) return;
      await json(`${sheet(spreadsheetId)}/values:batchUpdate`, accessToken, {
        method: "POST",
        body: JSON.stringify({ valueInputOption: "RAW", data: data.map((d) => ({ range: d.range, majorDimension: "ROWS", values: d.values })) }),
      });
    },

    async batchUpdate(accessToken, spreadsheetId, requests) {
      if (requests.length === 0) return [];
      const body = await json(`${sheet(spreadsheetId)}:batchUpdate`, accessToken, { method: "POST", body: JSON.stringify({ requests }) });
      return (Array.isArray(body.replies) ? body.replies : []).map((r: unknown) => (r && typeof r === "object" ? (r as Record<string, unknown>) : {}));
    },

    async listPermissions(accessToken, fileId, pageToken) {
      const params = new URLSearchParams({ fields: "nextPageToken,permissions(id,type,role,emailAddress)", pageSize: "100" });
      if (pageToken) params.set("pageToken", pageToken);
      const body = await json(`${permissions(fileId)}?${params}`, accessToken, { method: "GET" });
      return {
        permissions: (Array.isArray(body.permissions) ? body.permissions : []).flatMap((p: unknown) => {
          const read = readPermission(p);
          return read ? [read] : [];
        }),
        nextPageToken: str(body.nextPageToken),
      };
    },

    async addEditor(accessToken, fileId, email) {
      const params = new URLSearchParams({ sendNotificationEmail: "false", fields: "id,type,role,emailAddress" });
      const body = await json(`${permissions(fileId)}?${params}`, accessToken, {
        method: "POST",
        body: JSON.stringify({ type: "user", role: "writer", emailAddress: email }),
      });
      const read = readPermission(body);
      if (!read) throw new GoogleApiError("server", "Google Drive's answer had no permission id.");
      return read;
    },

    async removePermission(accessToken, fileId, permissionId) {
      const response = await call(`${permissions(fileId)}/${encodeURIComponent(permissionId)}`, accessToken, { method: "DELETE" });
      if (response.ok || response.status === 404) return;
      throw sheetsError(response.status, await readBody(response));
    },
  };
}

/** A tab's name as an A1 range: quoted, with quotes inside doubled ("'Goals & leaderboard'!A1"). */
export function tabRange(title: string, cell = ""): string {
  return `'${title.replace(/'/g, "''")}'${cell ? `!${cell}` : ""}`;
}

type Factory = () => SheetsClient | null;

function fromEnv(): SheetsClient | null {
  const config = googleConfig();
  return config ? createSheetsClient(config) : null;
}

let factory: Factory = fromEnv;

/** For unit tests: the Sheets client to use (null puts the environment's back). */
export function setSheetsClientForTests(next: Factory | null): void {
  factory = next ?? fromEnv;
}

/** The Sheets client this server uses; null when the OAuth client isn't set up. */
export function currentSheetsClient(): SheetsClient | null {
  return factory();
}
