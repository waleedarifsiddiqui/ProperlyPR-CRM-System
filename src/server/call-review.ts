import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, leads, organizations, reviewItems, users, type Call } from "@/db/schema";
import { callNumberLabel, callPreposition, safeRecordingUrl } from "@/lib/call-review";
import type { CallCandidateView, CallReviewView } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { formatEasternMoment } from "@/lib/time";
import { requireUser, type CurrentUser } from "@/server/auth";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors";
import { agentLabel, applyCallToLead, type AppliedCallChange, type CallLeadWork } from "./justcall";
import { canViewLead } from "./lead-access";
import { displayName } from "./lead-summary";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";

/**
 * Sorting out calls on Review (unit 2.2; docs/architecture.md, "Review" and
 * "JustCall").
 *
 * The JustCall webhook (src/server/justcall.ts, unit 2.1) keeps every call.
 * A call whose number is on no lead gets an `unmatched_call` Review item; one
 * whose number is on several gets `multi_match_call` with the candidate lead
 * ids. User decision 2026-12-19: "unmatched calls go for an admin and rep to
 * sort out". This module shows those calls on Review and sorts them out.
 *
 * Who: admins, and the rep who made or took the call (`details.agentUserId`,
 * the CRM user whose email is the JustCall agent's). Anyone else gets
 * `ForbiddenError`, even if their screen showed the item. A rep never sees the
 * name of another rep's organization: among several matches, those are listed
 * as "an organization assigned to another rep", and a rep can only attach a
 * call to a lead they may see (`canViewLead`: their own and unassigned ones).
 *
 * The actions, each in one transaction that locks the Review item and then
 * the call (the webhook locks only the call, then the lead, so the order
 * holds), and each resolving the item:
 * - Attach to lead (`attachCallToLead`): the call gets the lead and
 *   `applyAttachedCall` applies it as a live match would.
 * - Add organization from this call (`createOrganization` with `fromCallId`,
 *   src/server/organizations.ts, through `attachCallToNewLeadInTx`): the new
 *   lead is attached the same way, in the transaction that creates it.
 * - Wrong number (`markCallWrongNumber`): `calls.resolution` says so; no lead
 *   is touched.
 * - Mark resolved (src/server/review.ts) still works as for any item.
 *
 * Every action refuses an item that is already resolved, or a call that
 * already has a lead or a resolution, with `ConflictError` ("Already sorted
 * out by …"), so two people acting at once can't apply a call twice.
 *
 * Nothing here calls, texts, emails or exports anyone: the recording is a
 * plain link to JustCall's own URL.
 */

/** Review reasons for a call with no single lead (unit 2.1). */
export const CALL_REVIEW_REASONS = ["unmatched_call", "multi_match_call"] as const;
export type CallReviewReason = (typeof CALL_REVIEW_REASONS)[number];

const GONE = "That call is no longer on Review.";
const LEAD_GONE = "That organization no longer exists or isn't yours to see.";
const NOT_YOURS = "Only an admin, or the rep who made or took this call, can sort it out.";
/** How many candidates a several-match item lists (2.1 stores at most 50 ids). */
const CANDIDATES_MAX = 50;

type ItemLike = { leadId: string | null; reason: string; details: Record<string, unknown> | null };

export function isCallReviewReason(reason: string): reason is CallReviewReason {
  return (CALL_REVIEW_REASONS as readonly string[]).includes(reason);
}

/** A call item whose agent is this person (`details.agentUserId`, set by the webhook). */
export function isCallAgentItem(user: { id: string }, item: ItemLike): boolean {
  return (
    item.leadId === null &&
    isCallReviewReason(item.reason) &&
    typeof item.details?.agentUserId === "string" &&
    item.details.agentUserId === user.id
  );
}

/** Admins, and the rep who made or took the call. */
export function canSortOutCall(user: Pick<CurrentUser, "id" | "role">, item: ItemLike): boolean {
  return item.leadId === null && isCallReviewReason(item.reason) && (user.role === "admin" || isCallAgentItem(user, item));
}

function callIdOf(details: Record<string, unknown> | null): string | null {
  const id = details?.callId;
  return typeof id === "string" && isUuid(id) ? id : null;
}

function candidateIdsOf(details: Record<string, unknown> | null): string[] {
  const ids = Array.isArray(details?.candidateLeadIds) ? details.candidateLeadIds : [];
  return ids.filter((id): id is string => typeof id === "string" && isUuid(id)).slice(0, CANDIDATES_MAX);
}

// --- Reading -----------------------------------------------------------------

/**
 * The calls behind call Review items, as this person may see them. Callers
 * have already chosen the items the person may see (src/server/review.ts);
 * this only reads the calls and redacts other reps' candidates.
 */
export async function loadCallViews(
  db: Database | Tx,
  user: Pick<CurrentUser, "id" | "role">,
  items: { id: string; reason: string; details: Record<string, unknown> | null }[],
): Promise<Map<string, CallReviewView>> {
  const views = new Map<string, CallReviewView>();
  const callItems = items.filter((i) => isCallReviewReason(i.reason) && callIdOf(i.details));
  if (!callItems.length) return views;

  const callIds = [...new Set(callItems.map((i) => callIdOf(i.details)!))];
  const callRows = await db
    .select({ call: calls, agentName: users.name, agentEmail: users.email })
    .from(calls)
    .leftJoin(users, eq(calls.agentUserId, users.id))
    .where(inArray(calls.id, callIds));
  const callById = new Map(callRows.map((r) => [r.call.id, r]));

  const candidateIds = [
    ...new Set(callItems.filter((i) => i.reason === "multi_match_call").flatMap((i) => candidateIdsOf(i.details))),
  ];
  const candidateRows = candidateIds.length
    ? await db
        .select({
          leadId: leads.id,
          organizationId: organizations.id,
          organizationName: organizations.name,
          status: leads.status,
          doNotCall: leads.doNotCall,
          assignedRepId: leads.assignedRepId,
          repName: users.name,
          repEmail: users.email,
        })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        // Leads in Trash can't be attached, so they aren't offered.
        .where(and(inArray(leads.id, candidateIds), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    : [];
  const candidateById = new Map(candidateRows.map((r) => [r.leadId, r]));

  for (const item of callItems) {
    const row = callById.get(callIdOf(item.details)!);
    if (!row) continue;
    const { call } = row;
    const agentIsUser = Boolean(call.agentUserId && row.agentEmail);
    const candidates: CallCandidateView[] = [];
    if (item.reason === "multi_match_call") {
      for (const id of candidateIdsOf(item.details)) {
        const c = candidateById.get(id);
        if (!c) continue;
        candidates.push(
          canViewLead(user, c.assignedRepId)
            ? {
                visible: true,
                leadId: c.leadId,
                organizationId: c.organizationId,
                organizationName: c.organizationName,
                status: c.status,
                assignedRepName: c.repEmail ? displayName({ name: c.repName, email: c.repEmail }) : null,
                doNotCall: c.doNotCall,
              }
            : {
                visible: false,
                leadId: null,
                organizationId: null,
                organizationName: null,
                status: null,
                assignedRepName: null,
                doNotCall: null,
              },
        );
      }
    }
    views.set(item.id, {
      callId: call.id,
      phone: call.contactPhone ?? call.contactNumberRaw,
      direction: call.direction === "incoming" || call.direction === "outgoing" ? call.direction : null,
      agent: agentIsUser ? displayName({ name: row.agentName, email: row.agentEmail! }) : (call.agentEmail ?? call.agentName),
      agentIsUser,
      startedAt: call.startedAt?.toISOString() ?? null,
      durationSeconds: call.durationSeconds,
      disposition: call.disposition,
      notes: call.notes,
      recordingUrl: safeRecordingUrl(call.recordingUrl),
      candidateCount:
        item.reason === "multi_match_call"
          ? Number(item.details?.candidateCount ?? candidateIdsOf(item.details).length)
          : 0,
      candidates,
    });
  }
  return views;
}

export type CallForNewOrganization =
  | { state: "ready"; reason: CallReviewReason; call: CallReviewView }
  | { state: "unavailable"; message: string };

/**
 * "Add organization from this call" (`/organizations/new?fromCall=<call id>`):
 * the call to prefill the form with, if this person may still sort it out.
 * Otherwise a message, which says nothing about whose call it was.
 */
export async function getCallForNewOrganization(callId: string): Promise<CallForNewOrganization> {
  const user = await requireUser();
  const db = await getDb();
  const unavailable = {
    state: "unavailable",
    message: "That call was already sorted out, or isn't yours to sort out. You can still add an organization by hand.",
  } as const;
  if (!isUuid(callId)) return unavailable;
  try {
    const { item } = await readCallItem(db, user, { callId }, { lock: false });
    const views = await loadCallViews(db, user, [item]);
    const call = views.get(item.id);
    if (!call) return unavailable;
    return { state: "ready", reason: item.reason as CallReviewReason, call };
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ForbiddenError || error instanceof ConflictError) {
      return unavailable;
    }
    throw error;
  }
}

// --- Checks shared by every action ------------------------------------------------

interface CallItem {
  item: {
    id: string;
    reason: string;
    leadId: string | null;
    details: Record<string, unknown> | null;
    resolvedAt: Date | null;
    resolvedById: string | null;
  };
  call: Call;
}

/**
 * The call Review item (by its id, or by its call's id) and its call, after
 * the checks every action makes, in this order: the item exists and is a call
 * item (else `NotFoundError`); the person is an admin or the call's rep (else
 * `ForbiddenError`); the item isn't resolved and the call has no lead and no
 * resolution yet (else `ConflictError`, "Already sorted out by …"). With
 * `lock`, the item and then the call are locked (`FOR UPDATE`) until the
 * transaction ends, so a second person acting at the same time waits and then
 * gets the "already sorted out" answer.
 */
async function readCallItem(
  db: Database | Tx,
  user: CurrentUser,
  where: { itemId: string } | { callId: string },
  { lock }: { lock: boolean },
): Promise<CallItem> {
  const condition =
    "itemId" in where
      ? eq(reviewItems.id, where.itemId)
      : and(sql`${reviewItems.details} ->> 'callId' = ${where.callId}`, inArray(reviewItems.reason, [...CALL_REVIEW_REASONS]));
  const query = db
    .select({
      id: reviewItems.id,
      reason: reviewItems.reason,
      leadId: reviewItems.leadId,
      details: reviewItems.details,
      resolvedAt: reviewItems.resolvedAt,
      resolvedById: reviewItems.resolvedById,
    })
    .from(reviewItems)
    .where(condition)
    // One item per call (2.1); the open one first, just in case.
    .orderBy(sql`${reviewItems.resolvedAt} asc nulls first`, desc(reviewItems.createdAt))
    .limit(1);
  const [item] = lock ? await query.for("update") : await query;
  if (!item || !isCallReviewReason(item.reason) || item.leadId !== null) throw new NotFoundError(GONE);
  if (!canSortOutCall(user, item)) throw new ForbiddenError(NOT_YOURS);
  if (item.resolvedAt) throw new ConflictError(await alreadySortedOut(db, user, item.resolvedById, item.resolvedAt));

  const callId = callIdOf(item.details);
  if (!callId) throw new NotFoundError(GONE);
  const callQuery = db.select().from(calls).where(eq(calls.id, callId)).limit(1);
  const [call] = lock ? await callQuery.for("update") : await callQuery;
  if (!call) throw new NotFoundError(GONE);
  if (call.matchStatus === "matched" || call.resolution) {
    throw new ConflictError("This call was already sorted out. Nothing was changed.");
  }
  return { item, call };
}

async function alreadySortedOut(db: Database | Tx, user: CurrentUser, byId: string | null, at: Date): Promise<string> {
  const when = formatEasternMoment(at);
  if (byId === user.id) return `You already sorted this call out (${when}). Nothing was changed.`;
  const [by] = byId ? await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, byId)).limit(1) : [];
  return `Already sorted out by ${by ? displayName(by) : "someone else"} (${when}). Nothing was changed.`;
}

async function resolveItem(tx: Tx, user: CurrentUser, itemId: string): Promise<void> {
  await tx
    .update(reviewItems)
    .set({ resolvedAt: new Date(), resolvedById: user.id, updatedAt: new Date() })
    .where(eq(reviewItems.id, itemId));
}

// --- Attaching -----------------------------------------------------------------

/**
 * What attaching a call to a lead does to that lead. THE DEFAULT HERE IS
 * WAITING FOR THE USER TO CONFIRM (unit 2.2): attaching applies the call
 * exactly as if the webhook had matched its number to this lead
 * (`applyCallToLead` in src/server/justcall.ts, the same code): the
 * disposition sets the status (do-not-call stays sticky), the call's notes go
 * on the timeline, a do-not-call lead gets "Call received for a do-not-call
 * lead." and (unit 2.11) a `dnc_call` Review item, and `lead.changed` is
 * published. Unit 2.11: a lead with no rep is claimed for the call's agent
 * when the agent is a CRM rep, not for the person attaching (so an admin
 * attaching a rep's call gives the lead to that rep, and an admin's own call
 * claims nothing); a lead that has a rep keeps it.
 *
 * The person who attached it is the author of those timeline rows
 * (`changedById`), with `source: justcall`, and the notes say both who set
 * the disposition in JustCall and who attached it: "JustCall disposition
 * 'Interested' set by Sehar, attached by Waleed." If the call brings nothing
 * to apply (no disposition or notes yet, or a status the lead already has),
 * one `note` row records the attachment, so the lead's timeline always shows
 * it. A disposition JustCall sends later for this call applies through the
 * webhook as usual.
 *
 * To change what attaching does (say, only note the call and leave the
 * status), change this function only.
 */
export async function applyAttachedCall(tx: Tx, person: CurrentUser, call: Call): Promise<CallLeadWork> {
  const name = displayName(person) ?? "someone";
  const work = await applyCallToLead(tx, person, call, { newlyMatched: true, attachedBy: name });
  // A claim alone (unit 2.11) doesn't say the call was attached, so it still gets its note.
  if (work.applied.length === (work.claimed ? 1 : 0)) {
    const agent = await agentLabel(tx, call);
    const number = callNumberLabel(call.contactPhone ?? call.contactNumberRaw);
    const direction = call.direction === "incoming" || call.direction === "outgoing" ? call.direction : null;
    const when = call.startedAt ? `, ${formatEasternMoment(call.startedAt)}` : "";
    const outcome = await applyLeadChangeInTx(tx, person, call.leadId!, (lead) => ({
      set: {},
      history: {
        kind: "note",
        fromStatus: lead.status,
        toStatus: lead.status,
        source: "justcall",
        note: `JustCall call ${callPreposition(direction)} ${number}${agent ? ` by ${agent}` : ""}${when}, attached by ${name}.`,
      },
    }));
    if (outcome.row) work.applied.push({ leadId: call.leadId!, outcome });
  }
  return work;
}

type Resolution = "attached" | "new_organization";

/** Inside the caller's transaction, after `readCallItem` locked the item and the call. */
async function attachLocked(
  tx: Tx,
  user: CurrentUser,
  { item, call }: CallItem,
  leadId: string,
  resolution: Resolution,
): Promise<{ applied: AppliedCallChange[]; organizationName: string }> {
  if (!isUuid(leadId)) throw new NotFoundError(LEAD_GONE);
  const [target] = await tx
    .select({ id: leads.id, assignedRepId: leads.assignedRepId, organizationName: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  // Another rep's lead is "not found", as everywhere else: a rep can't learn it exists.
  if (!target || !canViewLead(user, target.assignedRepId)) throw new NotFoundError(LEAD_GONE);

  const attached: Call = { ...call, leadId, matchStatus: "matched", resolution };
  const work = await applyAttachedCall(tx, user, attached);
  await tx
    .update(calls)
    .set({ leadId, matchStatus: "matched", resolution, ...work.set, updatedAt: new Date() })
    .where(eq(calls.id, call.id));
  await resolveItem(tx, user, item.id);
  return { applied: work.applied, organizationName: target.organizationName };
}

/** After the commit: open screens update. Saved either way; a failed publish is only logged. */
async function publishAll(db: Database, user: CurrentUser, applied: AppliedCallChange[]): Promise<LeadSummary | null> {
  let lead: LeadSummary | null = null;
  for (const { leadId, outcome } of applied) {
    try {
      lead = (await publishAppliedChange(db, user, leadId, outcome)).lead;
    } catch (error) {
      console.error(`Review: the call attached to lead ${leadId} was saved but couldn't be published live.`, error);
    }
  }
  return lead;
}

export interface AttachCallResult {
  itemId: string;
  leadId: string;
  organizationName: string;
  /** The lead as it is now, for the person's own screen (null only if publishing failed). */
  lead: LeadSummary | null;
}

/**
 * "Attach to lead" on Review: one of the candidates of a several-match call,
 * or any organization the person may see (search) for either kind. Admins, or
 * the rep who made or took the call; a rep only to their own or an unassigned
 * lead. Resolves the item.
 */
export async function attachCallToLead(itemId: string, leadId: string): Promise<AttachCallResult> {
  const user = await requireUser();
  const db = await getDb();
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new NotFoundError(GONE);
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError(LEAD_GONE);
  const done = await db.transaction(async (tx) => {
    const locked = await readCallItem(tx, user, { itemId }, { lock: true });
    return attachLocked(tx, user, locked, leadId, "attached");
  });
  const lead = await publishAll(db, user, done.applied);
  return { itemId, leadId, organizationName: done.organizationName, lead };
}

/**
 * Before "Add organization" creates anything for a call: the same checks as
 * the actions, without locks, so the form says at once if someone else got
 * there first. `attachCallToNewLeadInTx` checks again under the locks.
 */
export async function assertCallCanBeSortedOut(db: Database, user: CurrentUser, callId: string): Promise<void> {
  if (!isUuid(callId)) throw new NotFoundError(GONE);
  await readCallItem(db, user, { callId }, { lock: false });
}

/**
 * "Add organization from this call": inside `createOrganization`'s
 * transaction, after the new lead is inserted, attach the call to it exactly
 * as "Attach to lead" does and resolve its item. Throws (and so rolls the new
 * organization back) if the call was sorted out meanwhile. The caller
 * publishes the returned changes after its commit.
 */
export async function attachCallToNewLeadInTx(
  tx: Tx,
  user: CurrentUser,
  callId: string,
  leadId: string,
): Promise<AppliedCallChange[]> {
  if (!isUuid(callId)) throw new NotFoundError(GONE);
  const locked = await readCallItem(tx, user, { callId }, { lock: true });
  return (await attachLocked(tx, user, locked, leadId, "new_organization")).applied;
}

/** Publishes what `attachCallToNewLeadInTx` applied (after the caller's commit). */
export async function publishAttachedCall(db: Database, user: CurrentUser, applied: AppliedCallChange[]): Promise<LeadSummary | null> {
  return publishAll(db, user, applied);
}

// --- Wrong number --------------------------------------------------------------

/**
 * "Wrong number" on Review: the call reached the wrong person. Recorded on the
 * call (`resolution = wrong_number`; `matchStatus` stays as it was) and the
 * item resolved. No lead is touched.
 */
export async function markCallWrongNumber(itemId: string): Promise<{ itemId: string }> {
  const user = await requireUser();
  const db = await getDb();
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new NotFoundError(GONE);
  await db.transaction(async (tx) => {
    const { item, call } = await readCallItem(tx, user, { itemId }, { lock: true });
    await tx.update(calls).set({ resolution: "wrong_number", updatedAt: new Date() }).where(eq(calls.id, call.id));
    await resolveItem(tx, user, item.id);
  });
  return { itemId };
}
