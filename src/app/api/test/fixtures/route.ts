import { eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { calls, leadCampaigns, leadDialerCampaigns, leadStatusHistory, leadTracks, organizations, reviewItems, tasks, users } from "@/db/schema";
import { TRACK_KINDS, trackStep, type TrackKind } from "@/lib/follow-up";
import { now as clockNow } from "@/lib/clock";
import { isTaskType, TASK_TYPE_LABELS } from "@/lib/tasks";
import { REVIEW_REASON_LABELS, type ReviewReason } from "@/lib/import-types";
import { isLeadStatus } from "@/lib/statuses";
import { isLeadSource } from "@/lib/lead-source";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";
import { createPrimaryContactsInTx } from "@/server/contact-store";

/**
 * POST /api/test/fixtures: end-to-end tests only (see src/server/test-routes.ts).
 * Creates one organization with one lead, so that each test works on a lead
 * of its own and parallel tests don't disturb each other.
 *
 * Body: { name, status?, dueToday?, dueDate? (YYYY-MM-DD; unit 3.2b), agreedTodayAt?: "HH:MM", repEmail?, phone? (null: none), email? (null: none), publishedEmail?, ein?, deleted?,
 *         address? (the mailing address; null: none; unit 3.0),
 *         doNotCall?, doNotEmail?, emailAllowed?: "yes" | "no" | "unknown", review?: { reason, details? },
 *         justcallContactId?, instantlyCampaign?: { id, name },
 *         justcallNote? (a timeline row from JustCall; unit 3.1a),
 *         tasks?: { type?, title?, dueAt?, ownerEmail?, createdByEmail? (3.1b), status?: "open" | "done" }[] (unit 3.1a),
 *         agreedAt? (an exact agreed instant, ISO; wins over agreedTodayAt; Phase 8),
 *         followUp?: { kind (any track kind, src/lib/follow-up.ts TRACK_KINDS; Phase 8), step, dueAt?, done? } (a running
 *                     track and its open step; unit 3.7b-2; `done`: that many of the steps before it marked done, unit 3.7d),
 *         dialerCampaigns?: { id, name, addedByEmail?, minutesAgo?, removedReason?, removedMinutesAgo? }[] (rows as 2.16/2.17 write them; unit 2.18),
 *         calls?: { disposition?, minutesAgo?, missed?, callType? }[] (calls JustCall reported on the lead; unit 2.18),
 *         source?, sourceDetail? (where the lead came from, src/lib/lead-source.ts; default csv "fixtures.csv"; unit 4.3b) }
 * Returns: { leadId, organizationId, name, taskIds (the `tasks` rows, in order), stepTaskId (the followUp's open step, if any) } (Phase 8).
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
  // Phase 8: the test clock (src/lib/clock.ts), so a fixture made at a frozen "now" is relative to it.
  const today = easternDate(clockNow());
  let agreedTime: Date | null = null;
  if (typeof body.agreedTodayAt === "string" && /^\d{2}:\d{2}$/.test(body.agreedTodayAt)) {
    const [h, m] = body.agreedTodayAt.split(":").map(Number);
    agreedTime = easternInstant(today, h, m);
  }
  // Phase 8: an exact agreed instant (ISO), for a callback or a meeting at a given time on any day.
  if (typeof body.agreedAt === "string" && !Number.isNaN(new Date(body.agreedAt).getTime())) agreedTime = new Date(body.agreedAt);

  const [org] = await db
    .insert(organizations)
    .values({
      name,
      industry: "Nonprofit",
      // Unit 3.0: the lead's zone comes from this address first.
      mailingAddress: typeof body.address === "string" ? body.address : body.address === null ? null : "1 TEST ST, TRENTON, NJ 08608",
      assignedRepId: repId,
      ein: typeof body.ein === "string" ? body.ein : null,
      // In Trash (soft-deleted), for the organization record's Trash state.
      deletedAt: body.deleted === true ? new Date() : null,
    })
    .returning();
  // A deleted fixture's lead went to Trash with it (as "Move to Trash" does).
  const leadDeletedAt = org.deletedAt;
  const [lead] = await insertLeads(db, {
    organizationId: org.id,
    personName: "Test Contact",
    contactRole: "Executive Director",
    // `phone: null` for a lead with no phone (unit 2.6: no Call button).
    phone: typeof body.phone === "string" ? body.phone : body.phone === null ? null : "6095550100",
    // `email: null` for a lead with no working email (unit 2.8).
    workingEmail: typeof body.email === "string" ? body.email : body.email === null ? null : "contact@example.org",
    // Unit 2.13: a published email candidate ("Use as working email").
    publishedEmailCandidate: typeof body.publishedEmail === "string" ? body.publishedEmail : null,
    emailAllowed: body.emailAllowed === "no" || body.emailAllowed === "unknown" ? body.emailAllowed : "yes",
    // Unit 2.8: a lead Instantly marked do not email (an unsubscribe).
    ...(body.doNotEmail === true
      ? { doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date() }
      : {}),
    workTab: "Cold Call Sequence",
    status,
    doNotCall: status === "do_not_call" || body.doNotCall === true,
    nextStep: "First call",
    // Unit 3.2b: `dueDate` (YYYY-MM-DD) for a lead past its due date.
    dueDate:
      typeof body.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.dueDate) ? body.dueDate : body.dueToday === false ? null : today,
    agreedTime,
    assignedRepId: repId,
    deletedAt: leadDeletedAt,
    // Unit 2.12: already in JustCall as this contact (made in the fake with `test/contacts`).
    ...(typeof body.justcallContactId === "string"
      ? { justcallContactId: body.justcallContactId, justcallExportedAt: new Date() }
      : {}),
    // Unit 4.3b: where it came from (`source`, `sourceDetail`); a fixture is a CSV import by default.
    ...leadSourceColumns(
      isLeadSource(body.source) ? body.source : "csv",
      typeof body.sourceDetail === "string" ? body.sourceDetail : isLeadSource(body.source) ? null : "fixtures.csv",
      null,
    ),
  }).returning();
  // Unit 3.10: the lead's one contact, the primary, as every insert path makes it.
  await createPrimaryContactsInTx(db, [lead.id], null);
  // Unit 2.12: already in this Instantly campaign, as "Add to Instantly campaign" leaves it.
  const campaign = body.instantlyCampaign as { id?: unknown; name?: unknown } | undefined;
  if (campaign && typeof campaign.id === "string" && typeof campaign.name === "string" && lead.workingEmail) {
    await db.insert(leadCampaigns).values({ leadId: lead.id, campaignId: campaign.id, campaignName: campaign.name, email: lead.workingEmail });
  }
  await db.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind: "status_change",
    fromStatus: null,
    toStatus: status,
    source: "import",
    marksDoNotCall: lead.doNotCall,
    note: lead.doNotCall ? "Asked not to be called again." : null,
  });
  // Unit 3.1a: a row JustCall's webhook would have written (a call's disposition), for "Call back" on it.
  if (typeof body.justcallNote === "string") {
    await db.insert(leadStatusHistory).values({
      leadId: lead.id,
      kind: "note",
      fromStatus: status,
      toStatus: status,
      source: "justcall",
      note: body.justcallNote,
      createdAt: new Date(Date.now() + 1000),
    });
  }
  /** Phase 8: the ids of the tasks made below (`tasks`, in order) and of the follow-up's open step. */
  const taskIds: string[] = [];
  let stepTaskId: string | null = null;
  // Unit 3.1a: tasks on the lead: [{ type?, title?, dueAt (ISO), ownerEmail, status? }].
  if (Array.isArray(body.tasks)) {
    for (const raw of body.tasks as Record<string, unknown>[]) {
      const type = isTaskType(raw.type) ? raw.type : "call_back";
      const [owner] =
        typeof raw.ownerEmail === "string"
          ? await db.select({ id: users.id }).from(users).where(eq(users.email, raw.ownerEmail)).limit(1)
          : [];
      // Unit 3.1b: given by someone else (`createdByEmail`), it is new on the owner's bell.
      const [creator] =
        typeof raw.createdByEmail === "string"
          ? await db.select({ id: users.id }).from(users).where(eq(users.email, raw.createdByEmail)).limit(1)
          : [owner];
      const [made] = await db
        .insert(tasks)
        .values({
          leadId: lead.id,
          organizationId: org.id,
          ownerId: owner?.id ?? null,
          createdById: creator?.id ?? null,
          assignedById: creator?.id ?? null,
          assignedAt: new Date(),
          type,
          title: typeof raw.title === "string" ? raw.title : TASK_TYPE_LABELS[type],
          dueAt: typeof raw.dueAt === "string" ? new Date(raw.dueAt) : new Date(Date.now() + 86_400_000),
          status: raw.status === "done" ? "done" : "open",
          ...(raw.status === "done" ? { completedAt: new Date(), completedById: owner?.id ?? null } : {}),
        })
        .returning({ id: tasks.id });
      // Phase 8: the test checks rows by their exact task ids.
      taskIds.push(made.id);
    }
  }
  // Unit 3.7b-2: a running follow-up track whose open step is `step` (e.g. nurture's first check-in), due `dueAt`
  // (default now), for the rep, as the engine would have left it weeks after the outcome.
  const followUp = body.followUp as { kind?: unknown; step?: unknown; dueAt?: unknown; done?: unknown } | undefined;
  // Phase 8: any track kind (a callback's call at the agreed time, a meeting's invite), not only nurture and email.
  if (followUp && (TRACK_KINDS as readonly unknown[]).includes(followUp.kind) && typeof followUp.step === "number") {
    const kind = followUp.kind as TrackKind;
    const def = trackStep(kind, null, followUp.step);
    if (def) {
      const [track] = await db
        .insert(leadTracks)
        .values({ leadId: lead.id, kind, dayOne: addDays(today, -40), stepIndex: def.index, startedById: repId })
        .returning();
      // Unit 3.7d: earlier steps already done (the Nurture page counts them as check-ins).
      const done = typeof followUp.done === "number" ? Math.min(Math.max(0, Math.floor(followUp.done)), def.index) : 0;
      for (let index = def.index - done; index < def.index; index++) {
        const earlier = trackStep(kind, null, index)!;
        const at = new Date(Date.now() - (def.index - index) * 30 * 86_400_000);
        await db.insert(tasks).values({
          leadId: lead.id,
          organizationId: org.id,
          ownerId: repId,
          type: earlier.taskType,
          title: earlier.title,
          dueAt: at,
          status: "done",
          completedAt: at,
          completedById: repId,
          trackId: track.id,
          trackStep: index,
        });
      }
      const [step] = await db
        .insert(tasks)
        .values({
          leadId: lead.id,
          organizationId: org.id,
          ownerId: repId,
          type: def.taskType,
          title: def.title,
          note: def.note,
          dueAt: typeof followUp.dueAt === "string" ? new Date(followUp.dueAt) : new Date(),
          trackId: track.id,
          trackStep: def.index,
        })
        .returning({ id: tasks.id });
      stepTaskId = step.id;
    }
  }
  // Unit 2.18: the lead in JustCall Sales Dialer campaigns, as Add to Sales Dialer (2.16) or the import (2.17)
  // leaves it, optionally taken out again (2.12's runner: `removedReason` do_not_call | paused | trashed).
  if (Array.isArray(body.dialerCampaigns)) {
    for (const raw of body.dialerCampaigns as Record<string, unknown>[]) {
      if (typeof raw.id !== "string" || typeof raw.name !== "string") continue;
      const [adder] =
        typeof raw.addedByEmail === "string"
          ? await db.select({ id: users.id }).from(users).where(eq(users.email, raw.addedByEmail)).limit(1)
          : [];
      const ago = (value: unknown) => new Date(Date.now() - (typeof value === "number" ? value : 0) * 60_000);
      const removed = typeof raw.removedReason === "string";
      await db.insert(leadDialerCampaigns).values({
        leadId: lead.id,
        campaignId: raw.id,
        campaignName: raw.name,
        phone: `+1${lead.phone ?? "6095550100"}`,
        addedById: adder?.id ?? null,
        addedAt: ago(raw.minutesAgo),
        removedAt: removed ? ago(raw.removedMinutesAgo) : null,
        removedReason: removed ? (raw.removedReason as string) : null,
      });
    }
  }
  // Unit 2.18: calls JustCall reported on the lead (matched), `minutesAgo` before now.
  if (Array.isArray(body.calls)) {
    for (const raw of body.calls as Record<string, unknown>[]) {
      await db.insert(calls).values({
        source: "justcall",
        justcallCallId: `fixture-${lead.id}-${Math.random().toString(36).slice(2)}`,
        direction: "outgoing",
        contactPhone: lead.phone,
        leadId: lead.id,
        matchStatus: "matched",
        disposition: typeof raw.disposition === "string" ? raw.disposition : null,
        missed: raw.missed === true,
        callType: typeof raw.callType === "string" ? raw.callType : null,
        startedAt: new Date(Date.now() - (typeof raw.minutesAgo === "number" ? raw.minutesAgo : 0) * 60_000),
      });
    }
  }
  // An open review item on the lead, for Review's tests (unit 1.7).
  const review = body.review as { reason?: unknown; details?: unknown } | undefined;
  if (review && typeof review.reason === "string" && Object.prototype.hasOwnProperty.call(REVIEW_REASON_LABELS, review.reason)) {
    await db.insert(reviewItems).values({
      organizationId: org.id,
      leadId: lead.id,
      reason: review.reason as ReviewReason,
      details: review.details && typeof review.details === "object" ? (review.details as Record<string, unknown>) : {},
    });
  }
  return Response.json({ leadId: lead.id, organizationId: org.id, name, taskIds, stepTaskId });
}
