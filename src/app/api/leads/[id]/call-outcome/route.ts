import type { NextRequest } from "next/server";
import { connection } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { getCallOutcome } from "@/server/call-outcome";
import { NotFoundError } from "@/server/errors";

/**
 * GET /api/leads/:id/call-outcome?sid=<JustCall call id>: unit 3.25, for the
 * dock's outcome prompt after a call to the lead made from the CRM ended (the
 * lead as the outcome buttons need it, and whether JustCall's disposition, or
 * someone on another screen, has logged the call's outcome already). Read
 * only. `getCallOutcome` runs `requireUser()` and the lead's visibility rule;
 * a lead the person may not see is 404, as for the lead itself.
 */
export async function GET(request: NextRequest, { params }: RouteContext<"/api/leads/[id]/call-outcome">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    const result = await getCallOutcome(id, request.nextUrl.searchParams.get("sid"));
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}
