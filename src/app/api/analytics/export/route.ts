import { connection, type NextRequest } from "next/server";
import {
  analyticsExportName,
  analyticsExportTable,
  parsePeriod,
  sourceConversionExportName,
  sourceConversionExportTable,
} from "@/lib/analytics";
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
 *
 * `&table=source` (unit 4.3b, done rule lead-source.md 3): the Conversion by
 * source table instead, shaped the same way (admins: every lead; a rep: their
 * own leads only), with its own audit row (the same action, `details.table`
 * "conversion_by_source").
 *
 * Unit 6.5: the header and rows come from `analyticsExportTable` (and, since
 * the batch 8 merge, `sourceConversionExportTable`), which Send to Google
 * Sheet uses too.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const period = parsePeriod(request.nextUrl.searchParams);
  // `getSalesAnalytics` runs `requireUser()` itself and shapes the rows by that user's role.
  const data = await getSalesAnalytics(period);
  if (request.nextUrl.searchParams.get("table") === "source") {
    const { bySource } = data;
    const { header, rows } = sourceConversionExportTable(bySource, period);
    // Unit 6.3 (done rule platform.md 7, "exports"): who downloaded which period of this table.
    await audit(await getDb(), {
      actor: auth.user,
      action: "export.analytics_csv",
      target: { type: "export", label: "Sales Analytics: Conversion by source" },
      details: { table: "conversion_by_source", scope: bySource.scope, from: period.from, to: period.to, rows: rows.length },
    });
    return new Response(toCsv(header, rows), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${sourceConversionExportName(period)}.csv"`,
        "Cache-Control": "no-store",
        "X-Row-Count": String(rows.length),
      },
    });
  }
  const { header, rows } = analyticsExportTable(data.rows, period);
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
      "Content-Disposition": `attachment; filename="${analyticsExportName(period)}.csv"`,
      "Cache-Control": "no-store",
      "X-Row-Count": String(rows.length),
    },
  });
}
