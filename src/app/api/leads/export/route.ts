import { connection, type NextRequest } from "next/server";
import { EXPORT_LIMIT, parseLeadQuery } from "@/lib/lead-query";
import { easternDate } from "@/lib/time";
import { apiUser } from "@/server/api-auth";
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
  const { csv, rowCount, matchingRows, truncated, leftOutDoNotCall } = await exportLeadsCsv(query, { warm });
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-organizations-${easternDate()}.csv"`,
      "Cache-Control": "no-store",
      "X-Left-Out-Do-Not-Call": String(leftOutDoNotCall),
      "X-Total-Rows": String(matchingRows),
      "X-Row-Count": String(rowCount),
      "X-Row-Limit": String(EXPORT_LIMIT),
      "X-Truncated": truncated ? "1" : "0",
    },
  });
}
