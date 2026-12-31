import { connection, type NextRequest } from "next/server";
import { handleCalendarConnectStart } from "@/server/calendar-connect-route";

/**
 * GET /api/calendar/connect?returnTo=<path> (unit 5.6): asks Google for
 * permission to see the signed-in person's free times and add meetings to
 * their own Google Calendar, then returns to `returnTo` with the result in
 * the short-lived `ppcrm.calendar-result` cookie. Signed-out or unapproved
 * visitors go to /sign-in. See src/server/calendar-connect.ts.
 */
export async function GET(request: NextRequest) {
  await connection();
  return handleCalendarConnectStart(request);
}
