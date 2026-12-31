import { connection } from "next/server";
import { apiUser } from "@/server/api-auth";
import { getNotificationSummary } from "@/server/task-summary";

/**
 * GET /api/tasks/summary: the signed-in person's notification bell (unit
 * 3.1b): `{ summary }` with their overdue, due-today and new tasks. The live
 * stream (GET /api/events) sends the same summary when it opens and after
 * every change to their tasks; the browser asks here itself only when the
 * US Eastern day turns (midnight, or a tab waking up on a new day), since
 * "due today" changes then without any event. 401 when not signed in.
 */
export async function GET() {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const summary = await getNotificationSummary();
  return Response.json({ summary }, { headers: { "Cache-Control": "no-store" } });
}
