import { connection, type NextRequest } from "next/server";
import { handleCalendarConnectStart } from "@/server/calendar-connect-route";

/**
 * GET /api/calendar/connect?returnTo=<path> (unit 5.6; since unit 3.19a the
 * company meetings calendar, admins only): asks Google for permission to see
 * the company calendar's free times and add meetings to it, then returns to
 * `returnTo` with the result in the short-lived `ppcrm.calendar-result`
 * cookie. Signed-out or unapproved visitors go to /sign-in; a rep comes back
 * with `not_allowed` and nothing happens. See src/server/calendar-connect.ts.
 */
export async function GET(request: NextRequest) {
  await connection();
  return handleCalendarConnectStart(request);
}
