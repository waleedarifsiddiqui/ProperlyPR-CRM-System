import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, leadContacts, leads, organizations, reviewItems, users, type Call } from "@/db/schema";
import { callNumberLabel, callPreposition, safeRecordingUrl } from "@/lib/call-review";
import { REVIEW_REASON_LABELS, type CallCandidateView, type CallReviewView } from "@/lib/import-types";
import { formatPhone } from "@/lib/phone";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { formatEasternMoment } from "@/lib/time";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit, type AuditActor } from "./audit";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { agentLabel, applyCallToLead, type AppliedCallChange, type CallLeadWork } from "./justcall";
import { attachScriptSheetInTx } from "./call-scripts";
import { canViewLead } from "./lead-access";
import { displayName } from "./lead-summary";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";
import { contactIdForPhone, leadHasPhone } from "./contact-store";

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

/** Event types whose `data` is the whole call (the completed events first: they name the other party). */
const CALL_EVENT_ORDER = ["call.completed", "sd.call_completed", "call.updated", "sd.call_updated"];

/**
 * Unit 2.17: the name JustCall had for the other party of a call
 * (`contact_name` in the call object the webhook stored in `rawPayload`), one
 * line of at most 200 characters, or null when it sent none. A name that is
 * only the number (JustCall's answer for an unknown caller) counts as none.
 */
export function callContactName(call: Pick<Call, "rawPayload">): string | null {
  const payload = (call.rawPayload ?? {}) as Record<string, unknown>;
  const keys = [...CALL_EVENT_ORDER, ...Object.keys(payload).filter((k) => !CALL_EVENT_ORDER.includes(k))];
  for (const key of keys) {
    const data = payload[key];
    if (!data || typeof data !== "object") continue;
    const d = data as Record<string, unknown>;
    const contact = d.contact && typeof d.contact === "object" ? (d.contact as Record<string, unknown>).name : null;
    for (const value of [d.contact_name, contact]) {
      if (typeof value !== "string") continue;
      const name = value.replace(/\s+/g, " ").trim().slice(0, 200).trim();
      if (name && !/^[+\d\s().-]+$/.test(name)) return name;
    }
  }
  return null;
}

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
      contactName: callContactName(call),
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

async function resolveItem(tx: Tx, user: CurrentUser, itemId: string, how: string): Promise<void> {
  const at = new Date();
  const [item] = await tx
    .update(reviewItems)
    .set({ resolvedAt: at, resolvedById: user.id, updatedAt: at })
    .where(eq(reviewItems.id, itemId))
    .returning({ reason: reviewItems.reason });
  // Unit 6.3 (done rule platform.md 7).
  await audit(tx, {
    actor: user,
    action: "review_item.resolved",
    target: { type: "review_item", id: itemId, label: item ? (REVIEW_REASON_LABELS[item.reason] ?? item.reason) : "Review item" },
    before: { resolvedAt: null },
    after: { resolvedAt: at },
    details: { reason: item?.reason ?? null, how },
  });
}

/** Unit 6.3: the call's own row ("Attached a call to …", "Marked a call wrong number"). */
async function auditCall(
  tx: Tx,
  actor: AuditActor,
  action: "call.attached" | "call.wrong_number",
  call: Call,
  change: { before: Record<string, unknown>; after: Record<string, unknown>; details?: Record<string, unknown> },
): Promise<void> {
  const who = call.contactPhone ? formatPhone(call.contactPhone) : "unknown number";
  await audit(tx, {
    actor,
    action,
    target: { type: "call", id: call.id, label: `Call with ${who}${call.startedAt ? `, ${formatEasternMoment(call.startedAt)}` : ""}` },
    ...change,
  });
}

// --- Attaching -----------------------------------------------------------------

/**
 * What attaching a call to a lead does to that lead. THE DEFAULT HERE IS
 * WAITING FOR THE USER TO CONFIRM (unit 2.2): attaching applies the call
 * exactly as if the webhook had matched its number to this lead
 * (`applyCallToLead` in src/server/justcall.ts, the same code): the
 * disposition sets the status (do-not-call stays sticky; unit 3.25: unless a
 * person already logged this call's outcome in the CRM, when it is only
 * noted, `personOutcomeForCall`), the call's notes go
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
export async function applyAttachedCall(
  tx: Tx,
  person: CurrentUser,
  call: Call,
  /** Unit 2.17: who attached it, in words, when the CRM did it on someone's behalf. Default: the person's name. */
  attachedByLabel?: string,
): Promise<CallLeadWork> {
  const name = attachedByLabel ?? displayName(person) ?? "someone";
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
    // Unit 3.10: which contact of the lead the call was with.
    .set({ leadId, matchStatus: "matched", resolution, contactId: await contactIdForPhone(tx, leadId, call.contactPhone), ...work.set, updatedAt: new Date() })
    .where(eq(calls.id, call.id));
  await auditCall(tx, user, "call.attached", call, {
    before: { leadId: call.leadId, matchStatus: call.matchStatus, resolution: call.resolution },
    after: { leadId, matchStatus: "matched", resolution },
    details: { organizationName: target.organizationName },
  });
  // Unit 3.11: a call-script tick sheet made on this call (same call id, else by time) goes on it too.
  await attachScriptSheetInTx(tx, attached);
  await resolveItem(tx, user, item.id, "attached");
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
    await auditCall(tx, user, "call.wrong_number", call, { before: { resolution: call.resolution }, after: { resolution: "wrong_number" } });
    await resolveItem(tx, user, item.id, "wrong number");
  });
  return { itemId };
}

// --- Unit 2.17: "Create lead from this call" and the backlog ----------------------

/**
 * Before "Create lead from this call" (src/server/lead-from-call.ts) creates
 * anything: the item by its id, with the same checks as every action and no
 * locks (the person, not sorted out yet), and only an `unmatched_call` item
 * (a call matching several organizations is attached to one of them).
 * `createOrganization` checks again under the locks when it attaches.
 */
export async function readUnmatchedCallItem(db: Database, user: CurrentUser, itemId: string): Promise<{ itemId: string; call: Call }> {
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new NotFoundError(GONE);
  const { item, call } = await readCallItem(db, user, { itemId }, { lock: false });
  if (item.reason !== "unmatched_call") {
    throw new InvalidInputError("This call matches several organizations: attach it to one of them instead.");
  }
  return { itemId: item.id, call };
}

/** How many Review items one sweep attaches at most (the next import or new lead goes on). */
export const AUTO_ATTACH_LIMIT = 2_000;

/** Why the CRM attached a call by itself, stored on the resolved item as `details.resolvedVia`. */
export type AutoAttachVia = "campaign_import" | "lead_from_call";

export interface AutoAttachResult {
  /** Calls attached to their lead (and their Review items resolved). */
  attached: number;
  /** More were waiting than one sweep takes. */
  more: boolean;
}

/** Leads outside Trash with the call's number: exactly one is a match (the webhook's rule). */
// Unit 3.10: a lead has the number when its working phone or any contact's phone is it.
const singleLeadMatch = sql`(select count(*) from ${leads} l join ${organizations} o on o.id = l.organization_id
  where (l.phone = ${calls.contactPhone} or exists (select 1 from ${leadContacts} lc where lc.lead_id = l.id and lc.phone = ${calls.contactPhone}))
  and l.deleted_at is null and o.deleted_at is null) = 1`;

/**
 * Done rule campaign-import.md 2: open "matched no lead" Review items whose
 * call's number now matches exactly one lead (outside Trash, the webhook's
 * matching rule) are attached to that lead and resolved, as "Attach to lead"
 * does (`applyAttachedCall`: the call's disposition applies, the call lands on
 * the timeline, a lead with no rep is claimed for the call's agent rep, a
 * do-not-call lead gets its `dnc_call` item). Run after a campaign import (an
 * admin; every number) and after "Create lead from this call" (`phones`: that
 * number only).
 *
 * Who: the person whose action caused it is the author of the timeline rows
 * and `resolvedById`; the rows say how ("attached by the import of Sales
 * Dialer campaign “X” by Waleed"), and the item's `details` get `resolvedVia`
 * and `resolvedNote`. No call-agent check: the call goes to the only lead
 * with its number, as the webhook would have sent it had the lead existed;
 * `applyLeadChangeInTx` still checks the person may edit that lead (a rep's
 * new lead is their own).
 *
 * Oldest call first, each in its own transaction (item, then call, then the
 * lead: the order of every call action), checked again under the locks; one
 * that fails is left on Review and the rest go on. Calls that still match no
 * lead, or several, stay on Review (rule 5).
 */
export async function attachCallsMatchingLeads(
  db: Database,
  person: CurrentUser,
  {
    via,
    attachedBy,
    after,
    phones,
    limit = AUTO_ATTACH_LIMIT,
  }: {
    via: AutoAttachVia;
    /** The timeline's "attached by …" ("the import of Sales Dialer campaign “X” by Waleed"). */
    attachedBy: string;
    /** The resolved item's "… after <this>." */
    after: string;
    phones?: string[];
    limit?: number;
  },
): Promise<AutoAttachResult> {
  if (phones && !phones.length) return { attached: 0, more: false };
  const candidates = await db
    .select({ itemId: reviewItems.id, callId: calls.id })
    .from(reviewItems)
    .innerJoin(calls, sql`${calls.id}::text = ${reviewItems.details} ->> 'callId'`)
    .where(
      and(
        eq(reviewItems.reason, "unmatched_call"),
        isNull(reviewItems.resolvedAt),
        isNull(reviewItems.leadId),
        eq(calls.matchStatus, "unmatched"),
        isNull(calls.resolution),
        isNull(calls.leadId),
        phones ? inArray(calls.contactPhone, phones) : sql`${calls.contactPhone} is not null`,
        singleLeadMatch,
      ),
    )
    .orderBy(sql`${calls.startedAt} asc nulls first`, calls.createdAt)
    .limit(limit + 1);

  let attached = 0;
  for (const candidate of candidates.slice(0, limit)) {
    try {
      const done = await db.transaction(async (tx) => {
        const [item] = await tx
          .select({ id: reviewItems.id, details: reviewItems.details, resolvedAt: reviewItems.resolvedAt })
          .from(reviewItems)
          .where(eq(reviewItems.id, candidate.itemId))
          .for("update")
          .limit(1);
        if (!item || item.resolvedAt) return null;
        const [call] = await tx.select().from(calls).where(eq(calls.id, candidate.callId)).for("update").limit(1);
        if (!call || call.matchStatus !== "unmatched" || call.resolution || call.leadId || !call.contactPhone) return null;
        const matches = await tx
          .select({ id: leads.id, organizationName: organizations.name })
          .from(leads)
          .innerJoin(organizations, eq(leads.organizationId, organizations.id))
          .where(and(leadHasPhone(call.contactPhone), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
          .limit(2);
        if (matches.length !== 1) return null;
        const [target] = matches;
        const work = await applyAttachedCall(tx, person, { ...call, leadId: target.id, matchStatus: "matched", resolution: "attached" }, attachedBy);
        await tx
          .update(calls)
          .set({
            leadId: target.id,
            matchStatus: "matched",
            resolution: "attached",
            // Unit 3.10: which contact of the lead the call was with.
            contactId: await contactIdForPhone(tx, target.id, call.contactPhone),
            ...work.set,
            updatedAt: new Date(),
          })
          .where(eq(calls.id, call.id));
        const at = new Date();
        await tx
          .update(reviewItems)
          .set({
            resolvedAt: at,
            resolvedById: person.id,
            details: {
              ...(item.details ?? {}),
              resolvedVia: via,
              resolvedLeadId: target.id,
              resolvedNote: `Attached by the CRM to “${target.organizationName}”, the only organization with this number, after ${after}.`,
            },
            updatedAt: at,
          })
          .where(eq(reviewItems.id, item.id));
        // Unit 6.3: the CRM attached it on its own, after `via` (a new lead, a phone saved).
        await auditCall(tx, person, "call.attached", call, {
          before: { leadId: null, matchStatus: call.matchStatus, resolution: null },
          after: { leadId: target.id, matchStatus: "matched", resolution: "attached" },
          details: { organizationName: target.organizationName, via, reviewItemId: item.id },
        });
        return work.applied;
      });
      if (!done) continue;
      attached++;
      await publishAll(db, person, done);
    } catch (error) {
      // Left on Review for a person; the others go on.
      console.error(`Review: a call couldn't be attached to its lead automatically (${via}).`, error instanceof Error ? error.message : error);
    }
  }
  return { attached, more: candidates.length > limit };
}
