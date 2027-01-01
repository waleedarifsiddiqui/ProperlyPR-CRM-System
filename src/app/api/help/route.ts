import { connection, type NextRequest } from "next/server";
import { apiUser, jsonError } from "@/server/api-auth";
import { getHelpForScreen } from "@/server/guide";
import { toScreenPath } from "@/lib/help-for-screen";

/**
 * GET /api/help?path=/organizations/123: the Help pages about one screen, for
 * the top bar's Help panel (unit 3.34). Signed-in, approved people only
 * (401 otherwise); which sections come back is decided on the server from the
 * role (`getHelpForScreen`). Reads only; the guide files change with a deploy.
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const screen = toScreenPath(request.nextUrl.searchParams.get("path") ?? "");
  if (!screen) return jsonError("Say which screen, as a path such as /today.", 400);
  const help = await getHelpForScreen(screen);
  return Response.json(help, { headers: { "Cache-Control": "private, no-store" } });
}
