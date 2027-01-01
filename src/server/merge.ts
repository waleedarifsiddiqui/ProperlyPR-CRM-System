import { and, asc, count, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  aiEmailDrafts,
  calls,
  callScores,
  duplicateDismissals,
  callScriptSheets,
  inboundCallPicks,
  leadCampaigns,
  leadComments,
  leadContacts,
  leadDialerCampaigns,
  leadEmailMessages,
  leadEmails,
  leadFiles,
  leadOverdueNotices,
  leadStatusHistory,
  leadTags,
  leadTracks,
  leads,
  meetings,
  n8nPushLog,
  notifications,
  organizations,
  outreachRemovals,
  receivedEmails,
  reviewItems,
  tags,
  tasks,
  users,
  workflowRuleRuns,
} from "@/db/schema";
import { orderedPair, readSignals } from "@/lib/duplicates";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import {
  describeMergeFields,
  fieldsToFill,
  isBlankMergeValue,
  MERGE_LEAD_FIELDS,
  MERGE_ORGANIZATION_FIELDS,
  MERGED_FROM_PREFIX,
  MERGED_INTO_PREFIX,
  offersStatusChange,
  type MergeCounts,
  type MergeField,
  type MergePreview,
  type MergeResult,
  type MergeSideView,
  type MergeValues,
} from "@/lib/merge";
import { isTagColor } from "@/lib/tags";
import { requireUser, type CurrentUser } from "@/server/auth";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { checkForDuplicates, lockDuplicatePair } from "./duplicates";
import { CANCEL_REASON_TRACK_STOPPED, CONTACT_STOPPED_REASON } from "./follow-up";
import { audit, auditDiff } from "./audit";
import { addNotified, applyLeadChangeInTx, displayName, publishAppliedChange, type AppliedLeadChange, type Tx } from "./leads";
import { queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import { loadContacts } from "./contact-store";
import { pauseLeadsSharingPhone } from "./outreach";
import { mirrorSet } from "./lead-contacts";
import { cancelOutreachTasksInTx, publishTaskChange } from "./tasks";

/**
 * Merge of a possible-duplicate pair (unit 3.4b; done rules duplicates.md 4,
 * 5 and 7). Admins only, from the pair's Review item: the admin picks the
 * survivor, and one transaction
 *
 *  1. locks both organizations' leads (FOR UPDATE, in id order: the lock
 *     `applyLeadChangeInTx` takes, so no upgrade can deadlock), then both
 *     organizations (FOR NO KEY UPDATE, in id order, as `editOrganizationInTx`
 *     does, so duplicate detection's Review item inserts don't wait), then
 *     the pair (3.4a's advisory lock) and the item: the order 3.4a's
 *     `checkForDuplicates` takes them in (lead, organization, pair, item);
 *  2. moves every row on the other organization's leads (outside Trash) to
 *     the survivor's first lead: timeline, calls, emails sent and received,
 *     Instantly messages, meetings, tasks, follow-up tracks, AI drafts,
 *     notifications, Instantly and Sales Dialer campaign rows, finished
 *     outreach removals, review items; tags are added (the union); and the
 *     organization's own rows (review items without a lead, N8N's push log).
 *     Where a unique rule allows one row (one open Instantly row per lead and
 *     campaign, one open Sales Dialer row per lead, campaign and number, one
 *     active follow-up track, one overdue notice per lead), the survivor's
 *     row is kept and the other's is dropped (a track is stopped, with its
 *     open step cancelled, rather than deleted). Queued or running removals
 *     stay on the other lead: they are about where that lead is;
 *  3. moves the other organization and its leads to Trash through the Trash
 *     path (`applyLeadChangeInTx`, the same rows `trashOrganization` writes,
 *     with "Merged into <name>" as the row's note), so Restore brings them
 *     back (their moved rows stay with the survivor);
 *  4. fills the survivor's blank fields from the other (src/lib/merge.ts
 *     lists them) and carries either side's do not call and do not email
 *     over, through `applyLeadChangeInTx`: one "Merged from <name>" row by
 *     the admin listing the filled fields, a new version, and the 2.x rules
 *     (JustCall, Instantly and Sales Dialer removals, pausing leads with the
 *     same phone, stopping the follow-up) run as for any other change;
 *  5. closes the pair's item as merged, closes the other organization's
 *     other pair items (the survivor is checked again instead, and the pairs
 *     it marked "Not a duplicate" are remembered for the survivor), and runs
 *     duplicate detection on the survivor (a merge is a save).
 * After the commit, `lead.changed` goes out for the survivor's lead and
 * `lead.hidden` for the other's.
 *
 * A survivor with no lead takes the other's leads whole (they move to the
 * survivor organization with a "Merged from" row each) instead of step 2.
 * Rule 5: nothing here runs by itself; only `mergeDuplicatePair`, called by
 * an admin, merges, and neither record is deleted.
 */

const GONE = "That item was already resolved or no longer exists.";
const ADMINS_ONLY = "Only admins can merge organizations.";

type Reader = Database | Tx;
type OrgRow = typeof organizations.$inferSelect;
type LeadRow = typeof leads.$inferSelect;

function byCreated(a: LeadRow, b: LeadRow): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The compared values of one side: the organization's fields, its first lead's, and the rep. */
function valuesOf(org: OrgRow, lead: LeadRow | null): MergeValues {
  const out = {} as MergeValues;
  for (const f of MERGE_ORGANIZATION_FIELDS) out[f] = org[f] ?? null;
  for (const f of MERGE_LEAD_FIELDS) out[f] = lead ? (lead[f] ?? null) : null;
  out.assignedRepId = lead ? lead.assignedRepId : org.assignedRepId;
  return out;
}

/** The other side's values across all its leads: each lead field from the first lead that has it. */
function otherValuesOf(org: OrgRow, otherLeads: LeadRow[]): MergeValues {
  const out = valuesOf(org, otherLeads[0] ?? null);
  for (const f of MERGE_LEAD_FIELDS) {
    if (!isBlankMergeValue(f, out[f])) continue;
    const from = otherLeads.find((l) => !isBlankMergeValue(f, l[f] ?? null));
    if (from) out[f] = from[f] ?? null;
  }
  return out;
}

async function countsFor(reader: Reader, leadIds: string[], organizationId: string): Promise<MergeCounts> {
  if (!leadIds.length) {
    const [{ n }] = await reader
      .select({ n: count() })
      .from(reviewItems)
      .where(and(eq(reviewItems.organizationId, organizationId), isNull(reviewItems.pairLowId)));
    return { leads: 0, calls: 0, tasks: 0, emails: 0, timeline: 0, reviewItems: n };
  }
  const n = (q: Promise<{ n: number }[]>) => q.then((rows) => rows[0]?.n ?? 0);
  const [callCount, taskCount, sent, received, timeline, items] = await Promise.all([
    n(reader.select({ n: count() }).from(calls).where(inArray(calls.leadId, leadIds))),
    n(reader.select({ n: count() }).from(tasks).where(inArray(tasks.leadId, leadIds))),
    n(reader.select({ n: count() }).from(leadEmails).where(inArray(leadEmails.leadId, leadIds))),
    n(reader.select({ n: count() }).from(receivedEmails).where(inArray(receivedEmails.leadId, leadIds))),
    n(reader.select({ n: count() }).from(leadStatusHistory).where(inArray(leadStatusHistory.leadId, leadIds))),
    n(
      reader
        .select({ n: count() })
        .from(reviewItems)
        .where(
          and(
            isNull(reviewItems.pairLowId),
            or(inArray(reviewItems.leadId, leadIds), and(eq(reviewItems.organizationId, organizationId), isNull(reviewItems.leadId))),
          ),
        ),
    ),
  ]);
  return { leads: leadIds.length, calls: callCount, tasks: taskCount, emails: sent + received, timeline, reviewItems: items };
}

/** The open pair item, both organizations outside Trash, or `NotFoundError`. */
async function loadOpenPair(reader: Reader, itemId: string) {
  const [item] = await reader
    .select({
      id: reviewItems.id,
      reason: reviewItems.reason,
      resolvedAt: reviewItems.resolvedAt,
      organizationId: reviewItems.organizationId,
      details: reviewItems.details,
      pairLowId: reviewItems.pairLowId,
      pairHighId: reviewItems.pairHighId,
      leadDeletedAt: leads.deletedAt,
    })
    .from(reviewItems)
    .leftJoin(leads, eq(reviewItems.leadId, leads.id))
    .where(eq(reviewItems.id, itemId))
    .limit(1);
  if (!item || item.resolvedAt || item.reason !== "possible_duplicate" || !item.pairLowId || !item.pairHighId || item.leadDeletedAt) {
    throw new NotFoundError(GONE);
  }
  return { ...item, pairLowId: item.pairLowId, pairHighId: item.pairHighId };
}

async function requireMergeAdmin(): Promise<CurrentUser> {
  const user = await requireUser();
  // Rule 5: reps can't merge, whatever the screen showed.
  if (user.role !== "admin") throw new ForbiddenError(ADMINS_ONLY);
  return user;
}

/**
 * The merge view (admins only): both organizations of an open pair item,
 * every compared field, status, do not call / do not email / paused, tags and
 * what is attached, read now. The item's own organization comes first.
 */
export async function getMergePreview(itemId: string): Promise<MergePreview> {
  await requireMergeAdmin();
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new NotFoundError(GONE);
  const db = await getDb();
  const item = await loadOpenPair(db, itemId);
  const ids = [item.pairLowId, item.pairHighId];
  const orgRows = await db.select().from(organizations).where(inArray(organizations.id, ids));
  if (orgRows.length !== 2 || orgRows.some((o) => o.deletedAt)) throw new NotFoundError(GONE);
  const leadRows = (await db.select().from(leads).where(and(inArray(leads.organizationId, ids), isNull(leads.deletedAt)))).sort(byCreated);
  const repIds = [...new Set([...orgRows.map((o) => o.assignedRepId), ...leadRows.map((l) => l.assignedRepId)].filter((x): x is string => Boolean(x)))];
  const reps = repIds.length ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, repIds)) : [];
  const leadIds = leadRows.map((l) => l.id);
  const tagRows = leadIds.length
    ? await db
        .select({ leadId: leadTags.leadId, id: tags.id, name: tags.name, color: tags.color })
        .from(leadTags)
        .innerJoin(tags, eq(leadTags.tagId, tags.id))
        .where(inArray(leadTags.leadId, leadIds))
        .orderBy(asc(sql`lower(${tags.name})`))
    : [];
  const pausedRows = leadIds.length
    ? await db
        .selectDistinct({ leadId: reviewItems.leadId })
        .from(reviewItems)
        .where(and(inArray(reviewItems.leadId, leadIds), eq(reviewItems.reason, "dnc_phone"), isNull(reviewItems.resolvedAt)))
    : [];
  const paused = new Set(pausedRows.map((p) => p.leadId));

  const side = async (org: OrgRow): Promise<MergeSideView> => {
    const own = leadRows.filter((l) => l.organizationId === org.id);
    const first = own[0] ?? null;
    const values = otherValuesOf(org, own);
    const rep = reps.find((r) => r.id === values.assignedRepId);
    const seen = new Set<string>();
    return {
      organizationId: org.id,
      name: org.name,
      leadId: first?.id ?? null,
      values,
      repName: rep ? displayName(rep) : null,
      status: first?.status ?? null,
      doNotCall: own.some((l) => l.doNotCall),
      doNotEmail: own.some((l) => l.doNotEmail),
      paused: own.some((l) => paused.has(l.id)),
      tags: tagRows
        .filter((t) => own.some((l) => l.id === t.leadId) && !seen.has(t.id) && Boolean(seen.add(t.id)))
        .map((t) => ({ id: t.id, name: t.name, color: isTagColor(t.color) ? t.color : "slate" })),
      counts: await countsFor(db, own.map((l) => l.id), org.id),
    };
  };
  const ownId = item.organizationId === item.pairHighId ? item.pairHighId : item.pairLowId;
  const otherId = ownId === item.pairLowId ? item.pairHighId : item.pairLowId;
  const own = orgRows.find((o) => o.id === ownId)!;
  const other = orgRows.find((o) => o.id === otherId)!;
  return { itemId, sides: [await side(own), await side(other)] };
}

/** Postgres' deadlock answer: the merge is retried once from the start (nothing of the first try was kept). */
function isDeadlock(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return (e?.code ?? e?.cause?.code) === "40P01";
}

/**
 * Merges the pair of an open possible-duplicate item: `survivorId` (one of
 * the pair's two organizations) survives, the other goes to Trash. Admins
 * only (`ForbiddenError` for anyone else). Refused: not an open pair item,
 * or either organization or the item's lead in Trash (`NotFoundError`, as
 * "Not a duplicate" answers); a survivor that isn't one of the pair
 * (`InvalidInputError`); a lead added to either organization while the merge
 * started (`ConflictError`, try again). See the module comment for what it does.
 */
export async function mergeDuplicatePair(itemId: string, survivorId: string): Promise<MergeResult> {
  const user = await requireMergeAdmin();
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new NotFoundError(GONE);
  if (typeof survivorId !== "string" || !isUuid(survivorId)) throw new InvalidInputError("Pick which organization to keep.");
  const db = await getDb();
  let done: Awaited<ReturnType<typeof mergeInTx>>;
  try {
    done = await db.transaction((tx) => mergeInTx(tx, user, itemId, survivorId.toLowerCase()));
  } catch (error) {
    if (!isDeadlock(error)) throw error;
    done = await db.transaction((tx) => mergeInTx(tx, user, itemId, survivorId.toLowerCase()));
  }

  // After the commit: the other's leads leave every open list, the survivor's lead is sent again.
  for (const { leadId, outcome } of done.trashed) {
    try {
      await publishAppliedChange(db, user, leadId, outcome, { trashed: true });
    } catch (error) {
      console.error(`Merge: lead ${leadId} was moved to Trash but couldn't be published live.`, error);
    }
  }
  let survivorLead: LeadSummary | null = null;
  for (const { leadId, outcome } of done.survivorChanges) {
    try {
      const published = await publishAppliedChange(db, user, leadId, outcome);
      if (leadId === done.result.survivorLeadId) survivorLead = published.lead;
    } catch (error) {
      console.error(`Merge: lead ${leadId} was merged but couldn't be published live.`, error);
    }
  }
  if (done.result.survivorLeadId && done.taskOwners.length) {
    publishTaskChange({ leadId: done.result.survivorLeadId, leadAssignedRepId: survivorLead?.assignedRepId ?? null, ownerIds: done.taskOwners });
  }
  return { ...done.result, survivorVersion: survivorLead?.version ?? null };
}

async function mergeInTx(tx: Tx, user: CurrentUser, itemId: string, survivorId: string) {
  // Step 1: the locks, in 3.4a's order. The item is read without a lock first, for the pair.
  const peek = await loadOpenPair(tx, itemId);
  const low = peek.pairLowId;
  const high = peek.pairHighId;
  if (survivorId !== low && survivorId !== high) throw new InvalidInputError("The organization to keep must be one of the two.");
  const otherId = survivorId === low ? high : low;

  const lockedLeads = await tx
    .select({ id: leads.id })
    .from(leads)
    .where(inArray(leads.organizationId, [low, high]))
    .orderBy(asc(leads.id))
    .for("update");
  const orgRows = await tx
    .select()
    .from(organizations)
    .where(inArray(organizations.id, [low, high]))
    .orderBy(asc(organizations.id))
    .for("no key update");
  await lockDuplicatePair(tx, low, high);
  const [item] = await tx
    .select({ id: reviewItems.id, resolvedAt: reviewItems.resolvedAt, details: reviewItems.details })
    .from(reviewItems)
    .where(eq(reviewItems.id, itemId))
    .for("update")
    .limit(1);
  if (!item || item.resolvedAt) throw new NotFoundError(GONE);
  const survivor = orgRows.find((o) => o.id === survivorId);
  const other = orgRows.find((o) => o.id === otherId);
  if (!survivor || !other || survivor.deletedAt || other.deletedAt) throw new NotFoundError(GONE);
  const allLeads = (await tx.select().from(leads).where(inArray(leads.organizationId, [low, high]))).sort(byCreated);
  if (allLeads.length !== lockedLeads.length) {
    throw new ConflictError("A lead was added to one of these organizations just now. Nothing was merged; try again.");
  }
  const survivorLeads = allLeads.filter((l) => l.organizationId === survivorId && !l.deletedAt);
  const otherLeads = allLeads.filter((l) => l.organizationId === otherId && !l.deletedAt);
  const otherLeadIds = otherLeads.map((l) => l.id);
  const survivorLead = survivorLeads[0] ?? null;

  // What the survivor gets (read under the locks).
  const survivorValues = valuesOf(survivor, survivorLead);
  const otherValues = otherValuesOf(other, otherLeads);
  const filled = fieldsToFill(survivorValues, otherValues, { hasLead: Boolean(survivorLead && otherLeads.length) });
  const filledSet = new Set<MergeField>(filled);
  const orgSet: Partial<typeof organizations.$inferInsert> = {};
  for (const f of MERGE_ORGANIZATION_FIELDS) {
    if (filledSet.has(f)) (orgSet as Record<string, unknown>)[f] = other[f];
  }
  const repFill = filledSet.has("assignedRepId") ? (otherValues.assignedRepId as string) : null;
  // The JustCall link comes with when and by whom it was exported; the lead that gave it keeps none,
  // so its move to Trash doesn't take the survivor's contact out of JustCall.
  const justcallFrom = filledSet.has("justcallContactId") ? (otherLeads.find((l) => l.justcallContactId) ?? null) : null;
  // Unit 4.3b (duplicates.md 4): an Unknown survivor takes the other's source with its detail and who set it, as one.
  const sourceFrom = filledSet.has("source") ? (otherLeads.find((l) => l.source !== "unknown") ?? null) : null;

  const at = new Date();
  const moved = { calls: 0, tasks: 0, emails: 0, timeline: 0, reviewItems: 0, leads: 0 };
  const dropped = { instantlyCampaigns: 0, dialerCampaigns: 0, overdueNotices: 0, tracksStopped: 0 };
  const taskOwners = new Set<string>();

  // Step 2: rows on the other's leads move to the survivor's lead.
  if (survivorLead && otherLeadIds.length) {
    const to = survivorLead.id;
    const rows = <T extends { id: unknown }[]>(r: T) => r.length;
    moved.timeline = rows(
      await tx.update(leadStatusHistory).set({ leadId: to }).where(inArray(leadStatusHistory.leadId, otherLeadIds)).returning({ id: leadStatusHistory.id }),
    );
    moved.calls = rows(await tx.update(calls).set({ leadId: to, updatedAt: at }).where(inArray(calls.leadId, otherLeadIds)).returning({ id: calls.id }));
    moved.emails += rows(
      await tx.update(leadEmails).set({ leadId: to, updatedAt: at }).where(inArray(leadEmails.leadId, otherLeadIds)).returning({ id: leadEmails.id }),
    );
    moved.emails += rows(
      await tx.update(receivedEmails).set({ leadId: to, updatedAt: at }).where(inArray(receivedEmails.leadId, otherLeadIds)).returning({ id: receivedEmails.id }),
    );
    // Instantly's conversation is stored on every lead with the address (unit 2.9), so two leads with the
    // same email usually hold the same messages: one per lead and Instantly email id (or webhook event). The
    // survivor's copy is kept; replies pointing at the other's copy point at the survivor's, then the copy goes.
    for (const from of otherLeadIds) {
      const dupes = await tx.execute<{ dupe: string; kept: string }>(
        sql`select o.id as dupe, k.id as kept from ${leadEmailMessages} o join ${leadEmailMessages} k on k.lead_id = ${to}
            and ((o.instantly_email_id is not null and k.instantly_email_id = o.instantly_email_id)
              or (o.source = 'webhook' and k.source = 'webhook' and k.webhook_event_id = o.webhook_event_id))
            where o.lead_id = ${from}`,
      );
      const pairs = new Map<string, string>();
      for (const row of dupes.rows) if (!pairs.has(row.dupe)) pairs.set(row.dupe, row.kept);
      for (const [dupe, kept] of pairs) {
        await tx.update(leadEmailMessages).set({ inReplyToId: kept, updatedAt: at }).where(eq(leadEmailMessages.inReplyToId, dupe));
      }
      if (pairs.size) await tx.delete(leadEmailMessages).where(inArray(leadEmailMessages.id, [...pairs.keys()]));
      await tx.update(leadEmailMessages).set({ leadId: to, updatedAt: at }).where(eq(leadEmailMessages.leadId, from));
    }
    await tx.update(meetings).set({ leadId: to, updatedAt: at }).where(inArray(meetings.leadId, otherLeadIds));
    await tx.update(aiEmailDrafts).set({ leadId: to, updatedAt: at }).where(inArray(aiEmailDrafts.leadId, otherLeadIds));
    // Batch 6 merge (unit 6.1): a workflow rule's runs follow the timeline rows they are keyed by (moved above), so a
    // rule's "Runs" list opens the survivor. The unique (rule, timeline row) pair can't collide: the rows are distinct.
    await tx.update(workflowRuleRuns).set({ leadId: to, updatedAt: at }).where(inArray(workflowRuleRuns.leadId, otherLeadIds));
    // Unit 4.6: a call's coaching score follows its call (the lead it was scored on, kept for the record).
    await tx.update(callScores).set({ leadId: to, updatedAt: at }).where(inArray(callScores.leadId, otherLeadIds));

    // Follow-up tracks: one running per lead. The survivor's own running track is kept; otherwise the
    // other's first running one carries on. Any other running track is stopped and its open step cancelled.
    // Unit 5.5a: "running" is active or paused after a reply (`lead_tracks_one_active` covers both), so a paused
    // track is kept, carried (still paused, its step still paused) or stopped like an active one.
    const [survivorActive] = await tx
      .select({ id: leadTracks.id })
      .from(leadTracks)
      .where(and(eq(leadTracks.leadId, to), inArray(leadTracks.status, ["active", "paused"])))
      .limit(1);
    const otherActive = await tx
      .select({ id: leadTracks.id })
      .from(leadTracks)
      .where(and(inArray(leadTracks.leadId, otherLeadIds), inArray(leadTracks.status, ["active", "paused"])))
      .orderBy(asc(leadTracks.createdAt), asc(leadTracks.id));
    // A survivor that is already do not call runs no follow-up (it was stopped when it was marked): every
    // track that comes with the other is stopped, as the mark would have stopped it.
    const survivorStopped = survivorLead.doNotCall;
    const stop = survivorActive || survivorStopped ? otherActive : otherActive.slice(1);
    const carried = survivorActive || survivorStopped ? null : (otherActive[0] ?? null);
    if (stop.length) {
      const stopIds = stop.map((t) => t.id);
      await tx
        .update(leadTracks)
        .set({ status: "stopped", endedAt: at, endReason: survivorStopped ? CONTACT_STOPPED_REASON : `merged into ${survivor.name}`, updatedAt: at })
        .where(inArray(leadTracks.id, stopIds));
      const cancelled = await tx
        .update(tasks)
        .set({ status: "cancelled", cancelledAt: at, cancelReason: CANCEL_REASON_TRACK_STOPPED, updatedAt: at })
        .where(and(inArray(tasks.trackId, stopIds), eq(tasks.status, "open")))
        .returning({ ownerId: tasks.ownerId });
      for (const c of cancelled) if (c.ownerId) taskOwners.add(c.ownerId);
      dropped.tracksStopped = stop.length;
    }
    await tx.update(leadTracks).set({ leadId: to, updatedAt: at }).where(inArray(leadTracks.leadId, otherLeadIds));
    const movedTasks = await tx
      .update(tasks)
      .set({ leadId: to, organizationId: survivorId, updatedAt: at })
      .where(inArray(tasks.leadId, otherLeadIds))
      .returning({ id: tasks.id, ownerId: tasks.ownerId, status: tasks.status, trackId: tasks.trackId });
    moved.tasks = movedTasks.length;
    for (const t of movedTasks) if (t.ownerId && t.status === "open") taskOwners.add(t.ownerId);
    // Outreach tasks that came to a survivor already do not call are cancelled, as the mark cancelled its own
    // (unit 3.1a, done rule tasks.md 4; one "task_cancelled" row by the admin). A survivor the merge makes do
    // not call has them cancelled by `applyLeadChangeInTx` below.
    if (survivorLead.doNotCall) {
      const cancelled = await cancelOutreachTasksInTx(tx, {
        leadId: to,
        status: survivorLead.status,
        changedById: user.id,
        source: "manual",
        actorLabel: null,
      });
      for (const id of cancelled?.ownerIds ?? []) taskOwners.add(id);
    }
    // The carried track's open step is the lead's rep's ("owned by the lead's rep").
    const finalRep = survivorLead.assignedRepId ?? repFill;
    if (carried && finalRep) {
      const handed = await tx
        .update(tasks)
        .set({ ownerId: finalRep, assignedById: user.id, assignedAt: sql<Date>`now()`, updatedAt: at })
        .where(and(eq(tasks.trackId, carried.id), eq(tasks.status, "open"), sql`${tasks.ownerId} is distinct from ${finalRep}`))
        .returning({ id: tasks.id });
      if (handed.length) taskOwners.add(finalRep);
    }
    // Unit 3.27: a default next step that came with the other lead is the survivor's rep's, as a default step
    // follows the lead's rep (src/server/default-steps.ts). None is left open on a survivor already do not call
    // (cancelled with the outreach tasks above).
    if (finalRep && movedTasks.length) {
      const handed = await tx
        .update(tasks)
        .set({ ownerId: finalRep, assignedById: user.id, assignedAt: sql<Date>`now()`, updatedAt: at })
        .where(
          and(
            inArray(
              tasks.id,
              movedTasks.map((t) => t.id),
            ),
            eq(tasks.status, "open"),
            sql`${tasks.defaultStep} is not null`,
            sql`${tasks.ownerId} is distinct from ${finalRep}`,
          ),
        )
        .returning({ id: tasks.id });
      if (handed.length) taskOwners.add(finalRep);
    }

    // One per lead: each other lead in turn, kept only where the survivor has none.
    for (const from of otherLeadIds) {
      // Instantly: one open row per lead and campaign.
      const droppedOpen = await tx
        .delete(leadCampaigns)
        .where(
          and(
            eq(leadCampaigns.leadId, from),
            isNull(leadCampaigns.removedAt),
            sql`exists (select 1 from ${leadCampaigns} as kept where kept.lead_id = ${to} and kept.campaign_id = ${leadCampaigns.campaignId} and kept.removed_at is null)`,
          ),
        )
        .returning({ id: leadCampaigns.id });
      dropped.instantlyCampaigns += droppedOpen.length;
      await tx.update(leadCampaigns).set({ leadId: to, updatedAt: at }).where(eq(leadCampaigns.leadId, from));
      // Sales Dialer: one open row per lead, campaign and number.
      const droppedDialer = await tx
        .delete(leadDialerCampaigns)
        .where(
          and(
            eq(leadDialerCampaigns.leadId, from),
            isNull(leadDialerCampaigns.removedAt),
            sql`exists (select 1 from ${leadDialerCampaigns} as kept where kept.lead_id = ${to} and kept.campaign_id = ${leadDialerCampaigns.campaignId} and kept.phone = ${leadDialerCampaigns.phone} and kept.removed_at is null)`,
          ),
        )
        .returning({ id: leadDialerCampaigns.id });
      dropped.dialerCampaigns += droppedDialer.length;
      await tx.update(leadDialerCampaigns).set({ leadId: to, updatedAt: at }).where(eq(leadDialerCampaigns.leadId, from));
      // The past-due job's mark and its notification: once per lead.
      const [hasNotice] = await tx.select({ leadId: leadOverdueNotices.leadId }).from(leadOverdueNotices).where(eq(leadOverdueNotices.leadId, to)).limit(1);
      if (hasNotice) {
        const gone = await tx.delete(leadOverdueNotices).where(eq(leadOverdueNotices.leadId, from)).returning({ leadId: leadOverdueNotices.leadId });
        dropped.overdueNotices += gone.length;
      } else {
        await tx.update(leadOverdueNotices).set({ leadId: to, updatedAt: at }).where(eq(leadOverdueNotices.leadId, from));
      }
      const [hasOverdue] = await tx
        .select({ id: notifications.id })
        .from(notifications)
        .where(and(eq(notifications.leadId, to), eq(notifications.kind, "lead_overdue")))
        .limit(1);
      if (hasOverdue) await tx.delete(notifications).where(and(eq(notifications.leadId, from), eq(notifications.kind, "lead_overdue")));
      await tx.update(notifications).set({ leadId: to, updatedAt: at }).where(eq(notifications.leadId, from));
    }
    // Removals already done or failed are the lead's history; queued or running ones stay where they are.
    await tx
      .update(outreachRemovals)
      .set({ leadId: to, updatedAt: at })
      .where(and(inArray(outreachRemovals.leadId, otherLeadIds), notInArray(outreachRemovals.status, ["queued", "running"])));
    // Review items on the other's leads (not pair items: those are settled in step 5).
    moved.reviewItems += (
      await tx
        .update(reviewItems)
        .set({ leadId: to, organizationId: survivorId, updatedAt: at })
        .where(and(inArray(reviewItems.leadId, otherLeadIds), isNull(reviewItems.pairLowId)))
        .returning({ id: reviewItems.id })
    ).length;
    // Tags: the union of both sets (the other's rows stay on it, for a restore from Trash).
    await tx.execute(
      sql`insert into ${leadTags} (lead_id, tag_id, added_by_id, added_at) select ${to}::uuid, ${leadTags.tagId}, ${leadTags.addedById}, ${leadTags.addedAt} from ${leadTags} where ${leadTags.leadId} in (${sql.join(
        otherLeadIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}) on conflict do nothing`,
    );
    await moveLeadFilesInTx(tx, otherLeadIds, to, survivorId);
  }
  // The organization's own rows: review items with no lead, and N8N's push log.
  moved.reviewItems += (
    await tx
      .update(reviewItems)
      .set({ organizationId: survivorId, updatedAt: at })
      .where(and(eq(reviewItems.organizationId, otherId), isNull(reviewItems.leadId), isNull(reviewItems.pairLowId)))
      .returning({ id: reviewItems.id })
  ).length;
  await tx.update(n8nPushLog).set({ organizationId: survivorId, updatedAt: at }).where(eq(n8nPushLog.organizationId, otherId));

  const actorName = displayName(user) ?? "An admin";
  const survivorChanges: { leadId: string; outcome: AppliedLeadChange }[] = [];
  const trashed: { leadId: string; outcome: AppliedLeadChange }[] = [];
  const fromNote = [
    `${MERGED_FROM_PREFIX}${other.name}, by ${actorName}.`,
    filled.length ? `Filled from it: ${describeMergeFields(filled)}.` : "No fields were filled: this record had them all.",
  ].join(" ");

  if (!survivorLead && otherLeads.length) {
    // A survivor with no lead takes the other's leads whole, each with a "Merged from" row.
    for (const lead of otherLeads) {
      const outcome = await applyLeadChangeInTx(tx, user, lead.id, (current) => ({
        // The survivor's rep wins (a lead and its organization share one rep).
        set: {
          organizationId: survivorId,
          ...(survivor.assignedRepId && current.assignedRepId !== survivor.assignedRepId ? { assignedRepId: survivor.assignedRepId } : {}),
        },
        history: { kind: "edit", fromStatus: current.status, toStatus: current.status, source: "manual", note: fromNote },
      }));
      survivorChanges.push({ leadId: lead.id, outcome });
    }
    await tx.update(tasks).set({ organizationId: survivorId, updatedAt: at }).where(inArray(tasks.leadId, otherLeadIds));
    // Unit 3.6: a lead's files carry its organization too.
    await tx.update(leadFiles).set({ organizationId: survivorId }).where(inArray(leadFiles.leadId, otherLeadIds));
    moved.reviewItems += (
      await tx
        .update(reviewItems)
        .set({ organizationId: survivorId, updatedAt: at })
        .where(and(inArray(reviewItems.leadId, otherLeadIds), isNull(reviewItems.pairLowId)))
        .returning({ id: reviewItems.id })
    ).length;
    moved.leads = otherLeads.length;
  } else {
    // Step 3: the other's leads go to Trash through the Trash path, with "Merged into <name>".
    for (const lead of otherLeads) {
      const outcome = await applyLeadChangeInTx(tx, user, lead.id, (current) => ({
        set: {
          deletedAt: at,
          deletedById: user.id,
          ...(justcallFrom?.id === current.id ? { justcallContactId: null, justcallExportedAt: null, justcallExportedById: null } : {}),
          // Unit 3.10: its contacts go to the survivor below, so "who asked" stays with them there, not here.
          ...(current.doNotCallContactId ? { doNotCallContactId: null } : {}),
        },
        history: {
          kind: "trashed",
          fromStatus: current.status,
          toStatus: current.status,
          source: "manual",
          note: `${MERGED_INTO_PREFIX}${survivor.name}, by ${actorName}.`,
        },
      }));
      trashed.push({ leadId: lead.id, outcome });
    }
  }
  // The other organization goes to Trash at the same instant as its leads (Restore matches on it).
  await tx.update(organizations).set({ deletedAt: at, deletedById: user.id, updatedAt: at }).where(eq(organizations.id, otherId));

  // Step 4: the survivor's blank fields, do not call and do not email, one "Merged from" row.
  if (Object.keys(orgSet).length || repFill) {
    await tx
      .update(organizations)
      .set({ ...orgSet, ...(repFill && !survivor.assignedRepId ? { assignedRepId: repFill } : {}), updatedAt: at })
      .where(eq(organizations.id, survivorId));
  }
  const otherDnc = otherLeads.some((l) => l.doNotCall);
  const dneFrom = otherLeads.find((l) => l.doNotEmail) ?? null;
  let madeDoNotCall = false;
  let madeDoNotEmail = false;
  if (survivorLead) {
    const leadSet: Partial<typeof leads.$inferInsert> = {};
    for (const f of MERGE_LEAD_FIELDS) {
      if (!filledSet.has(f) || f === "justcallContactId" || f === "source") continue;
      (leadSet as Record<string, unknown>)[f] = otherValues[f];
    }
    if (sourceFrom) {
      leadSet.source = sourceFrom.source;
      leadSet.sourceDetail = sourceFrom.sourceDetail;
      leadSet.sourceSetById = sourceFrom.sourceSetById;
    }
    if (justcallFrom) {
      leadSet.justcallContactId = justcallFrom.justcallContactId;
      leadSet.justcallExportedAt = justcallFrom.justcallExportedAt;
      leadSet.justcallExportedById = justcallFrom.justcallExportedById;
    }
    if (otherDnc && !survivorLead.doNotCall) {
      leadSet.doNotCall = true;
      madeDoNotCall = true;
    }
    if (dneFrom && !survivorLead.doNotEmail) {
      leadSet.doNotEmail = true;
      leadSet.doNotEmailReason = dneFrom.doNotEmailReason;
      leadSet.doNotEmailAt = dneFrom.doNotEmailAt ?? at;
      leadSet.doNotEmailById = dneFrom.doNotEmailById;
      madeDoNotEmail = true;
    }
    const outcome = await applyLeadChangeInTx(tx, user, survivorLead.id, (current) => ({
      set: { ...leadSet, ...(repFill && !current.assignedRepId ? { assignedRepId: repFill } : {}) },
      ...(repFill && !current.assignedRepId ? { organizationRep: repFill } : {}),
      history: { kind: "edit", fromStatus: current.status, toStatus: current.status, source: "manual", note: fromNote },
    }));
    // Done rules all-features.md 2 and 5: the survivor may already have been do not call, paused or do not
    // email, so its own mark queued nothing for what just moved to it (campaign rows, a JustCall contact).
    // Its state now decides, as a new mark would: do not call or paused takes it out of JustCall, Instantly
    // and the Sales Dialer; do not email or Email allowed = No out of Instantly. A removal this change
    // already queued (a mark made by the merge) isn't queued twice (`onConflictDoNothing`).
    const [now] = await tx
      .select({
        doNotCall: leads.doNotCall,
        doNotEmail: leads.doNotEmail,
        emailAllowed: leads.emailAllowed,
        paused: sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id} and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`,
      })
      .from(leads)
      .where(eq(leads.id, survivorLead.id))
      .limit(1);
    let queued = 0;
    if (now.doNotCall) queued += await queueOutreachRemovalsInTx(tx, [survivorLead.id], "do_not_call");
    else if (now.paused) queued += await queueOutreachRemovalsInTx(tx, [survivorLead.id], "paused");
    if (!now.doNotCall && !now.paused) {
      if (now.doNotEmail) queued += await queueOutreachRemovalsInTx(tx, [survivorLead.id], "do_not_email", { targets: ["instantly"] });
      else if (now.emailAllowed === "no") queued += await queueOutreachRemovalsInTx(tx, [survivorLead.id], "email_not_allowed", { targets: ["instantly"] });
    }
    if (queued) outcome.removals = (outcome.removals ?? 0) + queued;
    // Unit 3.10 (done rules several-contacts.md 5, duplicates.md 4): the other's contacts come to the
    // survivor's lead, after its blank fields were filled above (so its primary already carries them).
    const { movedPhones, applied: contactsApplied } = await mergeContactsInTx(tx, user, otherLeads, survivorLead.id, {
      madeDoNotCall,
      otherName: other.name,
    });
    if (contactsApplied) survivorChanges.push({ leadId: survivorLead.id, outcome: contactsApplied });
    // Rule 6 (several-contacts.md): on a survivor that is do not call, the numbers its new contacts brought
    // pause the other leads that have them, as a new number on a do-not-call lead does (unit 2.4d).
    if (now.doNotCall) {
      for (const phone of movedPhones) {
        const paused = await pauseLeadsSharingPhone(tx, {
          leadId: survivorLead.id,
          organizationId: survivorId,
          organizationName: survivor.name,
          phone,
          markedById: user.id,
          markedByName: actorName,
          via: "manual",
          cause: "phone_change",
          at,
        });
        if (paused.length) outcome.paused = [...(outcome.paused ?? []), ...paused];
      }
    }
    survivorChanges.unshift({ leadId: survivorLead.id, outcome });
  }

  // Step 5: the pair's item is closed as merged.
  await tx
    .update(reviewItems)
    .set({
      resolvedAt: at,
      resolvedById: user.id,
      details: {
        ...(item.details ?? {}),
        resolution: "merged",
        survivorOrganizationId: survivorId,
        survivorName: survivor.name,
        mergedOrganizationId: otherId,
        mergedName: other.name,
        filledFields: filled,
        mergedByName: actorName,
        mergedAt: at.toISOString(),
      },
      updatedAt: at,
    })
    .where(eq(reviewItems.id, itemId));
  // Unit 6.3 (done rule platform.md 7): a merge writes a row on both records. The survivor's own fields
  // that were filled in (its lead's have their own row, above), and the other going to Trash.
  const survivorChanges6 = auditDiff(survivor as unknown as Record<string, unknown>, orgSet as Record<string, unknown>);
  await audit(tx, [
    {
      actor: user,
      action: "organization.merged",
      target: { type: "organization", id: survivorId, label: survivor.name },
      before: survivorChanges6?.before ?? null,
      after: survivorChanges6?.after ?? null,
      details: { kept: true, mergedOrganizationId: otherId, mergedName: other.name, filledFields: filled, moved, reviewItemId: itemId },
    },
    {
      actor: user,
      action: "organization.merged",
      target: { type: "organization", id: otherId, label: other.name },
      before: { deletedAt: null },
      after: { deletedAt: at },
      details: { kept: false, survivorOrganizationId: survivorId, survivorName: survivor.name, reviewItemId: itemId },
    },
  ]);
  // The other organization's other open pair items: it no longer exists outside Trash. The survivor is
  // compared again below, so a pair that still holds is raised for the survivor instead.
  await tx
    .update(reviewItems)
    .set({
      resolvedAt: at,
      resolvedById: user.id,
      details: sql`coalesce(${reviewItems.details}, '{}'::jsonb) || ${JSON.stringify({ resolution: "merged", survivorOrganizationId: survivorId, mergedOrganizationId: otherId })}::jsonb`,
      updatedAt: at,
    })
    .where(
      and(
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.pairLowId} is not null`,
        or(eq(reviewItems.pairLowId, otherId), eq(reviewItems.pairHighId, otherId)),
      ),
    );
  // Pairs the other organization was marked "Not a duplicate" with are remembered for the survivor.
  const dismissals = await tx
    .select()
    .from(duplicateDismissals)
    .where(or(eq(duplicateDismissals.lowOrganizationId, otherId), eq(duplicateDismissals.highOrganizationId, otherId)));
  for (const d of dismissals) {
    const third = d.lowOrganizationId === otherId ? d.highOrganizationId : d.lowOrganizationId;
    if (third === survivorId) continue;
    const [pLow, pHigh] = orderedPair(survivorId, third);
    const [earlier] = await tx
      .select({ id: duplicateDismissals.id, signals: duplicateDismissals.signals })
      .from(duplicateDismissals)
      .where(and(eq(duplicateDismissals.lowOrganizationId, pLow), eq(duplicateDismissals.highOrganizationId, pHigh)))
      .limit(1);
    const signals = readSignals([...(earlier?.signals ?? []), ...d.signals]);
    if (!signals.length) continue;
    if (earlier) {
      await tx.update(duplicateDismissals).set({ signals, updatedAt: at }).where(eq(duplicateDismissals.id, earlier.id));
    } else {
      await tx.insert(duplicateDismissals).values({
        lowOrganizationId: pLow,
        highOrganizationId: pHigh,
        signals,
        dismissedById: d.dismissedById,
        reviewItemId: d.reviewItemId,
      });
    }
  }
  // Duplicate detection (rule 1): a merge is a save of the survivor.
  const check = await checkForDuplicates(tx, survivorId, user);
  if (survivorChanges[0]) addNotified(survivorChanges[0].outcome, check.notified);

  const survivorStatus = survivorLead?.status ?? otherLeads[0]?.status ?? null;
  const otherStatus = survivorLead ? (otherLeads[0]?.status ?? null) : null;
  const result: Omit<MergeResult, "survivorVersion"> = {
    survivorOrganizationId: survivorId,
    survivorName: survivor.name,
    survivorLeadId: survivorLead?.id ?? otherLeads[0]?.id ?? null,
    otherOrganizationId: otherId,
    otherName: other.name,
    filled,
    moved,
    dropped,
    madeDoNotCall,
    madeDoNotEmail,
    survivorStatus,
    otherStatus,
    offerStatusChange: offersStatusChange(survivorStatus, otherStatus),
  };
  return { result, trashed, survivorChanges, taskOwners: [...taskOwners] };
}

/**
 * What later units attach to a lead, moved to the survivor's lead (done rule
 * duplicates.md 4, "everything attached to the other record moves"; open
 * question 370, wired when 3.4b was merged after 3.5, 3.6 and 3.9):
 * - unit 3.6's files (`lead_files`, every row, removed and purged ones too, so
 *   the purge job still finds them; `organization_id` follows the lead). The
 *   object keys (`leads/<old lead id>/<file id>`) stay as they are: the
 *   row's `storage_key` is what every read and purge uses.
 * - unit 3.5's comments (`lead_comments`, removed ones too): their mentions
 *   now give read-only access to the survivor's lead. Their `mention`
 *   notifications move with the lead's notifications above.
 * - unit 3.9's inbound-call picks (`inbound_call_picks`), so a call picked for
 *   the other lead is attached to the survivor, not to a lead in Trash.
 * - unit 3.11's call-script tick sheets (`call_script_sheets`), attached to a
 *   call or not: attached ones follow their call (moved above), unattached
 *   ones are found by the survivor's lead when JustCall's webhook arrives.
 */
async function moveLeadFilesInTx(tx: Tx, fromLeadIds: string[], to: string, survivorId: string): Promise<void> {
  if (!fromLeadIds.length) return;
  await tx.update(leadFiles).set({ leadId: to, organizationId: survivorId }).where(inArray(leadFiles.leadId, fromLeadIds));
  await tx.update(leadComments).set({ leadId: to }).where(inArray(leadComments.leadId, fromLeadIds));
  await tx.update(inboundCallPicks).set({ leadId: to }).where(inArray(inboundCallPicks.leadId, fromLeadIds));
  await tx.update(callScriptSheets).set({ leadId: to }).where(inArray(callScriptSheets.leadId, fromLeadIds));
}

/**
 * Unit 3.10 (done rules several-contacts.md 5 and duplicates.md 4): the other
 * organization's contacts move to the survivor's lead. The survivor keeps its
 * primary; every other contact comes as a secondary one, except one that is
 * the same person as a survivor's contact: the same phone or the same email
 * (ignoring case), and no different name. That one fills the survivor's
 * contact's blank fields (name, role when Other, phone, email, notes) and is
 * dropped, and the calls, emails and timeline rows that named it name the
 * survivor's contact instead. The survivor lead's own columns are set from
 * its primary again if a fill changed it (rule 2), and a do-not-call mark
 * the merge brought keeps who asked.
 */
async function mergeContactsInTx(
  tx: Tx,
  user: CurrentUser,
  otherLeads: (typeof leads.$inferSelect)[],
  survivorLeadId: string,
  { madeDoNotCall, otherName }: { madeDoNotCall: boolean; otherName: string },
): Promise<{ movedPhones: string[]; applied: AppliedLeadChange | null }> {
  const at = new Date();
  // The phones of the contacts that came over as they were (not merged into a survivor's contact).
  const movedPhones = new Set<string>();
  const kept = await loadContacts(tx, survivorLeadId);
  const mapped = new Map<string, string>();
  const key = (v: string | null | undefined) => v?.trim().toLowerCase() || null;
  for (const lead of otherLeads) {
    for (const o of await loadContacts(tx, lead.id)) {
      const same = kept.find(
        (s) =>
          ((o.phone && s.phone === o.phone) || (key(o.email) && key(s.email) === key(o.email))) &&
          (!key(o.name) || !key(s.name) || key(o.name) === key(s.name)),
      );
      if (!same) {
        await tx
          .update(leadContacts)
          .set({ leadId: survivorLeadId, isPrimary: false, updatedById: user.id, updatedAt: at })
          .where(eq(leadContacts.id, o.id));
        kept.push({ ...o, isPrimary: false });
        mapped.set(o.id, o.id);
        if (o.phone) movedPhones.add(o.phone);
        continue;
      }
      const fill: Partial<typeof leadContacts.$inferInsert> = {};
      if (!same.name?.trim() && o.name?.trim()) fill.name = same.name = o.name;
      if (same.role === "other" && o.role !== "other") fill.role = same.role = o.role;
      if (!same.phone && o.phone) fill.phone = same.phone = o.phone;
      if (!same.email?.trim() && o.email?.trim()) fill.email = same.email = o.email;
      if (!same.notes?.trim() && o.notes?.trim()) fill.notes = same.notes = o.notes;
      if (Object.keys(fill).length) {
        await tx.update(leadContacts).set({ ...fill, updatedById: user.id, updatedAt: at }).where(eq(leadContacts.id, same.id));
      }
      // What named the dropped contact names the survivor's now (it would be emptied otherwise).
      await tx.update(calls).set({ contactId: same.id }).where(eq(calls.contactId, o.id));
      await tx.update(leadEmails).set({ contactId: same.id }).where(eq(leadEmails.contactId, o.id));
      await tx.update(leadStatusHistory).set({ contactId: same.id }).where(eq(leadStatusHistory.contactId, o.id));
      await tx.delete(leadContacts).where(eq(leadContacts.id, o.id));
      mapped.set(o.id, same.id);
    }
  }
  const [survivor] = await tx.select().from(leads).where(eq(leads.id, survivorLeadId)).limit(1);
  if (!survivor) return { movedPhones: [], applied: null };
  const set: Partial<typeof leads.$inferInsert> = { ...mirrorSet(survivor, kept.find((c) => c.isPrimary) ?? null) };
  if (madeDoNotCall && !survivor.doNotCallContactId) {
    const asked = otherLeads.find((l) => l.doNotCall && l.doNotCallContactId)?.doNotCallContactId;
    if (asked && mapped.has(asked)) set.doNotCallContactId = mapped.get(asked)!;
  }
  // Through the usual lead-write path (duplicates.md rule 4), with its own row, only when the contacts
  // changed the survivor's own columns (a primary completed from the same person) or who asked.
  let applied: AppliedLeadChange | null = null;
  if (Object.keys(set).length) {
    applied = await applyLeadChangeInTx(tx, user, survivorLeadId, (current) => ({
      set,
      history: {
        kind: "edit",
        fromStatus: current.status,
        toStatus: current.status,
        source: "manual",
        note: `Contacts merged from ${otherName}: ${
          set.doNotCallContactId && Object.keys(set).length === 1 ? "who asked not to be called is kept." : "the primary contact's details were completed."
        }`,
      },
    }));
  }
  const phoneNow = (set.phone as string | null | undefined) ?? survivor.phone;
  if (phoneNow) movedPhones.delete(phoneNow);
  return { movedPhones: [...movedPhones], applied };
}
