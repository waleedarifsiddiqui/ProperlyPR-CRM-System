import { connection, type NextRequest } from "next/server";
import { isTourScreen } from "@/lib/tours";
import { apiUser, jsonError } from "@/server/api-auth";
import { getTourFor } from "@/server/tours";

/**
 * GET /api/tours?screen=today: whether that screen's first-run tour should
 * start for the signed-in person, and its steps for their role (unit 3.35).
 * Signed-in, approved people only (401 otherwise). Reads only; marking a
 * tour seen and the Tours switch are server actions (src/app/actions/tours.ts).
 */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const screen = request.nextUrl.searchParams.get("screen") ?? "";
  if (!isTourScreen(screen)) return jsonError("Say which screen, such as today or settings/users.", 400);
  const answer = await getTourFor(screen);
  return Response.json(answer, { headers: { "Cache-Control": "private, no-store" } });
}
