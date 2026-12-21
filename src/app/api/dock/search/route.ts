import { connection, type NextRequest } from "next/server";
import { apiUser } from "@/server/api-auth";
import { searchDock } from "@/server/dock";

/**
 * GET /api/dock/search?q=&channel=call|email: suggestions for the dock's
 * number and To fields (unit 2.14), from the leads the person may see. A
 * route rather than a Server Action: suggestions are fetched on every pause
 * in typing, and Server Actions run one at a time per page.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const params = request.nextUrl.searchParams;
  const suggestions = await searchDock(params.get("q") ?? "", params.get("channel"));
  return Response.json({ suggestions }, { headers: { "Cache-Control": "no-store" } });
}
