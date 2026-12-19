import { connection } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { NotFoundError } from "@/server/errors";
import { getLead } from "@/server/leads";

/** GET /api/leads/:id: the lead record and timeline for the slide-over. */
export async function GET(_request: Request, { params }: RouteContext<"/api/leads/[id]">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    const lead = await getLead(id);
    return Response.json(lead, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}
