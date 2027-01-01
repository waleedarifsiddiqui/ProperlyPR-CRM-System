import { eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { leadStatusHistory, leadTracks, organizations, tasks, users } from "@/db/schema";
import { trackStep, type TrackKind } from "@/lib/follow-up";
import { isLeadStatus } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";
import { createPrimaryContactsInTx } from "@/server/contact-store";

/**
 * POST /api/test/fixtures/blocked-email: end-to-end tests only (see
 * src/server/test-routes.ts). Unit 8.3's scenario (rep-workflow-fixes.md
 * section 3): one organization with one lead whose running follow-up's open
 * step is an email or the meeting invite, as the engine leaves it, with the
 * lead's address and permission as given. Its own route, so the shared
 * fixtures route and the default seed stay as they are.
 *
 * Body: { name, repEmail, kind: "missed_meeting" | "email" | "meeting", step, dueAt (ISO),
 *         status?, emailAllowed?: "yes" | "no" | "unknown", email? (null: none), publishedEmail?,
 *         agreedTime? (ISO; the meeting's time) }
 * Answers { leadId, organizationId, taskId, name }.
 */
const KINDS: readonly TrackKind[] = ["missed_meeting", "email", "meeting"];

export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();

  const body = (await request.json()) as Record<string, unknown>;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
  const kind = KINDS.find((k) => k === body.kind);
  const def = kind && typeof body.step === "number" ? trackStep(kind, null, body.step) : null;
  const dueAt = typeof body.dueAt === "string" ? new Date(body.dueAt) : null;
  if (!name || !kind || !def || !dueAt || Number.isNaN(dueAt.getTime())) {
    return Response.json({ error: "name, kind, step and dueAt are required" }, { status: 400 });
  }
  const status = isLeadStatus(body.status) ? body.status : kind === "meeting" ? "meeting_booked" : kind === "missed_meeting" ? "missed_meeting" : "email_requested";
  const db = await getDb();
  const [rep] =
    typeof body.repEmail === "string" ? await db.select({ id: users.id }).from(users).where(eq(users.email, body.repEmail)).limit(1) : [];
  const repId = rep?.id ?? null;
  const agreedTime = typeof body.agreedTime === "string" ? new Date(body.agreedTime) : null;

  const [org] = await db
    .insert(organizations)
    .values({ name, industry: "Nonprofit", mailingAddress: "1 TEST ST, TRENTON, NJ 08608", assignedRepId: repId })
    .returning();
  const [lead] = await insertLeads(db, {
    organizationId: org.id,
    personName: "Test Contact",
    contactRole: "Executive Director",
    phone: "6095550100",
    workingEmail: typeof body.email === "string" ? body.email : null,
    publishedEmailCandidate: typeof body.publishedEmail === "string" ? body.publishedEmail : null,
    emailAllowed: body.emailAllowed === "no" || body.emailAllowed === "unknown" ? body.emailAllowed : "yes",
    workTab: "Cold Call Sequence",
    status,
    agreedTime,
    assignedRepId: repId,
    ...leadSourceColumns("csv", "fixtures.csv", null),
  }).returning();
  await createPrimaryContactsInTx(db, [lead.id], null);
  await db.insert(leadStatusHistory).values({ leadId: lead.id, kind: "status_change", fromStatus: null, toStatus: status, source: "import" });
  const [track] = await db
    .insert(leadTracks)
    .values({ leadId: lead.id, kind, dayOne: easternDate(new Date(dueAt.getTime() - 86_400_000)), stepIndex: def.index, startedById: repId })
    .returning();
  const [task] = await db
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: org.id,
      ownerId: repId,
      createdById: repId,
      type: def.taskType,
      title: def.title,
      note: def.note,
      dueAt,
      trackId: track.id,
      trackStep: def.index,
    })
    .returning();
  return Response.json({ leadId: lead.id, organizationId: org.id, taskId: task.id, name });
}
