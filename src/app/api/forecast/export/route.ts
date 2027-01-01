import { connection } from "next/server";
import { toCsv } from "@/lib/csv";
import { csvDollars } from "@/lib/forecast";
import { apiUser } from "@/server/api-auth";
import { getForecastRows } from "@/server/forecast";

/**
 * GET /api/forecast/export: "Download CSV" on Forecast (unit 4.4, done rules
 * reporting.md 4, 10 and 17). One row per person × month, as the viewer may
 * see them: admins every listed person, Unassigned and Team; a rep only their
 * own rows and Team's (`getForecastRows` runs `requireUser()` and shapes the
 * rows by role). 401 when signed out (`apiUser`). Months are US Eastern
 * calendar months, labelled "January 2027"; money is plain dollars
 * ("12500.00"); Won so far is empty where the page shows "—". The file is
 * named for this month. Reads only.
 */
export async function GET() {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { months, rows } = await getForecastRows();
  const header = [
    "Person",
    "Role",
    "Month (ET)",
    "Month start",
    "Month end",
    "Weighted total (USD)",
    "Best case (USD)",
    "Open leads",
    "Won so far (USD)",
    "Won leads",
  ];
  const out = rows.flatMap((row) => {
    const name = row.kind === "team" ? "Team" : (row.person?.name ?? "");
    const role = row.person?.role === "admin" ? "Admin" : row.person?.role === "rep" ? "Rep" : "";
    return months.map((month, i) => {
      const cell = row.cells[i];
      return [
        name,
        role,
        month.label,
        month.from,
        month.to,
        csvDollars(cell.weighted),
        csvDollars(cell.bestCase),
        cell.openCount,
        csvDollars(cell.wonSoFar),
        cell.wonSoFar === null ? "" : cell.wonCount,
      ];
    });
  });
  return new Response(toCsv(header, out), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="properlypr-forecast-${months[0].key}.csv"`,
      "Cache-Control": "no-store",
      "X-Row-Count": String(out.length),
    },
  });
}
