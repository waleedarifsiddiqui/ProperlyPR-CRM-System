import { connection, type NextRequest } from "next/server";
import { parseLeadQuery } from "@/lib/lead-query";
import { easternDate } from "@/lib/time";
import { apiUser } from "@/server/api-auth";
import { exportLeadsCsv } from "@/server/leads";

/**
 * GET /api/leads/export?<filters>: "Download CSV" for the current filter, in
 * the 24-column organizations format. Do-not-call leads are always left out
 * (src/server/leads.ts, exportLeadsCsv); the count left out is in the
 * X-Left-Out-Do-Not-Call header.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const query = parseLeadQuery(request.nextUrl.searchParams);
  const { csv, leftOutDoNotCall } = await exportLeadsCsv(query);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-organizations-${easternDate()}.csv"`,
      "Cache-Control": "no-store",
      "X-Left-Out-Do-Not-Call": String(leftOutDoNotCall),
    },
  });
}
