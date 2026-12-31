import { connection } from "next/server";
import { apiUser } from "@/server/api-auth";
import { todayOverdueFor } from "@/server/today-work";

/**
 * GET /api/today/overdue: `{ overdue }`, how much of the signed-in person's
 * own work on Today is past its time (Run 4 R09, done rule today-sections.md
 * 2): missed agreed times, and emails and follow-up calls past due. The
 * sidebar's Today entry shows it, asking again after every lead or task
 * change it hears over the live stream and once a minute (a time passing
 * makes a row overdue without any event). Read from the same `todayWork` as
 * the page, so the two never disagree. 401 when not signed in.
 */
export async function GET() {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const overdue = await todayOverdueFor(auth.user);
  return Response.json({ overdue }, { headers: { "Cache-Control": "no-store" } });
}
