import { connection, type NextRequest } from "next/server";
import { handleSheetsConnectStart } from "@/server/sheets-connect-route";

/**
 * GET /api/sheets/connect?kind=person|live&returnTo=<path> (unit 6.5): asks
 * Google for the Google Sheets permissions, then returns to `returnTo` with
 * the result in the short-lived `ppcrm.sheets-result` cookie. `person` (the
 * default): the signed-in person's own Google account, for Send to Google
 * Sheet and the import from a Sheet link. `live`: the live reporting Sheet,
 * only for the person who signs in as social@properlypr.com (anyone else comes
 * back with `not_allowed`). Signed-out or unapproved visitors go to /sign-in.
 * See src/server/sheets-connect.ts.
 */
export async function GET(request: NextRequest) {
  await connection();
  return handleSheetsConnectStart(request);
}
