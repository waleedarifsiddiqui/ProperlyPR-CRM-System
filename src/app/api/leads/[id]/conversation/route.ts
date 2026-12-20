import { connection } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { NotFoundError } from "@/server/errors";
import { getLeadConversation } from "@/server/instantly-replies";

/**
 * GET /api/leads/:id/conversation: the lead's Instantly conversation for the
 * record and the slide-over (unit 2.9). `getLeadConversation` runs
 * `requireUser()`, the lead's visibility rule and the campaign rule (a rep
 * sees only the campaigns assigned to them); a lead the person may not see is
 * 404, as for the lead itself.
 */
export async function GET(_request: Request, { params }: RouteContext<"/api/leads/[id]/conversation">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    return Response.json(await getLeadConversation(id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}
