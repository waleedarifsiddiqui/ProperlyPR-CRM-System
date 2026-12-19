import { eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { isLeadStatus } from "@/lib/statuses";
import { easternDate, easternInstant } from "@/lib/time";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * POST /api/test/fixtures: end-to-end tests only (see src/server/test-routes.ts).
 * Creates one organization with one lead, so that each test works on a lead
 * of its own and parallel tests don't disturb each other.
 *
 * Body: { name, status?, dueToday?, agreedTodayAt?: "HH:MM", repEmail?, phone?, email?, ein?, deleted? }
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();

  const body = (await request.json()) as Record<string, unknown>;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
  if (!name) return Response.json({ error: "name is required" }, { status: 400 });
  const status = isLeadStatus(body.status) ? body.status : "new";
  const db = await getDb();

  let repId: string | null = null;
  if (typeof body.repEmail === "string") {
    const [rep] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.repEmail)).limit(1);
    repId = rep?.id ?? null;
  }
  const today = easternDate();
  let agreedTime: Date | null = null;
  if (typeof body.agreedTodayAt === "string" && /^\d{2}:\d{2}$/.test(body.agreedTodayAt)) {
    const [h, m] = body.agreedTodayAt.split(":").map(Number);
    agreedTime = easternInstant(today, h, m);
  }

  const [org] = await db
    .insert(organizations)
    .values({
      name,
      industry: "Nonprofit",
      mailingAddress: "1 TEST ST, TRENTON, NJ 08608",
      assignedRepId: repId,
      ein: typeof body.ein === "string" ? body.ein : null,
      // In Trash (soft-deleted), for the organization record's Trash state.
      deletedAt: body.deleted === true ? new Date() : null,
    })
    .returning();
  const [lead] = await db
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Test Contact",
      contactRole: "Executive Director",
      phone: typeof body.phone === "string" ? body.phone : "6095550100",
      workingEmail: typeof body.email === "string" ? body.email : "contact@example.org",
      emailAllowed: "yes",
      workTab: "Cold Call Sequence",
      status,
      doNotCall: status === "do_not_call",
      nextStep: "First call",
      dueDate: body.dueToday === false ? null : today,
      agreedTime,
      assignedRepId: repId,
    })
    .returning();
  await db.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind: "status_change",
    fromStatus: null,
    toStatus: status,
    source: "import",
  });
  return Response.json({ leadId: lead.id, organizationId: org.id, name });
}
