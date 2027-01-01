import { and, asc, count, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, leadStatusHistory, leadTracks, leads, organizations, reviewItems, users } from "@/db/schema";
import { dispositionText, CALL_MATCH_SLACK_MS } from "@/lib/call-outcome";
import { now as clockNow } from "@/lib/clock";
import {
  CLOSE_REASON_MAX,
  CLOSE_REASON_MIN,
  CLOSE_STATUSES,
  DECISION_NOTE_MAX,
  DECISION_PAGE_SIZE,
  DECISION_REASON_LABELS,
  DECISION_REASONS,
  emptyReasonCounts,
  isDecisionReason,
  NURTURE_POLICY,
  OUTCOME_UNKNOWN,
  SCHEDULE_CHANNELS,
  type AttemptSource,
  type CloseStatus,
  type DecisionCounts,
  type DecisionListPage,
  type DecisionNotice,
  type DecisionOwner,
  type DecisionOwnerTotals,
  type DecisionQuery,
  type DecisionReason,
  type DecisionResult,
  type DecisionRow,
  type ScheduleChannel,
} from "@/lib/decision-list";
import { TRACK_LABELS, type TrackKind } from "@/lib/follow-up";
import { REVIEW_REASON_LABELS as REVIEW_ITEM_LABELS, type ReviewReason as ReviewItemReason } from "@/lib/import-types";
import { isUuid, type LeadQuery } from "@/lib/lead-query";
import { leadZone } from "@/lib/lead-zone";
import { LEAD_STATE_LABELS, isLeadState } from "@/lib/obligation";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { formatEastern, formatEasternInSentence, parseEasternInput, type ParsedTask } from "@/lib/tasks";
import { easternDate, easternInstant, formatLongDate } from "@/lib/time";
import { requireUser, type CurrentUser } from "./auth";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { canAssignReps, canEditLead, canViewLead } from "./lead-access";
import { changeLeadStatusReporting, displayName, filtersFor, visibleTo, type Tx } from "./leads";
import { decisionReasonSql, decisionReasonWhere, needsDecisionWhere } from "./decision-reason";
import { obligationColumns, obligationOwnerJoin, obligationOwners, obligationTask, obligationTaskJoin } from "./obligation";
import { createTaskInTx, publishTaskChange } from "./tasks";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2): "Leads needing a
 * decision". The server half of src/lib/decision-list.ts.
 *
 *  - The reason (`decisionReasonSql`, src/server/decision-reason.ts) is read
 *    from the shared obligation rule; the Organizations list's `?reason=`
 *    filter and the counted groups read the same expression, so the
 *    Overview's number, the groups and the list always agree.
 *  - `listDecisions`: the working list (`/organizations/decisions`): for
 *    each lead the reason in full, owner, last attempt (time, outcome, where
 *    it is recorded, "Outcome unknown" without evidence), when the owner got
 *    it, earlier promises and restrictions; counts by reason; for admins the
 *    read-only totals by owner and reason.
 *  - The decisions: `scheduleDecision` (one task, the agreed action only),
 *    `closeDecision` (the existing outcome rules via `changeLeadStatusReporting`)
 *    and `recoverStep` (an unambiguous stored step restored with its
 *    original deadline). Assigning reuses `assignRep`. Each re-reads the
 *    lead's obligation under the lead's row lock at save: a lead that gained
 *    an email request, a callback, a meeting or a contact stop meanwhile is
 *    refused with what it owes now and whose it is, so the active obligation
 *    wins and no competing cold task is made. Each carries a request key
 *    (the draft's id): a retry, a double click or a replay writes nothing
 *    more (`lead_status_history.request_key`, unique per lead).
 *
 * Nothing here runs on its own: no job, no bulk scheduling, no dialing, no
 * status change without a person's explicit decision on one lead.
 */

// --- SQL helpers --------------------------------------------------------------------

/** The last recorded attempt on the lead (the same evidence the obligation's "recorded attempt" reads). */
function lastContactSql(): SQL<Date | null> {
  return sql<Date | null>`greatest(
    (select max(coalesce(dl_c.started_at, dl_c.created_at)) from calls dl_c where dl_c.lead_id = ${leads.id}),
    (select max(dl_h.created_at) from lead_status_history dl_h where dl_h.lead_id = ${leads.id}
      and (dl_h.kind = 'justcall_call' or (dl_h.kind = 'status_change' and (dl_h.logs_outcome or dl_h.to_status <> 'new')))),
    (select max(coalesce(dl_t.last_attempt_at, dl_t.created_at)) from lead_tracks dl_t where dl_t.lead_id = ${leads.id})
  )`;
}

/** When the current owner was given the lead (the latest "assignment" row). */
function assignedAtSql(): SQL<Date | null> {
  return sql<Date | null>`(case when ${leads.assignedRepId} is null then null else
    (select max(dl_a.created_at) from lead_status_history dl_a where dl_a.lead_id = ${leads.id} and dl_a.kind = 'assignment') end)`;
}

const asDate = (value: unknown): Date | null => (value == null ? null : new Date(value as string));

// --- Owner scope ----------------------------------------------------------------------

interface Scope {
  owner: DecisionOwner;
  where: SQL | undefined;
  label: string;
}

async function ownerScope(db: Database, user: CurrentUser, asked: DecisionOwner | null): Promise<Scope> {
  // A rep's list is their own leads: whatever the URL asks (the server decides, never the screen).
  if (user.role !== "admin") return { owner: "me", where: eq(leads.assignedRepId, user.id), label: "Your leads" };
  const owner = asked ?? "all";
  if (owner === "all") return { owner, where: undefined, label: "Everyone" };
  if (owner === "me") return { owner, where: eq(leads.assignedRepId, user.id), label: "Your leads" };
  if (owner === "unassigned") return { owner, where: isNull(leads.assignedRepId), label: "Unassigned" };
  if (!isUuid(owner)) return { owner: "all", where: undefined, label: "Everyone" };
  const [rep] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, owner)).limit(1);
  return { owner, where: eq(leads.assignedRepId, owner), label: rep ? `${displayName(rep) ?? rep.email}'s leads` : "That person's leads" };
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function searchWhere(q: string): SQL | undefined {
  if (!q) return undefined;
  const pattern = `%${escapeLike(q)}%`;
  return or(ilike(organizations.name, pattern), ilike(leads.personName, pattern), ilike(leads.workingEmail, pattern));
}

function baseFrom(db: Database | Tx) {
  return {
    select<T extends Record<string, unknown>>(fields: T) {
      return db
        .select(fields as never)
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        .leftJoin(obligationTask, obligationTaskJoin);
    },
  };
}

async function countsByReason(db: Database, where: SQL | undefined, at: Date): Promise<DecisionCounts> {
  const reason = decisionReasonSql(at);
  const rows = (await baseFrom(db)
    .select({ reason, n: count() })
    .where(and(where, needsDecisionWhere(at)))
    // By position: the reason's SQL carries bound parameters, so Postgres wouldn't match a repeated copy of it.
    .groupBy(sql`1`)) as unknown as { reason: string | null; n: number }[];
  const byReason = emptyReasonCounts();
  let total = 0;
  for (const row of rows) {
    const key: DecisionReason = isDecisionReason(row.reason) ? row.reason : "unknown";
    byReason[key] += Number(row.n);
    total += Number(row.n);
  }
  return { total, byReason };
}

async function ownerTotals(db: Database, where: SQL | undefined, at: Date): Promise<DecisionOwnerTotals[]> {
  const reason = decisionReasonSql(at);
  const rows = (await baseFrom(db)
    .select({ ownerId: leads.assignedRepId, name: users.name, email: users.email, reason, n: count() })
    .where(and(where, needsDecisionWhere(at)))
    .groupBy(sql`1, 2, 3, 4`)) as unknown as {
    ownerId: string | null;
    name: string | null;
    email: string | null;
    reason: string | null;
    n: number;
  }[];
  const byOwner = new Map<string, DecisionOwnerTotals>();
  for (const row of rows) {
    const key = row.ownerId ?? "unassigned";
    let entry = byOwner.get(key);
    if (!entry) {
      entry = {
        ownerId: row.ownerId,
        ownerName: row.ownerId ? (displayName({ name: row.name, email: row.email ?? "" }) ?? row.email ?? "Unknown") : "Unassigned",
        total: 0,
        byReason: emptyReasonCounts(),
      };
      byOwner.set(key, entry);
    }
    const r: DecisionReason = isDecisionReason(row.reason) ? row.reason : "unknown";
    entry.byReason[r] += Number(row.n);
    entry.total += Number(row.n);
  }
  // People by name, unassigned last.
  return [...byOwner.values()].sort((a, b) => (a.ownerId === null ? 1 : b.ownerId === null ? -1 : a.ownerName.localeCompare(b.ownerName)));
}

// --- Attempts --------------------------------------------------------------------------

export interface AttemptEvent {
  at: Date;
  source: AttemptSource;
  outcome: string | null;
}

export interface AttemptSummary {
  lastContactAt: Date | null;
  lastOutcome: string;
  lastSource: AttemptSource | null;
  sameAttemptRecords: number;
  attempts: number;
}

/**
 * The last attempt from every record of one (a JustCall call, a call started
 * from the CRM, a logged outcome, a status change, a follow-up track).
 * Records within two minutes of each other are one interaction (a call the
 * CRM started and JustCall's record of it, or a duplicate JustCall event),
 * counted once; its outcome is any of them that has one, else "Outcome
 * unknown". Pure, for tests.
 */
export function summariseAttempts(events: readonly AttemptEvent[]): AttemptSummary {
  const sorted = [...events].sort((a, b) => b.at.getTime() - a.at.getTime());
  if (!sorted.length) return { lastContactAt: null, lastOutcome: OUTCOME_UNKNOWN, lastSource: null, sameAttemptRecords: 0, attempts: 0 };
  const clusters: AttemptEvent[][] = [];
  for (const event of sorted) {
    const current = clusters.at(-1);
    if (current && current.at(-1)!.at.getTime() - event.at.getTime() <= CALL_MATCH_SLACK_MS) current.push(event);
    else clusters.push([event]);
  }
  const latest = clusters[0];
  const outcome = latest.find((e) => e.outcome)?.outcome ?? null;
  return {
    lastContactAt: latest[0].at,
    lastOutcome: outcome ?? OUTCOME_UNKNOWN,
    lastSource: latest[0].source,
    sameAttemptRecords: latest.length - 1,
    attempts: clusters.length,
  };
}

// --- The list ---------------------------------------------------------------------------

interface ListRowRaw {
  leadId: string;
  organizationName: string;
  mailingAddress: string | null;
  personName: string | null;
  phone: string | null;
  status: LeadStatus;
  reason: string | null;
  assignedRepId: string | null;
  repName: string | null;
  repEmail: string | null;
  lastContactAt: Date | null;
  assignedAt: Date | null;
  workingEmail: string | null;
  doNotEmail: boolean;
  doNotEmailReason: string | null;
  emailAllowed: "yes" | "no" | "unknown";
  doNotCall: boolean;
  agreedTime: Date | null;
  nextStep: string | null;
  dueDate: string | null;
}

function rowFields(at: Date) {
  return {
    leadId: leads.id,
    organizationName: organizations.name,
    mailingAddress: organizations.mailingAddress,
    personName: leads.personName,
    phone: leads.phone,
    status: leads.status,
    reason: decisionReasonSql(at),
    assignedRepId: leads.assignedRepId,
    repName: users.name,
    repEmail: users.email,
    lastContactAt: lastContactSql().mapWith(asDate),
    assignedAt: assignedAtSql().mapWith(asDate),
    workingEmail: leads.workingEmail,
    doNotEmail: leads.doNotEmail,
    doNotEmailReason: leads.doNotEmailReason,
    emailAllowed: leads.emailAllowed,
    doNotCall: leads.doNotCall,
    agreedTime: leads.agreedTime,
    nextStep: leads.nextStep,
    dueDate: leads.dueDate,
  };
}

function orderFor(query: DecisionQuery): SQL[] {
  const dir = query.dir === "desc" ? sql.raw("desc") : sql.raw("asc");
  const primary: Record<DecisionQuery["sort"], SQL> = {
    last_contact: sql`${lastContactSql()} ${dir} nulls last`,
    organization: sql`${organizations.name} ${dir}`,
    assigned: sql`${assignedAtSql()} ${dir} nulls last`,
  };
  return [primary[query.sort], asc(organizations.name), asc(leads.id)];
}

/** The details for a page of rows: attempts, the nurture decision, tracks, the open Review item. */
async function loadDetails(db: Database, raws: ListRowRaw[], at: Date): Promise<DecisionRow[]> {
  const ids = raws.map((r) => r.leadId);
  if (!ids.length) return [];
  const actors = users;
  const [callRows, historyRows, trackRows, itemRows] = await Promise.all([
    db
      .select({ leadId: calls.leadId, source: calls.source, startedAt: calls.startedAt, createdAt: calls.createdAt, disposition: calls.disposition })
      .from(calls)
      .where(inArray(calls.leadId, ids)),
    db
      .select({
        leadId: leadStatusHistory.leadId,
        kind: leadStatusHistory.kind,
        toStatus: leadStatusHistory.toStatus,
        source: leadStatusHistory.source,
        logsOutcome: leadStatusHistory.logsOutcome,
        createdAt: leadStatusHistory.createdAt,
        actorName: actors.name,
        actorEmail: actors.email,
        actorLabel: leadStatusHistory.actorLabel,
      })
      .from(leadStatusHistory)
      .leftJoin(actors, eq(actors.id, leadStatusHistory.changedById))
      .where(and(inArray(leadStatusHistory.leadId, ids), inArray(leadStatusHistory.kind, ["justcall_call", "status_change"]))),
    db
      .select({
        leadId: leadTracks.leadId,
        kind: leadTracks.kind,
        status: leadTracks.status,
        createdAt: leadTracks.createdAt,
        lastAttemptAt: leadTracks.lastAttemptAt,
        endedAt: leadTracks.endedAt,
        endReason: leadTracks.endReason,
      })
      .from(leadTracks)
      .where(inArray(leadTracks.leadId, ids)),
    db
      .select({ id: reviewItems.id, leadId: reviewItems.leadId, reason: reviewItems.reason, createdAt: reviewItems.createdAt })
      .from(reviewItems)
      .where(and(inArray(reviewItems.leadId, ids), isNull(reviewItems.resolvedAt), ne(reviewItems.reason, "dnc_phone")))
      .orderBy(asc(reviewItems.createdAt), asc(reviewItems.id)),
  ]);

  const today = easternDate(at);
  return raws.map((raw) => {
    const events: AttemptEvent[] = [];
    for (const c of callRows) {
      if (c.leadId !== raw.leadId) continue;
      events.push({
        at: c.startedAt ?? c.createdAt,
        source: c.source === "sales_dialer" ? "sales_dialer_call" : "justcall_call",
        outcome: c.disposition?.trim() ? dispositionText(c.disposition) : null,
      });
    }
    let nurtureDecision: DecisionNotice | null = null;
    let nurtureAt = 0;
    for (const h of historyRows) {
      if (h.leadId !== raw.leadId) continue;
      if (h.kind === "justcall_call") {
        events.push({ at: h.createdAt, source: "crm_call", outcome: null });
        continue;
      }
      if (h.logsOutcome) {
        events.push({ at: h.createdAt, source: h.source === "justcall" ? "justcall_outcome" : "logged_outcome", outcome: statusLabel(h.toStatus) });
      } else if (h.toStatus !== "new") {
        events.push({ at: h.createdAt, source: "status_change", outcome: statusLabel(h.toStatus) });
      }
      if ((h.toStatus === "not_interested" || h.toStatus === "nurture") && h.createdAt.getTime() >= nurtureAt) {
        nurtureAt = h.createdAt.getTime();
        const by = h.actorName?.trim() || h.actorEmail?.split("@")[0] || h.actorLabel || (h.source === "import" ? "the import" : h.source === "justcall" ? "JustCall" : null);
        nurtureDecision = { kind: "promise", text: `Nurture decision: ${statusLabel(h.toStatus)}, ${formatEastern(h.createdAt)}${by ? ` by ${by}` : ""}.` };
      }
    }
    const tracks = trackRows.filter((t) => t.leadId === raw.leadId);
    for (const t of tracks) events.push({ at: t.lastAttemptAt ?? t.createdAt, source: "follow_up_track", outcome: null });
    const attempts = summariseAttempts(events);

    const notices: DecisionNotice[] = [];
    const reason: DecisionReason = isDecisionReason(raw.reason) ? raw.reason : "unknown";
    if (raw.agreedTime) {
      notices.push({
        kind: "promise",
        text: `Agreed time ${formatEastern(raw.agreedTime)}${raw.agreedTime.getTime() < at.getTime() ? " has passed" : ""}; no task is open for it, and nothing says it happened.`,
      });
    }
    if (raw.nextStep?.trim() && raw.dueDate && raw.dueDate < today) {
      notices.push({ kind: "promise", text: `Stored step “${raw.nextStep.trim()}” was due ${formatLongDate(raw.dueDate)}.` });
    }
    const ended = tracks.filter((t) => t.endedAt).sort((a, b) => b.endedAt!.getTime() - a.endedAt!.getTime())[0];
    if (ended) {
      const label = TRACK_LABELS[ended.kind as TrackKind] ?? ended.kind;
      notices.push({ kind: "promise", text: `${label} follow-up ${ended.status} ${formatEastern(ended.endedAt!)}${ended.endReason ? `: ${ended.endReason}` : "."}` });
    }
    if (reason === "nurture") {
      if (nurtureDecision) notices.push(nurtureDecision);
      notices.push({ kind: "promise", text: NURTURE_POLICY });
    }
    if (raw.doNotEmail) notices.push({ kind: "restriction", text: `Do not email${raw.doNotEmailReason ? ` (${raw.doNotEmailReason})` : ""}.` });
    if (raw.emailAllowed === "no") notices.push({ kind: "restriction", text: "Email allowed: No." });
    if (!raw.workingEmail?.trim()) notices.push({ kind: "restriction", text: "No working email." });
    if (!raw.phone) notices.push({ kind: "restriction", text: "No usable phone number." });

    const item = itemRows.find((i) => i.leadId === raw.leadId) ?? null;
    const zone = leadZone({ mailingAddress: raw.mailingAddress, phone: raw.phone });
    return {
      leadId: raw.leadId,
      organizationName: raw.organizationName,
      personName: raw.personName,
      phone: raw.phone,
      status: raw.status,
      reason,
      ownerId: raw.assignedRepId,
      ownerName: raw.assignedRepId ? (displayName({ name: raw.repName, email: raw.repEmail ?? "" }) ?? raw.repEmail) : null,
      lastContactAt: attempts.lastContactAt?.toISOString() ?? raw.lastContactAt?.toISOString() ?? null,
      lastOutcome: attempts.lastOutcome,
      lastSource: attempts.lastSource,
      sameAttemptRecords: attempts.sameAttemptRecords,
      attempts: attempts.attempts,
      assignedAt: raw.assignedAt?.toISOString() ?? null,
      notices,
      zone,
      reviewItem: item ? { id: item.id, reason: item.reason, label: REVIEW_ITEM_LABELS[item.reason as ReviewItemReason] ?? item.reason } : null,
      recoverable: reason === "stale_step" && raw.nextStep?.trim() && raw.dueDate ? { title: raw.nextStep.trim(), dueDate: raw.dueDate } : null,
      emailAllowed: Boolean(raw.workingEmail?.trim()) && !raw.doNotEmail && raw.emailAllowed !== "no",
      callable: Boolean(raw.phone) && !raw.doNotCall,
    };
  });
}

/** The working list: a page of leads needing a decision, for the signed-in person's scope. */
export async function listDecisions(query: DecisionQuery, { at = clockNow() }: { at?: Date } = {}): Promise<DecisionListPage> {
  const user = await requireUser();
  const db = await getDb();
  return loadDecisions(db, user, query, at);
}

export async function loadDecisions(db: Database, user: CurrentUser, query: DecisionQuery, at: Date): Promise<DecisionListPage> {
  const scope = await ownerScope(db, user, query.owner);
  const admin = user.role === "admin";
  const scoped = and(visibleTo(user), scope.where, searchWhere(query.q));
  const where = and(scoped, needsDecisionWhere(at), query.reason ? decisionReasonWhere(query.reason, at) : undefined);
  const [counts, owners, [{ n: total }]] = await Promise.all([
    countsByReason(db, scoped, at),
    admin ? ownerTotals(db, visibleTo(user), at) : Promise.resolve(null),
    baseFrom(db).select({ n: count() }).where(where) as unknown as Promise<{ n: number }[]>,
  ]);
  const lastPage = Math.max(1, Math.ceil(Number(total) / DECISION_PAGE_SIZE));
  const page = Math.min(query.page, lastPage);
  const raws = (await baseFrom(db)
    .select(rowFields(at))
    .where(where)
    .orderBy(...orderFor(query))
    .limit(DECISION_PAGE_SIZE + 1)
    .offset((page - 1) * DECISION_PAGE_SIZE)) as unknown as ListRowRaw[];
  const nextPageFirstId = raws.length > DECISION_PAGE_SIZE ? raws[DECISION_PAGE_SIZE].leadId : null;
  const rows = await loadDetails(db, raws.slice(0, DECISION_PAGE_SIZE), at);
  const team = canAssignReps(user)
    ? (
        await db
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(eq(users.status, "approved"))
          .orderBy(asc(users.name), asc(users.email))
          .limit(200)
      ).map((u) => ({ id: u.id, name: displayName(u) ?? u.email }))
    : [];
  return {
    rows,
    total: Number(total),
    page,
    pageSize: DECISION_PAGE_SIZE,
    nextPageFirstId,
    counts,
    owners,
    owner: scope.owner,
    ownerLabel: scope.label,
    canChooseOwner: admin,
    canAssign: canAssignReps(user),
    now: at.toISOString(),
    team,
  };
}

/** Today's "My leads needing a decision": the person's own counts by reason (an admin's Everyone view: the team's). */
export async function getDecisionSummary({ everyone = false, at = clockNow() }: { everyone?: boolean; at?: Date } = {}): Promise<{
  owner: DecisionOwner;
  counts: DecisionCounts;
}> {
  const user = await requireUser();
  const db = await getDb();
  const owner: DecisionOwner = everyone && user.role === "admin" ? "all" : "me";
  const scope = await ownerScope(db, user, owner);
  return { owner: scope.owner, counts: await countsByReason(db, and(visibleTo(user), scope.where), at) };
}

/**
 * The Organizations list's counted groups (`?next=none` or `?reason=`): the
 * list's own filters (visibility included), by reason, whatever the reason
 * filter says, so each group's number is what choosing it lists.
 */
export async function countDecisionReasons(query: LeadQuery, { at = new Date() }: { at?: Date } = {}): Promise<DecisionCounts> {
  const user = await requireUser();
  const db = await getDb();
  return countsByReason(db, and(visibleTo(user), filtersFor({ ...query, reason: null, noNextStep: false }, at)), at);
}

// --- Decisions ---------------------------------------------------------------------------

interface LockedLead {
  id: string;
  organizationId: string;
  status: LeadStatus;
  assignedRepId: string | null;
  phone: string | null;
  doNotCall: boolean;
  doNotEmail: boolean;
  emailAllowed: "yes" | "no" | "unknown";
  workingEmail: string | null;
  nextStep: string | null;
  dueDate: string | null;
}

/** Locks the lead (FOR UPDATE) and checks the person may see and change it; a lead in Trash is not found. */
async function lockDecisionLead(tx: Tx, user: CurrentUser, leadId: string): Promise<LockedLead> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [row] = await tx
    .select({
      id: leads.id,
      organizationId: leads.organizationId,
      status: leads.status,
      assignedRepId: leads.assignedRepId,
      phone: leads.phone,
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      workingEmail: leads.workingEmail,
      nextStep: leads.nextStep,
      dueDate: leads.dueDate,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("update", { of: leads })
    .limit(1);
  if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) throw new NotFoundError();
  if (!canEditLead(user, row.assignedRepId)) throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can decide on it.");
  return row;
}

/** The lead's decision reason and what it owes now, read in the caller's transaction (under the lock). */
async function currentState(db: Database | Tx, leadId: string, at: Date) {
  const cols = obligationColumns(at);
  const [row] = await db
    .select({
      reason: decisionReasonSql(at),
      kind: cols.obKind,
      state: cols.obState,
      taskTitle: cols.obTaskTitle,
      dueAt: cols.obDueAt,
      ownerName: cols.obOwnerName,
      ownerEmail: cols.obOwnerEmail,
      taskOwnerId: cols.obTaskOwnerId,
      assignedRepId: leads.assignedRepId,
      repName: users.name,
      repEmail: users.email,
      status: leads.status,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .leftJoin(obligationTask, obligationTaskJoin)
    .leftJoin(obligationOwners, obligationOwnerJoin)
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!row) throw new NotFoundError();
  return { ...row, reason: isDecisionReason(row.reason) ? row.reason : null };
}

type CurrentState = Awaited<ReturnType<typeof currentState>>;

/** "This lead now has “Send info” due …, owned by Rep B (Email due)." The active obligation wins over a stale decision. */
export function describeCurrent(state: CurrentState): string {
  const stateLabel = isLeadState(state.state) ? LEAD_STATE_LABELS[state.state] : "another state";
  if (state.kind === "contact_stop") return `This lead is now do not call (a contact stop), so nothing can be scheduled. Nothing was saved.`;
  const owner =
    state.taskOwnerId && state.ownerEmail
      ? (state.ownerName?.trim() || state.ownerEmail.split("@")[0])
      : state.assignedRepId
        ? (displayName({ name: state.repName, email: state.repEmail ?? "" }) ?? state.repEmail)
        : "nobody";
  if (state.kind === "none") {
    return `This lead no longer needs a decision: it is ${stateLabel} (status ${statusLabel(state.status)}), owned by ${owner}. Nothing was saved.`;
  }
  const what = state.kind === "meeting" ? "a meeting at the agreed time" : state.taskTitle ? `“${state.taskTitle}”` : stateLabel;
  const due = state.dueAt ? ` due ${formatEastern(state.dueAt)}` : "";
  return `This lead now has ${what}${due}, owned by ${owner} (${stateLabel}). That comes first, so nothing was saved.`;
}

function reasonChanged(expected: DecisionReason, now: DecisionReason): string {
  return `The reason changed while the list was open: it was “${DECISION_REASON_LABELS[expected]}” and is now “${DECISION_REASON_LABELS[now]}”. Nothing was saved; check the lead and decide again.`;
}

function readRequestKey(value: unknown): string {
  if (!isUuid(value)) throw new InvalidInputError("That save couldn't be read. Try again.");
  return value.toLowerCase();
}

function readExpected(value: unknown): DecisionReason | null {
  return isDecisionReason(value) ? value : null;
}

async function alreadySaved(db: Database | Tx, leadId: string, requestKey: string): Promise<string | null> {
  const [row] = await db
    .select({ note: leadStatusHistory.note })
    .from(leadStatusHistory)
    .where(and(eq(leadStatusHistory.leadId, leadId), eq(leadStatusHistory.requestKey, requestKey)))
    .limit(1);
  return row ? (row.note ?? "Already saved.") : null;
}

async function ownerName(db: Database | Tx, id: string): Promise<string> {
  const [row] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, id)).limit(1);
  return row ? (displayName(row) ?? row.email) : "the owner";
}

/**
 * "Schedule follow-up": one task, the agreed action only (a call or an
 * email, at a US Eastern date and time), for the lead's rep (or, on an
 * unassigned lead, the person deciding), with a timeline row that records the
 * decision, who made it and the reason it resolved. Refused when the lead no
 * longer needs a decision (an email request, a callback, a meeting or a stop
 * came first) or its reason changed.
 */
export async function scheduleDecision(leadId: string, input: unknown, { at = clockNow() }: { at?: Date } = {}): Promise<DecisionResult> {
  const user = await requireUser();
  const db = await getDb();
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const requestKey = readRequestKey(raw.requestKey);
  const channel = raw.channel as ScheduleChannel;
  if (!(SCHEDULE_CHANNELS as readonly string[]).includes(channel)) throw new InvalidInputError("Choose Call or Email.");
  const dueAt = typeof raw.due === "string" ? parseEasternInput(raw.due) : null;
  if (!dueAt) throw new InvalidInputError("Choose a date and time in US Eastern time (ET), like 2027-01-02 11:00.");
  if (dueAt.getTime() <= at.getTime()) throw new InvalidInputError("Choose a time after now (US Eastern time, ET).");
  const note = typeof raw.note === "string" ? raw.note.trim() : "";
  if (note.length > DECISION_NOTE_MAX) throw new InvalidInputError(`The note can be up to ${DECISION_NOTE_MAX} characters.`);
  const expected = readExpected(raw.expectedReason);

  const result = await db.transaction(async (tx) => {
    const lead = await lockDecisionLead(tx, user, leadId);
    const saved = await alreadySaved(tx, lead.id, requestKey);
    if (saved) return { summary: saved, taskId: null, replayed: true, change: null };
    const state = await currentState(tx, lead.id, at);
    if (!state.reason) throw new ConflictError(describeCurrent(state));
    if (expected && expected !== state.reason) throw new ConflictError(reasonChanged(expected, state.reason));
    if (channel === "call" && (!lead.phone || lead.doNotCall)) throw new InvalidInputError("This lead has no usable phone number, so a call can't be scheduled. Choose Email, or fix the phone first.");
    if (channel === "email") {
      if (lead.doNotEmail) throw new InvalidInputError("This lead is marked do not email, so an email can't be scheduled.");
      if (lead.emailAllowed === "no") throw new InvalidInputError("Email allowed is No for this lead, so an email can't be scheduled.");
      if (!lead.workingEmail?.trim()) throw new InvalidInputError("This lead has no working email, so an email can't be scheduled. Add one first, or choose Call.");
    }
    // The lead's rep owns the work; on an unassigned lead, the person deciding.
    const ownerId = lead.assignedRepId ?? user.id;
    const task: ParsedTask = {
      type: channel === "call" ? "follow_up" : "send_info",
      title: channel === "call" ? "Follow-up call" : "Follow-up email",
      note: note || null,
      dueAt,
      ...(ownerId !== user.id ? { ownerId } : {}),
    };
    const { taskId, change } = await createTaskInTx(tx, user, lead.id, task);
    const owner = ownerId === user.id ? (displayName(user) ?? user.email) : await ownerName(tx, ownerId);
    const summary = [
      `Decision: scheduled a follow-up ${channel === "call" ? "call" : "email"} for ${formatEasternInSentence(dueAt)}, for ${owner}.`,
      `Resolved: ${DECISION_REASON_LABELS[state.reason]} (was ${isLeadState(state.state) ? LEAD_STATE_LABELS[state.state] : state.state}, status ${statusLabel(lead.status)}).`,
      note ? `Note: ${note}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    await tx.insert(leadStatusHistory).values({
      leadId: lead.id,
      kind: "note",
      fromStatus: lead.status,
      toStatus: lead.status,
      changedById: user.id,
      source: "manual",
      note: summary,
      requestKey,
    });
    return { summary, taskId, replayed: false, change };
  });
  if (result.change) publishTaskChange(result.change);
  return { leadId, summary: result.summary, taskId: result.taskId, replayed: result.replayed };
}

/**
 * "Close with reason": the status through the existing outcome rules
 * (`changeLeadStatusReporting`: Not interested starts its nurture check-in,
 * Closed for now rests the lead), with the reason on the outcome's timeline
 * row and the request key as the outcome's click id (saved once).
 */
export async function closeDecision(leadId: string, input: unknown, { at = clockNow() }: { at?: Date } = {}): Promise<DecisionResult> {
  const user = await requireUser();
  const db = await getDb();
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const requestKey = readRequestKey(raw.requestKey);
  const status = raw.status as CloseStatus;
  if (!(CLOSE_STATUSES as readonly string[]).includes(status)) throw new InvalidInputError("Choose Not interested or Closed for now.");
  const reason = typeof raw.reason === "string" ? raw.reason.replace(/\s+/g, " ").trim() : "";
  if (reason.length < CLOSE_REASON_MIN) throw new InvalidInputError("Say why you're closing it (a few words).");
  if (reason.length > CLOSE_REASON_MAX) throw new InvalidInputError(`The reason can be up to ${CLOSE_REASON_MAX} characters.`);
  const expected = readExpected(raw.expectedReason);
  if (!isUuid(leadId)) throw new NotFoundError();

  // Visibility and edit rights first (the status change checks them again, under its lock).
  const [lead] = await db
    .select({ assignedRepId: leads.assignedRepId, status: leads.status, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!lead || lead.deletedAt || lead.orgDeletedAt || !canViewLead(user, lead.assignedRepId)) throw new NotFoundError();
  if (!canEditLead(user, lead.assignedRepId)) throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can decide on it.");
  const saved = await alreadySaved(db, leadId, requestKey);
  if (saved) return { leadId, summary: saved, taskId: null, replayed: true };
  const state = await currentState(db, leadId, at);
  if (!state.reason) throw new ConflictError(describeCurrent(state));
  if (expected && expected !== state.reason) throw new ConflictError(reasonChanged(expected, state.reason));
  const note = `Closed with reason: ${reason}\nResolved: ${DECISION_REASON_LABELS[state.reason]} (from Leads needing a decision).`;
  // The same checks again inside the status change's transaction, under the lead's lock, before the change: a
  // callback, email request, meeting or stop that arrived since the read above wins, and the close is refused.
  const guard = async (tx: Tx) => {
    await lockDecisionLead(tx, user, leadId);
    // The same request again (a double click): let the status change answer it as a duplicate.
    if (await alreadySaved(tx, leadId, requestKey)) return;
    const now = await currentState(tx, leadId, at);
    if (!now.reason) throw new ConflictError(describeCurrent(now));
    if (now.reason !== state.reason) throw new ConflictError(reasonChanged(state.reason!, now.reason));
  };
  const result = await changeLeadStatusReporting(leadId, status, note, null, null, { requestKey, before: guard });
  return {
    leadId,
    summary: `${statusLabel(status)}: ${reason}${result.duplicate ? "" : result.next ? ` Next: ${result.next.name}, due ${formatEastern(result.next.dueAt)}.` : " Nothing more is scheduled."}`,
    taskId: null,
    replayed: Boolean(result.duplicate),
  };
}

/**
 * "Recover step" (only for "Overdue step with no open task"): the stored
 * step (`leads.nextStep`, due `leads.dueDate`, a calendar date) restored as
 * one open task with its original deadline (that date, 12:00 AM ET, so it
 * shows as overdue as it was), for the lead's rep. A second recovery finds
 * the open task and is refused: one task, one deadline.
 */
export async function recoverStep(leadId: string, input: unknown, { at = clockNow() }: { at?: Date } = {}): Promise<DecisionResult> {
  const user = await requireUser();
  const db = await getDb();
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const requestKey = readRequestKey(raw.requestKey);
  const result = await db.transaction(async (tx) => {
    const lead = await lockDecisionLead(tx, user, leadId);
    const saved = await alreadySaved(tx, lead.id, requestKey);
    if (saved) return { summary: saved, taskId: null, replayed: true, change: null };
    const state = await currentState(tx, lead.id, at);
    if (!state.reason) throw new ConflictError(describeCurrent(state));
    if (state.reason !== "stale_step") throw new ConflictError(reasonChanged("stale_step", state.reason));
    const title = lead.nextStep?.replace(/\s+/g, " ").trim();
    if (!title || !lead.dueDate) throw new ConflictError("The stored step is incomplete, so it can't be restored as it was. Schedule a follow-up instead.");
    const dueAt = easternInstant(lead.dueDate);
    const ownerId = lead.assignedRepId ?? user.id;
    const task: ParsedTask = {
      type: "follow_up",
      title: title.slice(0, 120),
      note: `Recovered from the stored step, originally due ${formatLongDate(lead.dueDate)}.`,
      dueAt,
      ...(ownerId !== user.id ? { ownerId } : {}),
    };
    const { taskId, change } = await createTaskInTx(tx, user, lead.id, task);
    const summary = `Decision: recovered the stored step “${title}” with its original deadline (${formatLongDate(lead.dueDate)}).\nResolved: ${DECISION_REASON_LABELS.stale_step}.`;
    await tx.insert(leadStatusHistory).values({
      leadId: lead.id,
      kind: "note",
      fromStatus: lead.status,
      toStatus: lead.status,
      changedById: user.id,
      source: "manual",
      note: summary,
      requestKey,
    });
    return { summary, taskId, replayed: false, change };
  });
  if (result.change) publishTaskChange(result.change);
  return { leadId, summary: result.summary, taskId: result.taskId, replayed: result.replayed };
}

/** For tests and the report: every reason in order with its count. */
export function reasonBreakdown(counts: DecisionCounts): [DecisionReason, number][] {
  return DECISION_REASONS.map((r) => [r, counts.byReason[r]]);
}

/** The order the list pages through (for tests): ids only, same filters and sort. */
export async function decisionOrder(db: Database, user: CurrentUser, query: DecisionQuery, at: Date): Promise<string[]> {
  const scope = await ownerScope(db, user, query.owner);
  const rows = (await baseFrom(db)
    .select({ id: leads.id })
    .where(and(visibleTo(user), scope.where, searchWhere(query.q), needsDecisionWhere(at), query.reason ? decisionReasonWhere(query.reason, at) : undefined))
    .orderBy(...orderFor(query))) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

