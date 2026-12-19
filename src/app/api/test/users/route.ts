import { connection } from "next/server";
import { getDb } from "@/db/client";
import { users } from "@/db/schema";
import { isAllowedEmail, normaliseEmail } from "@/server/sign-in-policy";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";
import { countPendingUsers } from "@/server/users";

/**
 * End-to-end tests only (see src/server/test-routes.ts).
 *
 * POST /api/test/users puts one user into a given state, creating the row if
 * needed: { email, name?, role?: "admin"|"rep", status?: "pending"|"approved"|"disabled", canAssignReps? }.
 * Only @properlypr.com addresses, like everywhere else (the database refuses
 * anything else too).
 *
 * GET /api/test/users answers { pendingCount }, the number the admins' badge
 * should show.
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();

  const body = (await request.json()) as Record<string, unknown>;
  const email = normaliseEmail(body.email);
  if (!email || !isAllowedEmail(email)) return Response.json({ error: "a properlypr.com email is required" }, { status: 400 });
  const role = body.role === "admin" ? "admin" : "rep";
  const status = body.status === "pending" || body.status === "disabled" ? body.status : "approved";
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
  const canAssignReps = body.canAssignReps === true;
  const values = {
    name,
    role,
    status,
    canAssignReps,
    approvedAt: status === "pending" ? null : new Date(),
    disabledReason: null,
  } as const;

  const db = await getDb();
  const [row] = await db
    .insert(users)
    .values({ email, ...values })
    .onConflictDoUpdate({ target: users.email, set: { ...values, updatedAt: new Date() } })
    .returning();
  return Response.json({ id: row.id, email: row.email, role: row.role, status: row.status });
}

export async function GET() {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const db = await getDb();
  return Response.json({ pendingCount: await countPendingUsers(db) });
}
