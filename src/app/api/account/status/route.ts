import { connection } from "next/server";
import { getSessionState } from "@/server/auth";
import { decideAccess } from "@/server/sign-in-policy";

/**
 * GET /api/account/status: where the signed-in browser belongs right now,
 * as `{ access }` (see `decideAccess` in src/server/sign-in-policy.ts):
 * "allow", "pending", "end-session" (disabled or removed) or "sign-in".
 *
 * Used by the "Waiting for approval" page to move on to Today by itself once
 * an admin approves the person, and by open workspace screens when the live
 * stream says an admin changed this person's account. It reveals nothing
 * beyond the caller's own access state.
 */
export async function GET() {
  await connection();
  const access = decideAccess(await getSessionState());
  return Response.json({ access }, { headers: { "Cache-Control": "no-store" } });
}
