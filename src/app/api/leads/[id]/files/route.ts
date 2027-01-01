import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { ForbiddenError, isExpectedError, NotFoundError } from "@/server/errors";
import { listLeadFiles, UploadRefusedError, uploadLeadFile } from "@/server/lead-files";

/**
 * Files on a lead (unit 3.6; done rules files.md 2 and 3).
 *
 * GET  /api/leads/:id/files             the Files section's list and whether this person may add files.
 * POST /api/leads/:id/files?name=<name> one file; the body is the file itself (not FormData), streamed
 *                                       to storage as it arrives (src/server/lead-files.ts), so there is
 *                                       no Server Action body limit; the length (Content-Length, or
 *                                       X-File-Size when a proxy dropped it) is required and at most
 *                                       25 MB. Answers `{ ok: true, file }` or `{ ok: false, error }`
 *                                       (the reason, shown beside the file).
 *
 * 401 when signed out, pending or disabled; 404 for a lead that is in Trash
 * or not the person's to see; 403 for one they may see but not change. A
 * POST from another site is refused (browsers send Origin on cross-site
 * POSTs). Proxy doesn't run for /api (src/proxy.ts), so it never buffers
 * or truncates the body.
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

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The body's length: Content-Length, or the browser's own `X-File-Size` when
 * a proxy in front of the app forwarded the body without Content-Length
 * (chunked). Either way the body must be exactly this long: every byte is
 * counted, and a longer or shorter body is refused.
 */
function declaredSize(request: Request): number {
  for (const name of ["content-length", "x-file-size"]) {
    const value = request.headers.get(name)?.trim();
    if (value && /^\d{1,12}$/.test(value)) return Number(value);
  }
  return Number.NaN;
}

export async function GET(_request: Request, { params }: RouteContext<"/api/leads/[id]/files">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    return Response.json(await listLeadFiles(id), { headers: NO_STORE });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    throw error;
  }
}

export async function POST(request: NextRequest, { params }: RouteContext<"/api/leads/[id]/files">) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Files can only be added from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    const answer = await uploadLeadFile({
      leadId: id,
      name: request.nextUrl.searchParams.get("name") ?? "",
      declaredSize: declaredSize(request),
      body: request.body,
    });
    return Response.json(answer, { status: answer.ok ? 201 : 422, headers: NO_STORE });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof UploadRefusedError) return Response.json({ ok: false, error: error.message }, { status: error.status, headers: NO_STORE });
    if (error instanceof NotFoundError) return Response.json({ ok: false, error: error.message }, { status: 404, headers: NO_STORE });
    if (error instanceof ForbiddenError) return Response.json({ ok: false, error: error.message }, { status: 403, headers: NO_STORE });
    if (isExpectedError(error)) return Response.json({ ok: false, error: error.message }, { status: 400, headers: NO_STORE });
    console.error("File upload failed", error instanceof Error ? error.name : "error");
    return Response.json({ ok: false, error: "The file wasn't saved. Try again; if it keeps failing, tell an admin." }, { status: 500, headers: NO_STORE });
  }
}
