import { and, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  calls,
  inboundCallPicks,
  leadEmails,
  leadStatusHistory,
  leads,
  organizations,
  receivedEmails,
  reviewItems,
  users,
  type Call,
} from "@/db/schema";
import {
  CALLER_LEADS_MAX,
  INBOUND_PICK_MAX_AGE_MS,
  parseInboundSince,
  type CallerLastEmail,
  type CallerLastOutcome,
  type CallerLead,
  type CallerLookup,
} from "@/lib/inbound-call";
import { CALL_MATCH_SLACK_MS } from "@/lib/call-outcome";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { normalizePhone } from "@/lib/phone";
import { requireUser, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { applyAttachedCall, attachCallToLead } from "./call-review";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { matchLeads, type CallLeadWork } from "./justcall";
import { canViewLead } from "./lead-access";
import { displayName, summaryQuery, toSummary } from "./lead-summary";
import type { Tx } from "./leads";
import { leadHasPhone, loadContacts } from "./contact-store";

/**
 * Unit 3.9 (docs/done/inbound-calls.md; docs/architecture.md, "Inbound calls
 * (unit 3.9)"): the dock's caller card, and the pick it keeps for JustCall's
 * webhook.
 *
 * - `lookUpCaller` (GET /api/dock/caller?phone=…, for the signed-in person):
 *   the leads with the number, found exactly as the webhook will match the
 *   call (`matchLeads`, src/server/justcall.ts: `leads.phone` as ten digits,
 *   Trash left out). Every lead shows its organization, person, rep, status
 *   and do-not-call mark; the rest (last outcome, open step, last email) and
 *   the link only for a lead the person may open (`canViewLead`).
 * - `pickInboundLead` (a Server Action): several leads have the number and
 *   the rep picks which the call is about. Stored in `inbound_call_picks`
 *   (one per person and number), because the call's own row only exists once
 *   the webhook arrives. Only a lead that has the number and that the
 *   person may open. If the webhook already stored the call (the rep picked
 *   after hanging up), the pick attaches it at once through Review's
 *   "Attach to lead".
 * - `attachPickedInboundCallInTx` (the webhook's several-matches path): an
 *   answered incoming call whose agent picked one of the leads for that
 *   number during the call (at most `INBOUND_PICK_MAX_AGE_MS` ago) is attached to it exactly as
 *   Review's "Attach to lead" (unit 2.2, `applyAttachedCall`) would, as the
 *   agent, with `resolution = attached` and no Review item.
 *
 * Read only apart from the pick. Nothing here calls, texts, emails or
 * exports anyone: answering a do-not-call lead's call is allowed (they called
 * us), and the webhook's do-not-call note and `dnc_call` Review item are
 * written as before, by `applyCallToLead`.
 */

type Reader = Database | Tx;

export async function lookUpCaller(rawPhone: unknown, rawSid: unknown = null): Promise<CallerLookup> {
  const user = await requireUser();
  const checkedAt = new Date().toISOString();
  const phone = typeof rawPhone === "string" && rawPhone.length <= 40 ? normalizePhone(rawPhone) : null;
  if (!phone) return { phone: null, leads: [], total: 0, pickedLeadId: null, checkedAt };

  const db = await getDb();
  const match = await matchLeads(db, phone);
  const ids = match.ids.slice(0, CALLER_LEADS_MAX);
  if (!ids.length) return { phone, leads: [], total: 0, pickedLeadId: null, checkedAt };

  const rows = await summaryQuery(db).where(inArray(leads.id, ids));
  const byId = new Map(rows.map((row) => [row.id, toSummary(row)]));
  const summaries = ids.map((id) => byId.get(id)).filter((s): s is LeadSummary => s !== undefined);
  const list = await Promise.all(summaries.map((summary) => callerLead(db, user, summary, phone)));

  // The person's pick for this same call (the dialer's call id): a pick made on an earlier call from the number isn't shown.
  const sid = callSidOf(rawSid);
  const [pick] = sid
    ? await db
        .select({ leadId: inboundCallPicks.leadId })
        .from(inboundCallPicks)
        .where(
          and(
            eq(inboundCallPicks.userId, user.id),
            eq(inboundCallPicks.phone, phone),
            eq(inboundCallPicks.callSid, sid),
            gte(inboundCallPicks.pickedAt, new Date(Date.now() - INBOUND_PICK_MAX_AGE_MS)),
          ),
        )
        .limit(1)
    : [];
  const picked = pick ? list.find((l) => l.leadId === pick.leadId && l.canOpen) : undefined;
  return { phone, leads: list, total: match.total, pickedLeadId: picked?.leadId ?? null, checkedAt };
}

async function callerLead(db: Reader, viewer: CurrentUser, summary: LeadSummary, phone: string): Promise<CallerLead> {
  const canOpen = canViewLead(viewer, summary.assignedRepId);
  // Unit 3.10 (several-contacts.md 7): the person is the contact whose number is calling (the primary otherwise).
  const caller = (await loadContacts(db, summary.id)).find((c) => c.phone === phone);
  const base = {
    leadId: summary.id,
    organizationId: summary.organizationId,
    organizationName: summary.organizationName,
    personName: caller?.name?.trim() || summary.personName,
    repName: summary.assignedRepName,
    status: summary.status,
    doNotCall: summary.doNotCall,
    canOpen,
  };
  if (!canOpen || !summary.obligation) return { ...base, details: null };
  const [lastOutcome, lastEmail] = await Promise.all([loadLastOutcome(db, summary.id), loadLastEmail(db, summary.id)]);
  return {
    ...base,
    details: { lastOutcome, obligation: summary.obligation, assignedRepId: summary.assignedRepId, lastEmail },
  };
}

/** The newest `status_change` row that logged an outcome; else the newest call's JustCall disposition. */
async function loadLastOutcome(db: Reader, leadId: string): Promise<CallerLastOutcome | null> {
  const [row] = await db
    .select({
      status: leadStatusHistory.toStatus,
      at: leadStatusHistory.createdAt,
      source: leadStatusHistory.source,
      actorLabel: leadStatusHistory.actorLabel,
      name: users.name,
      email: users.email,
    })
    .from(leadStatusHistory)
    .leftJoin(users, eq(leadStatusHistory.changedById, users.id))
    .where(
      and(
        eq(leadStatusHistory.leadId, leadId),
        eq(leadStatusHistory.kind, "status_change"),
        eq(leadStatusHistory.logsOutcome, true),
      ),
    )
    .orderBy(desc(leadStatusHistory.createdAt))
    .limit(1);
  if (row) {
    const by = row.email
      ? displayName({ name: row.name, email: row.email })
      : row.source === "justcall"
        ? "JustCall"
        : (row.actorLabel ?? null);
    return { kind: "status", status: row.status, at: row.at.toISOString(), by };
  }
  const callAt = sql<Date | string>`coalesce(${calls.startedAt}, ${calls.createdAt})`;
  const [call] = await db
    .select({ disposition: calls.disposition, at: callAt })
    .from(calls)
    .where(and(eq(calls.leadId, leadId), isNotNull(calls.disposition)))
    .orderBy(desc(callAt), desc(calls.id))
    .limit(1);
  return call?.disposition ? { kind: "disposition", disposition: call.disposition, at: new Date(call.at).toISOString() } : null;
}

/**
 * The newest email with the lead the CRM holds: sent from the CRM
 * (`lead_emails`) or received in the shared mailbox and matched to the lead
 * (`received_emails`). Instantly campaign emails are left out: who may read
 * those follows the campaign's reps (unit 2.8). Texts: none yet (3.8).
 */
async function loadLastEmail(db: Reader, leadId: string): Promise<CallerLastEmail | null> {
  const [[sent], [received]] = await Promise.all([
    db
      .select({ subject: leadEmails.subject, at: leadEmails.sentAt })
      .from(leadEmails)
      .where(eq(leadEmails.leadId, leadId))
      .orderBy(desc(leadEmails.sentAt))
      .limit(1),
    db
      .select({ subject: receivedEmails.subject, at: receivedEmails.receivedAt })
      .from(receivedEmails)
      .where(eq(receivedEmails.leadId, leadId))
      .orderBy(desc(receivedEmails.receivedAt))
      .limit(1),
  ]);
  const newest = !received || (sent && sent.at >= received.at) ? (sent ? { ...sent, direction: "sent" as const } : null) : { ...received, direction: "received" as const };
  return newest ? { direction: newest.direction, subject: newest.subject, at: newest.at.toISOString() } : null;
}

export interface InboundPick {
  leadId: string;
  organizationName: string;
  /** JustCall's webhook had already stored the call (on Review, several leads): it is now attached to this lead. */
  attachedNow: boolean;
}

/**
 * The rep picks which lead an incoming call is about (rule 3). The lead must
 * have the number (outside Trash, as the webhook matches) and be one the
 * person may open; anything else is "not found", as everywhere, so another
 * rep's lead can't be picked (attaching runs as the person). A new pick for
 * the same number replaces the person's last one.
 *
 * If JustCall's "call completed" already arrived before the pick (the rep
 * picks after hanging up), the webhook has stored the call with a
 * `multi_match_call` Review item. Then the pick also attaches that call at
 * once, through Review's own "Attach to lead" (`attachCallToLead`: the
 * person must be the call's agent or an admin; it locks the item and the
 * call, applies the call, sets `resolution = attached` and resolves the
 * item). The call is this one: the person's own answered incoming call from
 * the number, still unsorted, with the dialer's call id (`callSid`), or else
 * first stored after `since` (the server's clock when the card looked the
 * number up while it rang; `parseInboundSince`). Newest first; at most one.
 */
export async function pickInboundLead(
  rawPhone: unknown,
  leadId: unknown,
  { callSid = null, since = null }: { callSid?: unknown; since?: unknown } = {},
): Promise<InboundPick> {
  const user = await requireUser();
  const phone = typeof rawPhone === "string" && rawPhone.length <= 40 ? normalizePhone(rawPhone) : null;
  if (!phone) throw new InvalidInputError("That number isn't a US number the CRM stores, so no lead can be picked for it.");
  const gone = "That organization no longer has this number, or isn't yours to open.";
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError(gone);
  const db = await getDb();
  const [lead] = await db
    .select({ id: leads.id, assignedRepId: leads.assignedRepId, organizationName: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), leadHasPhone(phone), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (!lead || !canViewLead(user, lead.assignedRepId)) throw new NotFoundError(gone);
  const now = new Date();
  const sid = callSidOf(callSid);
  await db.transaction(async (tx) => {
    await tx
      .insert(inboundCallPicks)
      .values({ phone, leadId: lead.id, userId: user.id, pickedAt: now, callSid: sid })
      .onConflictDoUpdate({
        target: [inboundCallPicks.userId, inboundCallPicks.phone],
        set: { leadId: lead.id, pickedAt: now, callSid: sid, updatedAt: now },
      });
    // Unit 6.3 (done rule platform.md 7): which lead the person said an incoming call is about.
    await audit(tx, {
      actor: user,
      action: "call.inbound_lead_picked",
      target: { type: "lead", id: lead.id, label: lead.organizationName },
      details: { phone, callSid: sid },
    });
  });
  const attachedNow = await attachStoredCall(db, user, phone, lead.id, {
    callSid: sid,
    since: typeof since === "string" ? parseInboundSince(since, now) : null,
  });
  return { leadId: lead.id, organizationName: lead.organizationName, attachedNow };
}

/** Longest call id taken from the browser (JustCall's are ~34 characters). */
const CALL_SID_MAX = 200;

function callSidOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= CALL_SID_MAX ? value.trim() : null;
}

/** `pickInboundLead`'s late case: the call the webhook already put on Review, attached now. */
async function attachStoredCall(
  db: Database,
  user: CurrentUser,
  phone: string,
  leadId: string,
  { callSid, since }: { callSid: string | null; since: Date | null },
): Promise<boolean> {
  const bySid = callSid ? eq(calls.callSid, callSid) : undefined;
  const bySince = since ? gte(calls.createdAt, since) : undefined;
  if (!bySid && !bySince) return false;
  const [item] = await db
    .select({ itemId: reviewItems.id })
    .from(calls)
    .innerJoin(reviewItems, sql`${reviewItems.details} ->> 'callId' = ${calls.id}::text`)
    .where(
      and(
        eq(calls.contactPhone, phone),
        eq(calls.agentUserId, user.id),
        eq(calls.direction, "incoming"),
        eq(calls.missed, false),
        eq(calls.matchStatus, "multiple"),
        isNull(calls.leadId),
        isNull(calls.resolution),
        gte(calls.createdAt, new Date(Date.now() - INBOUND_PICK_MAX_AGE_MS)),
        bySid && bySince ? or(bySid, bySince) : (bySid ?? bySince),
        eq(reviewItems.reason, "multi_match_call"),
        isNull(reviewItems.resolvedAt),
      ),
    )
    .orderBy(desc(calls.createdAt))
    .limit(1);
  if (!item) return false;
  try {
    await attachCallToLead(item.itemId, leadId);
    return true;
  } catch (error) {
    // Sorted out meanwhile (someone on Review got there first): the pick stands, nothing else changes.
    if (error instanceof ConflictError || error instanceof NotFoundError || error instanceof ForbiddenError) return false;
    throw error;
  }
}

/**
 * The webhook's several-matches path (src/server/justcall.ts,
 * `applyCallEvent`, inside its transaction after the call's row lock): if
 * this answered incoming call's agent (a CRM user, approved) picked a lead
 * for its number during this call (at or after JustCall's start time, less
 * `CALL_MATCH_SLACK_MS` for the two clocks, so a pick made on an earlier call
 * from the number doesn't count) and at most `INBOUND_PICK_MAX_AGE_MS` ago, and that lead still
 * has the number, is outside Trash and is theirs to open, the call is
 * applied to it exactly as Review's "Attach to lead" would (`applyAttachedCall`:
 * the disposition, the notes, "attached by …", the do-not-call note and
 * `dnc_call` item, the unit 2.11 claim), authored by the agent. The caller
 * sets `leadId`, `matchStatus = matched`, `resolution = attached` and
 * `work.set` on the call, and adds no Review item. Null otherwise: the call
 * gets today's `multi_match_call` item.
 */
export async function attachPickedInboundCallInTx(
  tx: Tx,
  call: Call,
): Promise<{ leadId: string; picker: CurrentUser; work: CallLeadWork } | null> {
  if (call.direction !== "incoming" || call.missed || !call.agentUserId || !call.contactPhone) return null;
  const oldest = Date.now() - INBOUND_PICK_MAX_AGE_MS;
  const fromCallStart = call.startedAt ? call.startedAt.getTime() - CALL_MATCH_SLACK_MS : oldest;
  const [pick] = await tx
    .select({ leadId: inboundCallPicks.leadId })
    .from(inboundCallPicks)
    .where(
      and(
        eq(inboundCallPicks.userId, call.agentUserId),
        eq(inboundCallPicks.phone, call.contactPhone),
        gte(inboundCallPicks.pickedAt, new Date(Math.max(oldest, fromCallStart))),
      ),
    )
    .limit(1);
  if (!pick) return null;
  const [picker] = await tx
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      image: users.image,
      role: users.role,
      status: users.status,
      canAssignReps: users.canAssignReps,
    })
    .from(users)
    .where(and(eq(users.id, call.agentUserId), eq(users.status, "approved")))
    .limit(1);
  if (!picker) return null;
  const [lead] = await tx
    .select({ id: leads.id, assignedRepId: leads.assignedRepId })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(eq(leads.id, pick.leadId), leadHasPhone(call.contactPhone), isNull(leads.deletedAt), isNull(organizations.deletedAt)),
    )
    .limit(1);
  if (!lead || !canViewLead(picker, lead.assignedRepId)) return null;

  const name = displayName(picker) ?? "the agent";
  const work = await applyAttachedCall(
    tx,
    picker,
    { ...call, leadId: lead.id, matchStatus: "matched", resolution: "attached" },
    `${name} (picked on the caller card during the call)`,
  );
  return { leadId: lead.id, picker, work };
}
