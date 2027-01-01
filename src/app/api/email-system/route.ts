import { connection } from "next/server";
import { apiUser } from "@/server/api-auth";
import { loadEmailSystem } from "@/server/email-blockers";
import { getDb } from "@/db/client";

/**
 * GET /api/email-system (unit 8.3, rep-workflow-fixes.md section 3): what a
 * screen needs besides the lead to say why an owed email or invite can't go:
 * `{ sender, calendar, viewer }` (src/lib/email-blockers.ts `EmailSystem`).
 * Whether the shared mailbox and the company calendar are connected (no
 * Google call), and whether the signed-in person is an admin or the shared
 * mailbox's owner, so each blocker links only to a correction they can make.
 * Reads only; every send and invite still checks on the server at dispatch.
 * 401 when not signed in.
 */
export async function GET() {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  const system = await loadEmailSystem(await getDb(), auth.user);
  return Response.json(system, { headers: { "Cache-Control": "private, no-store" } });
}
