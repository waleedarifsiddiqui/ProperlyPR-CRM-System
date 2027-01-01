import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { ForbiddenError, isExpectedError, NotFoundError } from "@/server/errors";
import { FileLinkError, openFileDownload, removeLeadFile } from "@/server/lead-files";

/**
 * One file on a lead (unit 3.6; done rules files.md 3, 4 and 6).
 *
 * GET    /api/files/:id?t=<token>  the file itself, through a link made on request by
 *                                  POST /api/files/:id/link (10 minutes, this person only). Checks the
 *                                  token and its expiry, that the file isn't removed and that the
 *                                  signed-in person may still see the lead, then streams it from
 *                                  storage. Served as an attachment, except images asked for as a
 *                                  preview (inline). Never cached; the bucket's own URL is never sent.
 * DELETE /api/files/:id            removes the file (the uploader or an admin; soft, rule 4).
 *
 * The GET is opened by the browser itself (a download or a new tab), so its
 * refusals are short plain-text pages rather than JSON.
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

function plain(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

/** RFC 6266 / 5987: an ASCII fallback and the exact name, for every browser. */
function contentDisposition(type: "attachment" | "inline", name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "file";
  const exact = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${fallback}"; filename*=UTF-8''${exact}`;
}

export async function GET(request: NextRequest, { params }: RouteContext<"/api/files/[id]">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return plain("Sign in to the CRM with your properlypr.com account, then choose Download again.", 401);
  const { id } = await params;
  try {
    const file = await openFileDownload(auth.user, id, request.nextUrl.searchParams.get("t"));
    return new Response(file.body, {
      headers: {
        "Content-Type": file.contentType,
        "Content-Length": String(file.size),
        "Content-Disposition": contentDisposition(file.inline ? "inline" : "attachment", file.name),
        "Cache-Control": "private, no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        // Even an image shown inline can't run anything or load anything else.
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof FileLinkError) return plain(error.message, 403);
    if (error instanceof NotFoundError) return plain(error.message, 404);
    if (isExpectedError(error)) return plain(error.message, 400);
    console.error("File download failed", error instanceof Error ? error.name : "error");
    return plain("The file couldn't be read just now. Try again in a minute.", 500);
  }
}

export async function DELETE(request: NextRequest, { params }: RouteContext<"/api/files/[id]">) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Files can only be removed from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const { id } = await params;
  try {
    return Response.json({ ok: true, ...(await removeLeadFile(id)) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ForbiddenError) return jsonError(error.message, 403);
    if (error instanceof NotFoundError) return jsonError(error.message, 404);
    if (isExpectedError(error)) return jsonError(error.message, 400);
    throw error;
  }
}
