import { connection, type NextRequest } from "next/server";
import { EXPORT_LIMIT, parseLeadQuery } from "@/lib/lead-query";
import { easternDate } from "@/lib/time";
import { apiUser, jsonError, sameOrigin } from "@/server/api-auth";
import { isExpectedError } from "@/server/errors";
import { exportLeadsCsv } from "@/server/leads";

/**
 * GET /api/leads/export?<filters>: "Download CSV" for the current filter, in
 * the 24-column organizations format. Do-not-call leads are always left out
 * (src/server/leads.ts, exportLeadsCsv); the count left out is in the
 * X-Left-Out-Do-Not-Call header.
 *
 * One download holds at most EXPORT_LIMIT (10,000) rows. The headers say how
 * many downloadable rows the filter matched, do-not-call ones not counted
 * (X-Total-Rows, the "of N" on the button), how many are in the file
 * (X-Row-Count), the cap (X-Row-Limit) and whether the file stops at it
 * (X-Truncated). The table says so on its button before the download.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const query = parseLeadQuery(request.nextUrl.searchParams);
  // Run 2 (R01): Interested's download is its list: a warm status or a warm open obligation (?list=interested).
  const warm = request.nextUrl.searchParams.get("list") === "interested";
  return csvResponse(await exportLeadsCsv(query, { warm }));
}

/**
 * POST /api/leads/export?<sort> with `{ "ids": [...] }`: Download CSV of the
 * table's selection (unit 3.17, done rule select-all.md 2), which may be every
 * lead the filter matches across pages (up to EXPORT_LIMIT). The same file and
 * headers as GET, in the query string's sort; the selected ids replace its
 * filters (they came from them). Do-not-call leads are left out as always;
 * `X-Left-Out-Not-Found` counts selected leads no longer visible (Trash,
 * reassigned, unknown). A JSON body only, so a plain cross-site form can't
 * send one, and a request from another site is refused (the browser sends
 * Origin on cross-site POSTs, as for imports).
 */
export async function POST(request: NextRequest) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Downloads of a selection can only be started from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return jsonError("Send the selection as JSON.", 415);
  }
  let ids: unknown;
  try {
    ids = ((await request.json()) as { ids?: unknown } | null)?.ids;
  } catch {
    return jsonError("Send the selection as JSON.", 400);
  }
  if (!Array.isArray(ids)) return jsonError("Select at least one lead to download.", 400);
  const query = parseLeadQuery(request.nextUrl.searchParams);
  try {
    return csvResponse(await exportLeadsCsv(query, { ids: ids.filter((id): id is string => typeof id === "string") }));
  } catch (error) {
    if (isExpectedError(error)) return jsonError(error.message, 400);
    throw error;
  }
}

function csvResponse({
  csv,
  rowCount,
  matchingRows,
  truncated,
  leftOutDoNotCall,
  leftOutNotFound,
}: Awaited<ReturnType<typeof exportLeadsCsv>>): Response {
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-organizations-${easternDate()}.csv"`,
      "Cache-Control": "no-store",
      "X-Left-Out-Do-Not-Call": String(leftOutDoNotCall),
      "X-Left-Out-Not-Found": String(leftOutNotFound),
      "X-Total-Rows": String(matchingRows),
      "X-Row-Count": String(rowCount),
      "X-Row-Limit": String(EXPORT_LIMIT),
      "X-Truncated": truncated ? "1" : "0",
    },
  });
}
