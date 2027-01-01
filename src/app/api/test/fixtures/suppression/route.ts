import { eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { leadStatusHistory, leadTracks, organizations, tasks, users } from "@/db/schema";
import { now as clockNow } from "@/lib/clock";
import { trackStep } from "@/lib/follow-up";
import { addDays, easternDate } from "@/lib/time";
import { createPrimaryContactsInTx } from "@/server/contact-store";
import { CONTACT_STOPPED_REASON } from "@/server/follow-up";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * POST /api/test/fixtures/suppression: end-to-end tests only (see
 * src/server/test-routes.ts). Unit 8.6, check 6A of
 * docs/done/rep-workflow-fixes.md: one organization whose lead is a stopped
 * record with an old 90-day nurture instruction and a later Not interested
 * status, as the follow-up engine leaves it (tests/unit/suppression.test.ts
 * makes the same record through the real engine and checks these rows):
 *
 * - 120 days ago the rep logged Not interested: the engine started the
 *   90-day nurture (first check-in after 90 days) and moved the lead to
 *   Nurture; the rep wrote "Nurture: check in again in 90 days" as the next
 *   step.
 * - 30 days ago the lead was marked do not call (the all-channel stop): the
 *   nurture stopped and its open check-in was cancelled.
 * - 5 days ago a normal status edit put it on Not interested again; the stop
 *   stays, and no follow-up started.
 *
 * Body: { name, repEmail?, phone?, email? }. Answers { leadId, organizationId, name }.
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();

  const body = (await request.json()) as Record<string, unknown>;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
  if (!name) return Response.json({ error: "name is required" }, { status: 400 });
  const db = await getDb();
  let repId: string | null = null;
  if (typeof body.repEmail === "string") {
    const [rep] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.repEmail)).limit(1);
    repId = rep?.id ?? null;
  }

  // Phase 8: relative to the test clock (src/lib/clock.ts), so a record made at a frozen "now" is old by then.
  const now = clockNow().getTime();
  const ago = (days: number, ms = 0) => new Date(now - days * 86_400_000 + ms);
  const today = easternDate(new Date(now));
  const nurtureStart = addDays(today, -120);
  const instruction = "Nurture: check in again in 90 days";

  const [org] = await db
    .insert(organizations)
    .values({ name, industry: "Nonprofit", mailingAddress: "1 TEST ST, TRENTON, NJ 08608", assignedRepId: repId, createdAt: ago(200) })
    .returning();
  const [lead] = await insertLeads(db, {
    organizationId: org.id,
    personName: "Test Contact",
    contactRole: "Executive Director",
    phone: typeof body.phone === "string" ? body.phone : "6095550100",
    workingEmail: typeof body.email === "string" ? body.email : "contact@example.org",
    emailAllowed: "yes",
    workTab: "Cold Call Sequence",
    status: "not_interested",
    doNotCall: true,
    nextStep: instruction,
    dueDate: addDays(today, -31),
    assignedRepId: repId,
    createdAt: ago(200),
    ...leadSourceColumns("csv", "fixtures.csv", null),
  }).returning();
  await createPrimaryContactsInTx(db, [lead.id], null);

  const [track] = await db
    .insert(leadTracks)
    .values({
      leadId: lead.id,
      kind: "nurture",
      variant: "after_not_interested",
      status: "stopped",
      dayOne: nurtureStart,
      stepIndex: 0,
      lastAttemptAt: ago(120),
      startedById: repId,
      endedAt: ago(30),
      endReason: CONTACT_STOPPED_REASON,
      createdAt: ago(120),
      updatedAt: ago(30),
    })
    .returning();
  const step = trackStep("nurture", "after_not_interested", 0)!;
  await db.insert(tasks).values({
    leadId: lead.id,
    organizationId: org.id,
    ownerId: repId,
    type: step.taskType,
    title: step.title,
    note: step.note,
    dueAt: ago(30, -3_600_000),
    status: "cancelled",
    cancelledAt: ago(30),
    cancelReason: "follow_up_stopped",
    assignedAt: ago(120),
    trackId: track.id,
    trackStep: 0,
    createdAt: ago(120),
    updatedAt: ago(30),
  });

  const history: Omit<typeof leadStatusHistory.$inferInsert, "leadId">[] = [
    { kind: "status_change", fromStatus: null, toStatus: "new", source: "import", createdAt: ago(200) },
    {
      kind: "status_change",
      fromStatus: "new",
      toStatus: "not_interested",
      source: "manual",
      changedById: repId,
      logsOutcome: true,
      note: "Not now. Check in again in 90 days.",
      createdAt: ago(120),
    },
    {
      kind: "track_started",
      fromStatus: "not_interested",
      toStatus: "nurture",
      source: "crm",
      note: `Nurture follow-up started. First step: ${step.title}. Moved to Nurture.`,
      createdAt: ago(120, 3),
    },
    {
      kind: "edit",
      fromStatus: "nurture",
      toStatus: "nurture",
      source: "manual",
      changedById: repId,
      note: `Edited next step. Next step: ${instruction}.`,
      createdAt: ago(120, 5),
    },
    {
      kind: "status_change",
      fromStatus: "nurture",
      toStatus: "do_not_call",
      source: "manual",
      changedById: repId,
      marksDoNotCall: true,
      note: "Asked us to stop contacting them.",
      createdAt: ago(30),
    },
    {
      kind: "track_ended",
      fromStatus: "do_not_call",
      toStatus: "do_not_call",
      source: "crm",
      note: `Nurture follow-up stopped: ${CONTACT_STOPPED_REASON}. Cancelled its open step: ${step.title}.`,
      createdAt: ago(30, 3),
    },
    {
      kind: "status_change",
      fromStatus: "do_not_call",
      toStatus: "not_interested",
      source: "manual",
      changedById: repId,
      logsOutcome: true,
      note: "Still not interested.",
      createdAt: ago(5),
    },
  ];
  await db.insert(leadStatusHistory).values(history.map((row) => ({ ...row, leadId: lead.id })));
  return Response.json({ leadId: lead.id, organizationId: org.id, name });
}
