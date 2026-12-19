import { connection } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { listLeadCalls } from "@/server/calls";
import { NotFoundError } from "@/server/errors";

/**
 * GET /api/leads/:id/calls: the lead's calls for the slide-over's Calls panel
 * (unit 2.3). `listLeadCalls` runs `requireUser()` and the lead's visibility
 * rule; a lead the person may not see is 404, as for the lead itself.
 */
export async function GET(_request: Request, { params }: RouteContext<"/api/leads/[id]/calls">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    return Response.json(await listLeadCalls(id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}
