import { connection, type NextRequest } from "next/server";
import { handleGmailConnectStart } from "@/server/gmail-connect-route";

/**
 * GET /api/gmail/connect?returnTo=<path> (units 2.10 and 2.15): asks Google
 * for permission to send email from the CRM's shared mailbox,
 * hunza.k@properlypr.com, then returns to `returnTo`, with the result in the
 * short-lived `ppcrm.gmail-result` cookie (src/server/gmail-connect-route.ts).
 * Only someone signed in as hunza.k@properlypr.com gets as far as Google;
 * anyone else returns at once with "not_allowed". Signed-out or unapproved
 * visitors go to /sign-in. See src/server/gmail-connect.ts.
 */
export async function GET(request: NextRequest) {
  await connection();
  return handleGmailConnectStart(request);
}
