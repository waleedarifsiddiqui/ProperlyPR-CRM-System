import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { isExpectedError, NotFoundError } from "@/server/errors";
import { createFileLink } from "@/server/lead-files";

/**
 * POST /api/files/:id/link `{ preview?: boolean }` (unit 3.6; done rule
 * files.md 3): a download link made on request, `{ url }`, valid 10 minutes
 * and for the signed-in person only. The browser opens it at once and keeps
 * it nowhere. `preview` asks for an image inline; other types always get an
 * attachment link. 404 for a removed file, or one on a lead the person can't
 * see or that is in Trash. JSON only, from the CRM itself.
 */

function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest, { params }: RouteContext<"/api/files/[id]/link">) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Download links can only be asked for from the CRM itself.", 403);
  if (!request.headers.get("content-type")?.includes("application/json")) return jsonError("Send JSON.", 415);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { preview?: unknown };
  try {
    return Response.json(await createFileLink(id, { preview: body.preview === true }), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    if (isExpectedError(error)) return jsonError(error.message, 400);
    throw error;
  }
}
