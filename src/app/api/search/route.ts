import { connection, type NextRequest } from "next/server";
import { apiUser } from "@/server/api-auth";
import { searchWorkspace } from "@/server/search";

/** GET /api/search?q=: organizations, leads and teammates for the command palette. */
export async function GET(request: NextRequest) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const results = await searchWorkspace(request.nextUrl.searchParams.get("q") ?? "");
  return Response.json(results, { headers: { "Cache-Control": "no-store" } });
}
