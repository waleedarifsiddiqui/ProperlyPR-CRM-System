import { and, eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { goals, users } from "@/db/schema";
import { now as clockNow } from "@/lib/clock";
import { easternDate } from "@/lib/time";
import { isAllowedEmail, normaliseEmail } from "@/server/sign-in-policy";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";
import { countPendingUsers } from "@/server/users";

/**
 * End-to-end tests only (see src/server/test-routes.ts).
 *
 * POST /api/test/users puts one user into a given state, creating the row if
 * needed: { email, name?, role?: "admin"|"rep", status?: "pending"|"approved"|"disabled", canAssignReps?,
 * callsPerDayGoal? (a rep's daily call goal from today, Phase 8), toursEnabled? }.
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
    // Phase 8: `toursEnabled: false` keeps the first-run tours out of a walkthrough's way.
    ...(typeof body.toursEnabled === "boolean" ? { toursEnabled: body.toursEnabled } : {}),
  } as const;

  const db = await getDb();
  const [row] = await db
    .insert(users)
    .values({ email, ...values })
    .onConflictDoUpdate({ target: users.email, set: { ...values, updatedAt: new Date() } })
    .returning();
  // Phase 8: a rep's daily call goal (`callsPerDayGoal`), so Today shows their goals block ("Your pace").
  // Once per person and day: the same person made again by another test keeps one goal.
  if (typeof body.callsPerDayGoal === "number" && body.callsPerDayGoal > 0 && role === "rep") {
    const from = easternDate(clockNow());
    await db
      .delete(goals)
      .where(and(eq(goals.scope, "rep"), eq(goals.userId, row.id), eq(goals.metric, "calls_per_day"), eq(goals.effectiveFrom, from)));
    await db.insert(goals).values({
      scope: "rep",
      userId: row.id,
      metric: "calls_per_day",
      target: Math.floor(body.callsPerDayGoal),
      effectiveFrom: from,
    });
  }
  return Response.json({ id: row.id, email: row.email, role: row.role, status: row.status });
}

export async function GET() {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const db = await getDb();
  return Response.json({ pendingCount: await countPendingUsers(db) });
}
