import { connection, type NextRequest } from "next/server";
import { parseCallQuery } from "@/lib/calls";
import { EXPORT_LIMIT } from "@/lib/lead-query";
import { easternDate } from "@/lib/time";
import { apiUser } from "@/server/api-auth";
import { exportCallsCsv } from "@/server/calls";

/**
 * GET /api/calls/export?<filters>: "Download CSV" on Calls (unit 2.3), the
 * current filter, newest first. What each person may see follows the Calls
 * list (src/server/calls.ts, which runs `requireUser()`); a call to a
 * do-not-call lead keeps its row without its contact details, counted in
 * X-Do-Not-Call-Rows.
 *
 * As Organizations' download (unit 1.5): at most EXPORT_LIMIT (10,000) rows;
 * X-Total-Rows (calls the filter matches), X-Row-Count (rows in the file),
 * X-Row-Limit and X-Truncated.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const query = parseCallQuery(request.nextUrl.searchParams);
  const { csv, rowCount, matchingRows, truncated, doNotCallRows } = await exportCallsCsv(query);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-calls-${easternDate()}.csv"`,
      "Cache-Control": "no-store",
      "X-Do-Not-Call-Rows": String(doNotCallRows),
      "X-Total-Rows": String(matchingRows),
      "X-Row-Count": String(rowCount),
      "X-Row-Limit": String(EXPORT_LIMIT),
      "X-Truncated": truncated ? "1" : "0",
    },
  });
}
