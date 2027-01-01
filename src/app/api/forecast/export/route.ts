import { connection } from "next/server";
import { toCsv } from "@/lib/csv";
import { getDb } from "@/db/client";
import { forecastExportName, forecastExportTable } from "@/lib/forecast";
import { apiUser } from "@/server/api-auth";
import { audit } from "@/server/audit";
import { getForecastRows } from "@/server/forecast";

/**
 * GET /api/forecast/export: "Download CSV" on Forecast (unit 4.4, done rules
 * reporting.md 4, 10 and 17). One row per person × month, as the viewer may
 * see them: admins every listed person, Unassigned and Team; a rep only their
 * own rows and Team's (`getForecastRows` runs `requireUser()` and shapes the
 * rows by role). 401 when signed out (`apiUser`). Months are US Eastern
 * calendar months, labelled "January 2027"; money is plain dollars
 * ("12500.00"); Won so far is empty where the page shows "—". The file is
 * named for this month. Reads only; the download itself is an audit row (unit 6.3).
 * Unit 6.5: the header and rows come from `forecastExportTable`, which Send
 * to Google Sheet uses too.
 */
export async function GET() {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { months, rows } = await getForecastRows();
  const table = forecastExportTable(months, rows);
  // Unit 6.3 (done rule platform.md 7, "exports"): who downloaded the forecast.
  await audit(await getDb(), {
    actor: auth.user,
    action: "export.forecast_csv",
    target: { type: "export", label: "Forecast" },
    details: { rows: table.rows.length, months: months.map((m) => m.key) },
  });
  return new Response(toCsv(table.header, table.rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${forecastExportName(months)}.csv"`,
      "Cache-Control": "no-store",
      "X-Row-Count": String(table.rows.length),
    },
  });
}
