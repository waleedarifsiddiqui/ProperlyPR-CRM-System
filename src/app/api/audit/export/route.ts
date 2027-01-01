import { connection, type NextRequest } from "next/server";
import { parseAuditQuery } from "@/lib/audit";
import { EXPORT_LIMIT } from "@/lib/lead-query";
import { easternDate } from "@/lib/time";
import { apiUser, jsonError } from "@/server/api-auth";
import { exportAuditCsv } from "@/server/audit-log";

/**
 * GET /api/audit/export?<filters>: the audit log's "Download CSV" (unit 6.3),
 * the current filter, newest first, at most EXPORT_LIMIT (10,000) rows, times
 * in US Eastern. Admins only: anyone else gets 404, as the page answers
 * not-found (`exportAuditCsv` runs `requireAdmin()` as well). The download
 * is itself recorded in the log (`export.audit_csv`).
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (auth.user.role !== "admin") return jsonError("Not found.", 404);
  const query = parseAuditQuery(request.nextUrl.searchParams);
  const { csv, rowCount, truncated } = await exportAuditCsv(query);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-audit-log-${easternDate()}.csv"`,
      "Cache-Control": "no-store",
      "X-Row-Count": String(rowCount),
      "X-Row-Limit": String(EXPORT_LIMIT),
      "X-Truncated": truncated ? "1" : "0",
    },
  });
}
