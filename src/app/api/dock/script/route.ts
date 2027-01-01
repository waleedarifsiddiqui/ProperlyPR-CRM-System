import { connection, type NextRequest } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { getScriptForCall } from "@/server/call-scripts";
import { NotFoundError } from "@/server/errors";

/**
 * GET /api/dock/script?leadId=<lead>&sid=<the dialer's call id>&mode=inbound&from=dock: unit 3.11, the call
 * script beside the dock during a call to the lead, and the record's "Script" disclosure
 * (docs/done/call-scripts.md rule 2). `getScriptForCall` (src/server/call-scripts.ts) runs
 * `requireUser()` and answers only for a lead the person may see (`canViewLead`, not in Trash);
 * anything else is 404. Read only. A route rather than a Server Action so loading the script never
 * waits behind another action on the page (Server Actions run one at a time).
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const query = request.nextUrl.searchParams;
  try {
    const script = await getScriptForCall({ leadId: query.get("leadId"), sid: query.get("sid"), mode: query.get("mode"), from: query.get("from") });
    return Response.json(script, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}
