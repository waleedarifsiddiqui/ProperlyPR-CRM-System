import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { apiUser, jsonError, sameOrigin } from "@/server/api-auth";
import { sheetsErrorResponse } from "@/server/sheets-errors";
import { importFromSheet, previewSheetImport, SheetChangedError } from "@/server/sheets-import";

/**
 * POST /api/imports/sheet (unit 6.5, done rule google-sheets.md 2): the CSV
 * import from a Google Sheet link. JSON body:
 *  - `{ "step": "preview", "url": "<link>", "tab"?: <sheetId> }` → the same
 *    preview as a CSV's, plus `sheet: { title, tabs, tab, hash }`;
 *  - `{ "step": "import", "url", "tab", "hash" }` → the same result as a
 *    CSV's; 409 `code: "changed"` when the tab no longer holds what was
 *    previewed (nothing saved).
 * Every approved user, like the CSV import (401 otherwise; the import
 * functions run `requireUser()` and the rep rules). Not connected to Google
 * Sheets: 409 `code: "not_connected"`. A request from another site is refused.
 */
export async function POST(request: NextRequest) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Imports can only be started from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return jsonError("Send the Sheet link as JSON.", 415);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return jsonError("Send the Sheet link as JSON.", 400);
  }
  const step = body.step;
  if (step !== "preview" && step !== "import") return jsonError("Unknown import step.", 400);
  try {
    const result =
      step === "preview"
        ? await previewSheetImport({ url: body.url, tab: body.tab })
        : await importFromSheet({ url: body.url, tab: body.tab, hash: body.hash });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof SheetChangedError) {
      return Response.json({ error: error.message, code: "changed" }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    const response = sheetsErrorResponse(error);
    if (response) return response;
    console.error("Sheet import failed", error instanceof Error ? error.name : "error");
    return jsonError("The import didn't finish and nothing was saved. Try again; if it keeps failing, tell an admin.", 500);
  }
}
