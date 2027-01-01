import { connection, type NextRequest } from "next/server";
import { csvHeading, csvMetric, METRIC_GROUPS, metricValue, parsePeriod } from "@/lib/analytics";
import { toCsv } from "@/lib/csv";
import { getSalesAnalytics } from "@/server/analytics";
import { getDb } from "@/db/client";
import { apiUser } from "@/server/api-auth";
import { audit } from "@/server/audit";

/**
 * GET /api/analytics/export?period=…&from=&to=: "Download CSV" on Sales
 * Analytics (unit 4.3a, done rule reporting.md 8): the table as the viewer
 * sees it. The role is checked again here (`apiUser` answers 401 to the
 * signed out, then `getSalesAnalytics` runs `requireUser()`): admins get every person's row and
 * Team total, a rep only their own row and Team average (rule 4). The period
 * is in the file name and in two columns, as US Eastern dates. Reads only; the download itself is an audit row (unit 6.3).
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const period = parsePeriod(request.nextUrl.searchParams);
  // `getSalesAnalytics` runs `requireUser()` itself and shapes the rows by that user's role.
  const data = await getSalesAnalytics(period);
  const metrics = METRIC_GROUPS.flatMap((g) => g.metrics);
  const header = ["Person", "Role", "Period start (ET)", "Period end (ET)", ...metrics.map(csvHeading)];
  const rows = data.rows.map((row) => {
    const people = row.kind === "team_average" ? row.people : 1;
    const name =
      row.kind === "team_total" ? "Team total" : row.kind === "team_average" ? `Team average (of ${row.people} people)` : (row.person?.name ?? "");
    const role = row.person ? (row.person.role === "admin" ? "Admin" : "Rep") : "";
    return [name, role, period.from, period.to, ...metrics.map((key) => csvMetric(key, metricValue(key, row.counts, people)))];
  });
  const range = period.from === period.to ? period.from : `${period.from}-to-${period.to}`;
  // Unit 6.3 (done rule platform.md 7, "exports"): who downloaded which period.
  await audit(await getDb(), {
    actor: auth.user,
    action: "export.analytics_csv",
    target: { type: "export", label: "Sales Analytics" },
    details: { from: period.from, to: period.to, rows: rows.length },
  });
  return new Response(toCsv(header, rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-sales-analytics-${range}.csv"`,
      "Cache-Control": "no-store",
      "X-Row-Count": String(rows.length),
    },
  });
}
