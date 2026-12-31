import { connection } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { NotFoundError } from "@/server/errors";
import { getLead } from "@/server/leads";
import { getOrganizationReviewItems } from "@/server/review";

/**
 * GET /api/leads/:id: the lead record and timeline for the slide-over, with
 * the organization's open "Needs review" items (`reviewItems`, Run 4:
 * slide-over.md rule 1, as the full record shows them).
 */
export async function GET(_request: Request, { params }: RouteContext<"/api/leads/[id]">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    const lead = await getLead(id);
    const reviewItems = await getOrganizationReviewItems(lead.organizationId);
    return Response.json({ ...lead, reviewItems }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}
