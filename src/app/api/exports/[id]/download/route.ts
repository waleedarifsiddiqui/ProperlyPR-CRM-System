import { unstable_rethrow } from "next/navigation";
import { connection } from "next/server";
import { apiUser } from "@/server/api-auth";
import { ExportExpiredError, openExportDownload } from "@/server/data-export";
import { ConflictError, ForbiddenError, isExpectedError, NotFoundError } from "@/server/errors";

/**
 * GET /api/exports/:id/download: the full export's zip (unit 6.4; done rule
 * platform.md 8), for any approved admin, for 7 days after it was made
 * (410 after). A rep gets 403. Streamed from storage, never cached; each
 * download is recorded in user_events. Opened by the browser itself, so
 * refusals are short plain-text pages.
 */

function plain(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/exports/[id]/download">) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return plain("Sign in to the CRM with your properlypr.com account, then choose Download again.", 401);
  if (auth.user.role !== "admin") return plain("Only admins can download the full export.", 403);
  const { id } = await params;
  try {
    const zip = await openExportDownload(auth.user, id);
    return new Response(zip.body, {
      headers: {
        "Content-Type": "application/zip",
        ...(zip.size !== null ? { "Content-Length": String(zip.size) } : {}),
        "Content-Disposition": `attachment; filename="${zip.fileName}"`,
        "Cache-Control": "private, no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ForbiddenError) return plain(error.message, 403);
    if (error instanceof NotFoundError) return plain(error.message, 404);
    if (error instanceof ExportExpiredError) return plain(error.message, 410);
    if (error instanceof ConflictError) return plain(error.message, 409);
    if (isExpectedError(error)) return plain(error.message, 400);
    console.error("Export download failed", error instanceof Error ? error.name : "error");
    return plain("The export couldn't be read just now. Try again in a minute.", 500);
  }
}
