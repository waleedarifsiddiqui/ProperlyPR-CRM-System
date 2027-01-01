import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { isSheetExportKind } from "@/lib/google-sheets";
import { apiUser, jsonError, sameOrigin } from "@/server/api-auth";
import { sheetsErrorResponse } from "@/server/sheets-errors";
import { sendExportToSheet } from "@/server/sheets-export";

/**
 * POST /api/sheets/export?kind=leads|calls|analytics|analytics_source|forecast&<the export's
 * filters> (unit 6.5, done rule google-sheets.md 1): Send to Google Sheet.
 * The same export as the Download CSV beside the button, as a new
 * spreadsheet in the person's own Drive; answers `{ url, title, rowCount, … }`
 * (`SheetExportResult`). For the leads table's selection, a JSON body
 * `{ "ids": [...] }` (as POST /api/leads/export takes it).
 *
 * Every approved user, like the downloads (401 otherwise; the export
 * builders run `requireUser()` and the role rules themselves). Not connected:
 * 409 with `code: "not_connected"` (or `"reconnect"`), so the button can
 * point to Settings. A request from another site is refused (the browser
 * sends Origin on cross-site POSTs); only JSON bodies are read.
 */
export async function POST(request: NextRequest) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Send to Google Sheet can only be started from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const params = new URLSearchParams(request.nextUrl.searchParams);
  const kind = params.get("kind");
  if (!isSheetExportKind(kind)) return jsonError("Unknown export.", 400);
  params.delete("kind");
  let ids: unknown;
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (type.startsWith("application/json")) {
    try {
      ids = ((await request.json()) as { ids?: unknown } | null)?.ids;
    } catch {
      return jsonError("Send the selection as JSON.", 400);
    }
  } else if (request.headers.get("content-length") && request.headers.get("content-length") !== "0") {
    return jsonError("Send the selection as JSON.", 415);
  }
  if (ids !== undefined && kind !== "leads") return jsonError("Only the leads table sends a selection.", 400);
  try {
    const result = await sendExportToSheet(kind, params, ids);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    unstable_rethrow(error);
    const response = sheetsErrorResponse(error);
    if (response) return response;
    console.error("Send to Google Sheet failed", error instanceof Error ? error.name : "error");
    return jsonError("The Sheet wasn't made. Try again in a moment; the CSV download still works.", 500);
  }
}
