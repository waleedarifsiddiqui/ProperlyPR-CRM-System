import { connection, type NextRequest } from "next/server";
import { handleGmailConnectStart } from "@/server/gmail-connect-route";

/**
 * GET /api/gmail/connect?returnTo=<path> (unit 2.10): asks Google for
 * permission to send email from the signed-in person's own Gmail, then
 * returns to `returnTo`, with the result in the short-lived `ppcrm.gmail-result`
 * cookie (src/server/gmail-connect-route.ts). Signed-out or unapproved
 * visitors go to /sign-in. See src/server/gmail-connect.ts.
 */
export async function GET(request: NextRequest) {
  await connection();
  return handleGmailConnectStart(request);
}
