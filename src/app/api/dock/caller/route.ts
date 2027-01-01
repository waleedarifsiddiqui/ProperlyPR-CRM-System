import { connection, type NextRequest } from "next/server";
import { apiUser } from "@/server/api-auth";
import { lookUpCaller } from "@/server/caller-lookup";

/**
 * GET /api/dock/caller?phone=<the caller's number>&sid=<the dialer's call id>: unit 3.9, the dock's
 * caller card while an incoming call rings (docs/done/inbound-calls.md). The
 * leads with the number, as JustCall's webhook will match the call, and what
 * the card shows of each (`lookUpCaller`, src/server/caller-lookup.ts, which
 * runs `requireUser()` and hides the details of leads the person may not
 * open). Read only. A route rather than a Server Action so the lookup never
 * waits behind another action on the page.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const query = request.nextUrl.searchParams;
  const lookup = await lookUpCaller(query.get("phone") ?? "", query.get("sid"));
  return Response.json(lookup, { headers: { "Cache-Control": "no-store" } });
}
