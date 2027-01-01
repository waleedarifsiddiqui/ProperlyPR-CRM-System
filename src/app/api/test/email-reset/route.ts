import { and, eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { leads, organizations, tasks, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { seedEmailResetScenario } from "@/server/email-reset-scenario";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * POST /api/test/email-reset: end-to-end tests only (see src/server/test-routes.ts).
 * Unit 8.5's own seed scenario (done rules rep-workflow-fixes.md 5A): makes
 * two fresh reps (A and B) and a fresh admin, each with the first-run tours
 * off, and the email-reset fixture for rep A (src/server/email-reset-scenario.ts).
 * The default seed is not touched.
 *
 * Body: { tag } (letters, digits and dashes; names the people and the
 * organization, so each test run has its own). Answers the fixture's ids and
 * the three sign-in addresses.
 *
 * Body { trash: leadId } puts a fixture's lead and organization in Trash and
 * cancels its open step when the test is done, so its still-open request
 * doesn't count in the next walkthrough's team-wide numbers (the rep-workflow
 * specs share one server).
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as { tag?: unknown; trash?: unknown };
  // A test's cleanup shortcut, not the app's Trash: it writes no timeline or audit rows and cancels every open task
  // on the lead. Don't use it to test moving a lead to Trash (src/server/trash.ts is that path).
  if (body.trash !== undefined) {
    if (typeof body.trash !== "string" || !isUuid(body.trash)) return Response.json({ error: "trash must be a lead id" }, { status: 400 });
    const db = await getDb();
    const [lead] = await db.update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, body.trash)).returning({ organizationId: leads.organizationId });
    if (!lead) return Response.json({ error: "no such lead" }, { status: 404 });
    await db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, lead.organizationId));
    // Its open step too, so no task count (Today's overdue tasks, the bell) still holds it.
    await db
      .update(tasks)
      .set({ status: "cancelled", cancelledAt: new Date(), cancelReason: "lead_trashed", updatedAt: new Date() })
      .where(and(eq(tasks.leadId, body.trash), eq(tasks.status, "open")));
    return Response.json({ trashed: body.trash });
  }
  const tag = typeof body.tag === "string" ? body.tag.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40) : "";
  if (!tag) return Response.json({ error: "tag is required" }, { status: 400 });

  const db = await getDb();
  // Named as the test sign-in stub names them (the address before the @), so the name doesn't change at sign-in.
  const person = async (key: string, role: "rep" | "admin") => {
    const local = `reset.${key}.${tag}`;
    const values = { name: local, role, status: "approved", approvedAt: new Date(), toursEnabled: false } as const;
    const [row] = await db
      .insert(users)
      .values({ email: `${local}@properlypr.com`, ...values })
      .onConflictDoUpdate({ target: users.email, set: values })
      .returning();
    return row;
  };
  const repA = await person("a", "rep");
  const repB = await person("b", "rep");
  const admin = await person("admin", "admin");
  const digits = [...tag].reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) % 10_000, 7);
  const scenario = await seedEmailResetScenario(db, {
    label: tag,
    repA: { id: repA.id, email: repA.email, name: repA.name, image: repA.image, role: repA.role, status: repA.status, canAssignReps: repA.canAssignReps },
    phone: `60955${String(digits).padStart(5, "0")}`,
  });
  return Response.json({
    ...scenario,
    repA: { id: repA.id, email: repA.email, name: repA.name },
    repB: { id: repB.id, email: repB.email, name: repB.name },
    admin: { id: admin.id, email: admin.email, name: admin.name },
  });
}
