import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import {
  dueWhere,
  noNextStepWhere,
  obligationDueAt,
  obligationOwnerJoin,
  obligationOwners,
  obligationTask,
  obligationTaskJoin,
  stateRank,
  stateWhere,
  toObligation,
  warmWhere,
  obligationColumns,
} from "./obligation";
import { LEAD_STATE_LABELS, obligationTitle } from "@/lib/obligation";
// Unit 8.2: the decision reason filter (`?reason=`).
import { decisionReasonWhere } from "./decision-reason";
import { leadStatusHistory, leads, organizations, receivedEmails, reviewItems, users } from "@/db/schema";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import { isLeadSource, LEAD_SOURCE_LABELS, visibleSourceDetail } from "@/lib/lead-source";
import { EXPORT_LIMIT, isUuid, PAGE_SIZE, phoneSearchDigits, type LeadQuery } from "@/lib/lead-query";
import type { ResolvedSelection } from "@/lib/bulk-selection";
import type {
  ChangeEntry,
  LeadDetail,
  LeadPage,
  LeadSummary,
  TimelineEmail,
  TimelineEntry,
  TodayData,
} from "@/lib/lead-types";
import {
  describeLeadWorkEdit,
  LEAD_WORK_FIELD_NAMES,
  parseLeadWorkEdit,
  workValueDiffers,
  type LeadWorkChanges,
  type LeadWorkField,
} from "@/lib/lead-work";
import { REPEATABLE_OUTCOMES } from "@/lib/follow-up";
import {
  CLOSED_STATUSES,
  EMAIL_REQUESTED_NEEDS_ADDRESS,
  INTERESTED_STATUSES,
  isChoosableStatus,
  isLeadStatus,
  PIPELINE_ORDER,
  RESTING_STATUSES,
  statusLabel,
} from "@/lib/statuses";
import { parseOrganizationEdit } from "@/lib/organization-record";
import type { NextStepView } from "@/lib/next-step";
import type { LeadStatus } from "@/lib/status-values";
import { addDays, easternDate, easternInstant, formatEasternCsv } from "@/lib/time";
import { clearStaleAgreedTime } from "@/lib/meetings";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit, auditFilter } from "./audit";
import { auditLeadChangeInTx } from "./audit-lead";
import { loadTimelineSheets } from "./call-scripts";
import { loadTimelineCoaching } from "./call-scoring";
import { checkLeadForDuplicates } from "./duplicates";
import { contactMatchesPattern, leadPhoneContains, loadContacts, mirrorLeadToPrimaryInTx, touchesPrimary } from "./contact-store";
import { assertMayChangeContacts, planDecisionMaker, recordDecisionMakerInTx, type DecisionMakerChoice, type DecisionMakerPlan } from "./lead-contacts";
import { contactWithRole, type ContactView } from "@/lib/contacts";
import { AddressUnsubscribedError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { publishLeadChange, publishNotificationsChanged } from "./events";
import {
  labelActor,
  notifyCelebrationInTx,
  notifyLeadsAssignedByRulesInTx,
  notifyLeadsAssignedInTx,
  personActor,
  type NotificationActor,
} from "./notifications";
import { isCelebratedMove } from "@/lib/notifications";
import { displayName, leadSummaryColumns, loadLeadCampaigns, loadLeadDialerCampaigns, loadSummary, summaryQuery, toSummary } from "./lead-summary";
import { canAssignReps, canClaimLead, canEditLead, canEditLeadWork, canUnassignLead, isCallClaimant } from "./lead-access";
import { hasOpenDncPhoneItem, pauseLeadsSharingPhone, unsubscribedAddresses, type PausedLead } from "./outreach";
import { CRM_ACTOR_LABEL, type RemovalReason } from "@/lib/outreach-removals";
import { RULES_ACTOR_LABEL } from "@/lib/lead-rotation";
import { kickOutreachRemovals, loadOutreachRemovals, queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import type { ParsedTask, TaskInput } from "@/lib/tasks";
import {
  cancelOutreachTasksInTx,
  createTaskInTx,
  loadLeadTasks,
  loadTaskOwnerChoices,
  parseTaskOrThrow,
  publishTaskChange,
} from "./tasks";
import { followUpAfterChangeInTx, publishFollowUp, type FollowUpResult, type OutcomeLog } from "./follow-up";
import { loadLeadFollowUp } from "./follow-up-view";
import { loadNextStep } from "./next-step";
import { loadLeadMeetings } from "./meeting-views";
import { loadContactStop, notContactStopped } from "./contact-stop";
import { loadLeadComments, loadMentionChoices, mentionAccess } from "./comment-reads";
import { leadHasAnyTag } from "./tag-query";
import { loadStatusProbabilities } from "./deal";
import { dealValueInput, NOT_COUNTED_STATUSES, WON_STATUSES } from "@/lib/deal";
import { webhookLeadChangedInTx } from "./webhooks";
import { runWorkflowRulesInTx } from "./workflow-rules";
import { isReopen } from "@/lib/workflow-rules";

/**
 * Leads: listing, the board, Today, the lead record and its changes.
 *
 * Every exported function starts with `requireUser()` (src/server/auth.ts),
 * which redirects anyone who is not a signed-in, approved user. Then the
 * role rules in lead-access.ts apply: reps see and change leads assigned to
 * them plus unassigned ones; admins see and change everything and assign reps.
 * Soft-deleted leads and organizations are never returned.
 *
 * Changes publish a live-update event (events.ts) after they commit.
 */

const CLOSED = [...CLOSED_STATUSES];
const NOTE_MAX = 2000;
const BOARD_LIMIT = 500;
const BULK_LIMIT = 200;

export { displayName } from "./lead-summary";

/**
 * Not deleted, and visible to this user. Exported for unit 5.1's Sales inbox
 * (src/server/sales-inbox.ts), whose emails are listed by their lead's
 * visibility; the query must join `leads` and `organizations`.
 */
export function visibleTo(user: Pick<CurrentUser, "id" | "role">): SQL {
  const conditions: (SQL | undefined)[] = [isNull(leads.deletedAt), isNull(organizations.deletedAt)];
  if (user.role !== "admin") {
    conditions.push(or(isNull(leads.assignedRepId), eq(leads.assignedRepId, user.id)));
  }
  return and(...conditions)!;
}

/**
 * Unit 4.4: the leads the Forecast counts as open, in SQL (the list's
 * `?forecast=open` and src/server/forecast.ts). Mirrors `isOpenInForecast`
 * (src/lib/forecast.ts), which reads `forecastValue`: not a status that
 * counts 0 (`NOT_COUNTED_STATUSES`), not Won (`WON_STATUSES`), not carrying
 * the do-not-call flag. Trash is left out by `visibleTo`.
 */
export function openInForecastWhere(): SQL {
  const excluded = [...NOT_COUNTED_STATUSES, ...WON_STATUSES];
  return and(excluded.length ? notInArray(leads.status, excluded) : undefined, eq(leads.doNotCall, false))!;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * The WHERE clause for a list query's filters (not visibility). Run 2: state
 * and due read the lead's obligation (src/server/obligation.ts), so the query
 * must join `obligationTask` (`listFrom`); `warm` is the Interested list (R01).
 */
export function filtersFor(query: LeadQuery, now: Date, { warm = false }: { warm?: boolean } = {}): SQL | undefined {
  const conditions: (SQL | undefined)[] = [];

  if (query.q) {
    const pattern = `%${escapeLike(query.q)}%`;
    const digits = phoneSearchDigits(query.q);
    conditions.push(
      or(
        ilike(organizations.name, pattern),
        ilike(leads.personName, pattern),
        ilike(leads.workingEmail, pattern),
        digits !== null ? like(leads.phone, `%${digits}%`) : undefined,
        // Unit 3.10 (several-contacts.md 7): any contact's name, email or phone.
        contactMatchesPattern(pattern),
        digits !== null ? leadPhoneContains(digits) : undefined,
      ),
    );
  }
  if (warm) conditions.push(warmWhere(INTERESTED_STATUSES, now));
  if (query.statuses.length) conditions.push(inArray(leads.status, query.statuses));
  if (query.states.length) conditions.push(stateWhere(query.states, now));
  if (query.batch && isUuid(query.batch)) conditions.push(eq(organizations.importBatchId, query.batch));
  // Unit 3.4b (done rule duplicates.md 6): any of the chosen tags.
  const tagIds = (query.tags ?? []).filter(isUuid);
  if (tagIds.length) conditions.push(leadHasAnyTag(tagIds));
  // Unit 4.3b (done rule lead-source.md 3): any of the chosen sources.
  const sources = (query.sources ?? []).filter(isLeadSource);
  if (sources.length) conditions.push(inArray(leads.source, sources));
  // Unit 4.1: "Has deal value".
  if (query.hasDeal) conditions.push(isNotNull(leads.dealValueCents));
  // Unit 4.4: the Forecast's links (no deal value, open in the forecast, the expected close date).
  else if (query.noDeal) conditions.push(isNull(leads.dealValueCents));
  if (query.openInForecast) conditions.push(openInForecastWhere());
  if (query.closeNone) conditions.push(isNull(leads.expectedCloseDate));
  else {
    if (query.closeFrom) conditions.push(gte(leads.expectedCloseDate, query.closeFrom));
    if (query.closeTo) conditions.push(lte(leads.expectedCloseDate, query.closeTo));
  }
  if (query.reps.length) {
    const ids = query.reps.filter(isUuid);
    conditions.push(
      or(
        ids.length ? inArray(leads.assignedRepId, ids) : undefined,
        query.reps.includes("unassigned") ? isNull(leads.assignedRepId) : undefined,
      ),
    );
  }
  // Run 2 (R02): Overdue, Due today (late work included), the combined queue, this week, none: the obligation's due time.
  if (query.due) conditions.push(dueWhere(query.due, now));
  // Unit 4.2 (the Overview's links): leads without a next step.
  if (query.noNextStep) conditions.push(noNextStepWhere(now));
  // Unit 8.2 (rep-workflow-fixes.md section 2): the decision reason ("Previously called · Nothing scheduled", ...).
  if (query.reason) conditions.push(decisionReasonWhere(query.reason, now));
  // R06 (unit 3.30): the due filters are work queues, so a stopped contact (do not call, or paused by a
  // do-not-call phone match) is in none of them, whatever its status; search, status and state filters still
  // find it. (Run 2's obligation is already `contact_stop` with nothing due; the stop's own predicate stays.)
  // Closed for now is out of the due filters too, as Today leaves it out (follow-up.md 3), so the lists and
  // Today agree (R02) even when a person's own task is still open on such a lead. Unit 4.1b: Won too
  // (`RESTING_STATUSES`; its obligation already has nothing due).
  if (query.due && query.due !== "none") conditions.push(notContactStopped(), notInArray(leads.status, [...RESTING_STATUSES]));
  return conditions.length ? and(...conditions) : undefined;
}

const STATUS_RANK = sql.raw(
  `CASE "leads"."status" ${PIPELINE_ORDER.map((s, i) => `WHEN '${s}' THEN ${i}`).join(" ")} END`,
);

function orderFor(query: LeadQuery, now: Date): SQL[] {
  const dir = query.dir === "desc" ? sql.raw("desc") : sql.raw("asc");
  const primary: Record<LeadQuery["sort"], SQL> = {
    organization: sql`${organizations.name} ${dir}`,
    status: sql`${STATUS_RANK} ${dir}`,
    rep: sql`coalesce(${users.name}, ${users.email}) ${dir} nulls last`,
    // Run 2: the derived state (lead-states.md 4 replaced the work tab) and the obligation's due time.
    state: sql`${stateRank(now)} ${dir}`,
    due: sql`${obligationDueAt} ${dir} nulls last`,
    agreed: sql`${leads.agreedTime} ${dir} nulls last`,
    updated: sql`${leads.updatedAt} ${dir}`,
    // Unit 4.1: the deal value and the expected close date, leads without one last.
    deal: sql`${leads.dealValueCents} ${dir} nulls last`,
    close: sql`${leads.expectedCloseDate} ${dir} nulls last`,
  };
  return [primary[query.sort], asc(organizations.name), asc(leads.id)];
}

interface Clock {
  /** For tests: the moment to treat as now. */
  now?: Date;
}

/**
 * The lead lists' counts (the table and Download CSV): the same FROM as
 * `summaryQuery`, so the filters can read the lead's obligation (Run 2).
 */
function countLeads(db: Database | Tx, where: SQL | undefined) {
  return db
    .select({
      total: count(),
      dnc: sql<number>`count(*) filter (where ${leads.doNotCall} = true)`.mapWith(Number),
      // What Download CSV would write (it leaves do-not-call leads out).
      downloadable: sql<number>`count(*) filter (where ${leads.doNotCall} = false)`.mapWith(Number),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .leftJoin(obligationTask, obligationTaskJoin)
    .leftJoin(obligationOwners, obligationOwnerJoin)
    .where(where);
}

/**
 * A page of leads for the table, filtered, searched and sorted. `warm`: the
 * Interested list (R01: a warm status or a warm open obligation).
 */
export async function listLeads(
  query: LeadQuery,
  { now = new Date(), warm = false }: Clock & { warm?: boolean } = {},
): Promise<LeadPage> {
  const user = await requireUser();
  const db = await getDb();
  const where = and(visibleTo(user), filtersFor(query, now, { warm }));
  const [counts] = await countLeads(db, where);
  const total = counts.total;
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(query.page, lastPage);
  const rows = await summaryQuery(db, now)
    .where(where)
    .orderBy(...orderFor(query, now))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);
  return { rows: rows.map((r) => toSummary(r)), total, page, pageSize: PAGE_SIZE, downloadable: counts.downloadable };
}

/** Every matching lead for the pipeline board (no paging, capped). */
export async function listBoardLeads(
  query: LeadQuery,
  { now = new Date() }: Clock = {},
): Promise<{ rows: LeadSummary[]; truncated: boolean }> {
  const user = await requireUser();
  const db = await getDb();
  const rows = await summaryQuery(db, now)
    .where(and(visibleTo(user), filtersFor({ ...query, statuses: [] }, now)))
    .orderBy(sql`${obligationDueAt} asc nulls last`, asc(organizations.name))
    .limit(BOARD_LIMIT + 1);
  return {
    rows: rows.slice(0, BOARD_LIMIT).map((r) => toSummary(r)),
    truncated: rows.length > BOARD_LIMIT,
  };
}

/**
 * Unit 3.17 (done rule select-all.md 1): "Select all N matching" and "the top
 * N" of the table, resolved to lead ids. The same query as the list and
 * Download CSV (visibility, `filtersFor` with Run 2's state, due and `warm`
 * filters, `orderFor`, and the obligation joins they read), so the selection
 * is exactly the rows the person would page through, from the first. At most
 * `limit`, capped at EXPORT_LIMIT. Read only; every bulk action checks each
 * lead again when it runs.
 */
export async function selectLeadIds(
  query: LeadQuery,
  limit: number | null,
  { now = new Date(), warm = false }: Clock & { warm?: boolean } = {},
): Promise<ResolvedSelection> {
  const user = await requireUser();
  const db = await getDb();
  const cap = limit === null ? EXPORT_LIMIT : Math.trunc(limit);
  if (!Number.isFinite(cap) || cap < 1) throw new InvalidInputError("Type how many leads to select, from 1.");
  const take = Math.min(cap, EXPORT_LIMIT);
  const where = and(visibleTo(user), filtersFor(query, now, { warm }));
  const { matching, rows } = await db.transaction(
    async (tx) => {
      const [counts] = await countLeads(tx, where);
      const rows = await tx
        .select({ id: leads.id, organizationId: leads.organizationId, organizationName: organizations.name })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        .leftJoin(obligationTask, obligationTaskJoin)
        .leftJoin(obligationOwners, obligationOwnerJoin)
        .where(where)
        .orderBy(...orderFor(query, now))
        .limit(take);
      return { matching: counts.total, rows };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  const firstNames: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.organizationId)) continue;
    seen.add(row.organizationId);
    if (firstNames.length < 3) firstNames.push(row.organizationName);
  }
  return {
    leadIds: rows.map((r) => r.id),
    organizationIds: rows.map((r) => r.organizationId),
    organizationCount: seen.size,
    firstNames,
    matching,
  };
}

const actors = alias(users, "actors");

function toTimeline(row: {
  id: string;
  kind: TimelineEntry["kind"];
  fromStatus: LeadStatus | null;
  toStatus: LeadStatus;
  note: string | null;
  source: TimelineEntry["source"];
  createdAt: Date;
  actorName: string | null;
  actorEmail: string | null;
  actorLabel: string | null;
}): TimelineEntry {
  return {
    id: row.id,
    kind: row.kind,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    note: row.note,
    source: row.source,
    actorName: row.actorEmail ? displayName({ name: row.actorName, email: row.actorEmail }) : row.actorLabel,
    at: row.createdAt.toISOString(),
  };
}

/** Unit 5.4: the received emails of these `email_received` timeline rows, by row id. */
async function loadTimelineEmails(db: Database, historyIds: string[]): Promise<Map<string, TimelineEmail>> {
  const out = new Map<string, TimelineEmail>();
  if (!historyIds.length) return out;
  const rows = await db
    .select({
      historyId: receivedEmails.historyId,
      id: receivedEmails.id,
      fromName: receivedEmails.fromName,
      fromEmail: receivedEmails.fromEmail,
      subject: receivedEmails.subject,
      text: receivedEmails.bodyText,
      attachmentNames: receivedEmails.attachmentNames,
      receivedAt: receivedEmails.receivedAt,
    })
    .from(receivedEmails)
    .where(inArray(receivedEmails.historyId, historyIds));
  for (const r of rows) {
    if (!r.historyId) continue;
    out.set(r.historyId, {
      id: r.id,
      fromName: r.fromName,
      fromEmail: r.fromEmail,
      subject: r.subject,
      text: r.text ?? "",
      attachmentNames: Array.isArray(r.attachmentNames) ? r.attachmentNames : [],
      receivedAt: r.receivedAt.toISOString(),
    });
  }
  return out;
}

/** One lead with its organization and timeline, for the slide-over. */
export async function getLead(leadId: string): Promise<LeadDetail> {
  const user = await requireUser();
  const db = await getDb();
  return loadLeadDetail(db, user, leadId);
}

/**
 * The body of `getLead`, for callers that have already checked the session
 * (the organization record, src/server/organizations.ts). Applies the same
 * visibility: not deleted, and the viewer's own or unassigned for reps.
 */
export async function loadLeadDetail(db: Database, user: CurrentUser, leadId: string): Promise<LeadDetail> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const readRow = (visibility: SQL) =>
    db
      .select({
        // Run 2: with the lead's obligation and state (the Work panel, Tasks and the header read it).
        ...leadSummaryColumns(),
        ein: organizations.ein,
        domain: organizations.domain,
        focusArea: organizations.focusArea,
        mission: organizations.mission,
        reportedRevenueUsd: organizations.reportedRevenueUsd,
        taxPeriod: organizations.taxPeriod,
        researchNotes: organizations.researchNotes,
        researchSource: organizations.researchSource,
        permissionEvidence: leads.permissionEvidence,
        importedStatus: leads.importedStatus,
        // Unit 4.3b: the source's detail and who set it (the detail is shaped for the viewer below).
        sourceDetail: leads.sourceDetail,
        sourceSetById: leads.sourceSetById,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(users, eq(leads.assignedRepId, users.id))
      .leftJoin(obligationTask, obligationTaskJoin)
      .leftJoin(obligationOwners, obligationOwnerJoin)
      .where(and(eq(leads.id, leadId), visibility))
      .limit(1);
  let [row] = await readRow(visibleTo(user));
  // Unit 3.5 (comments.md rule 4): the lead record (slide-over and organization
  // page) is widened past `visibleTo` here: a rep a live comment mentions may
  // read it, read-only (every `can…` below is false for them, and every writer
  // still refuses them). Lists never come through here.
  const viaMention = row ? null : await mentionAccess(db, user, leadId);
  if (viaMention) [row] = await readRow(and(isNull(leads.deletedAt), isNull(organizations.deletedAt))!);
  if (!row) throw new NotFoundError();

  const history = await db
    .select({
      id: leadStatusHistory.id,
      kind: leadStatusHistory.kind,
      fromStatus: leadStatusHistory.fromStatus,
      toStatus: leadStatusHistory.toStatus,
      note: leadStatusHistory.note,
      source: leadStatusHistory.source,
      createdAt: leadStatusHistory.createdAt,
      actorName: actors.name,
      actorEmail: actors.email,
      actorLabel: leadStatusHistory.actorLabel,
      changedById: leadStatusHistory.changedById,
    })
    .from(leadStatusHistory)
    .leftJoin(actors, eq(leadStatusHistory.changedById, actors.id))
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id))
    .limit(200);
  // Unit 3.11: call-script tick sheets not (yet) on a call, under their "Call started" row.
  const scriptSheets = await loadTimelineSheets(
    db,
    leadId,
    history.filter((h) => h.kind === "justcall_call").map((h) => ({ id: h.id, changedById: h.changedById, at: h.createdAt })),
  );
  // Unit 4.6: a scored call's coaching in short under its "Call started" row (the call's rep and admins only).
  const timelineCoaching = await loadTimelineCoaching(
    db,
    user,
    leadId,
    history.filter((h) => h.kind === "justcall_call").map((h) => ({ id: h.id, changedById: h.changedById, at: h.createdAt })),
  );
  // Unit 5.4: the emails behind `email_received` rows (their text is shown folded under the row).
  const emails = await loadTimelineEmails(
    db,
    history.filter((h) => h.kind === "email_received").map((h) => h.id),
  );
  const instantlyCampaigns = await loadLeadCampaigns(db, leadId);
  const dialerCampaigns = await loadLeadDialerCampaigns(db, leadId);
  const outreachRemovals = await loadOutreachRemovals(db, leadId);
  // Unit 3.1a: anyone who may see the lead sees its tasks.
  const leadTasks = await loadLeadTasks(db, user, leadId);
  const taskOwnerChoices = await loadTaskOwnerChoices(db, user, row.assignedRepId);
  // Unit 3.7a-2 (done rule follow-up.md 5): the running track, or how the last one ended.
  const followUp = await loadLeadFollowUp(db, user, leadId);
  const summary = toSummary(row);
  // Unit 5.6 (done rules meetings.md 2 and 4): the lead's meetings, and whether this person can book one.
  const meetingsView = await loadLeadMeetings(db, user, summary);
  // R06: who stopped contact with the lead, when and why (the record's one "Contact stopped" state).
  const contactStop = await loadContactStop(db, summary);

  return {
    ...summary,
    ein: row.ein,
    domain: row.domain,
    focusArea: row.focusArea,
    mission: row.mission,
    reportedRevenueUsd: row.reportedRevenueUsd,
    taxPeriod: row.taxPeriod,
    researchNotes: row.researchNotes,
    researchSource: row.researchSource,
    permissionEvidence: row.permissionEvidence,
    importedStatus: row.importedStatus,
    // Unit 4.3b (done rules lead-source.md 3 and 4): where it came from, the detail as this viewer may see it
    // (a file, campaign or workflow name only for admins and the person who imported it), and who may correct it.
    source: row.source,
    sourceDetail: visibleSourceDetail(user, { source: row.source, sourceDetail: row.sourceDetail, sourceSetById: row.sourceSetById }),
    sourceDetailOf: row.source,
    canEditSource: !viaMention && user.role === "admin",
    timeline: history.map((h) => {
      const entry = toTimeline(h);
      if (h.kind === "justcall_call" && (scriptSheets.has(h.id) || timelineCoaching.has(h.id))) {
        return { ...entry, scriptSheets: scriptSheets.get(h.id), coaching: timelineCoaching.get(h.id) };
      }
      return h.kind === "email_received" ? { ...entry, email: emails.get(h.id) ?? null } : entry;
    }),
    canEdit: canEditLead(user, row.assignedRepId),
    canEditWork: canEditLeadWork(user, row.assignedRepId),
    canClaim: canClaimLead(user, row.assignedRepId),
    canAssign: !viaMention && canAssignReps(user),
    canUnassign: canUnassignLead(user),
    canClearDoNotEmail: user.role === "admin",
    instantlyCampaigns,
    dialerCampaigns,
    outreachRemovals,
    canRetryRemovals: user.role === "admin",
    tasks: leadTasks,
    canAddTask: canEditLead(user, row.assignedRepId),
    taskOwnerChoices,
    followUp,
    meetings: meetingsView,
    contactStop,
    canClearDoNotCall: user.role === "admin",
    // Unit 3.5: comments on the timeline, the "@" picker, and why a mentioned rep can see it.
    comments: await loadLeadComments(db, user, leadId),
    mentionChoices: await loadMentionChoices(db),
    mentionAccess: viaMention ? { authorName: viaMention.authorName } : null,
    // Unit 4.1: the Deal block's probability and weighted value come from the status's % (read now).
    statusProbabilities: await loadStatusProbabilities(db),
    // Unit 3.10: the Contacts list, and the Call and Email pickers.
    contacts: await loadContacts(db, leadId),
  };
}

/**
 * Run 4, R09: "Changed today" for an admin's Everyone view on Today (a rep's
 * Today is their own work only, so it no longer shows the team's changes).
 * Admins only; a rep gets ForbiddenError.
 */
export async function getTodayChanges({ now = new Date() }: Clock = {}): Promise<Pick<TodayData, "today" | "changes">> {
  const user = await requireUser();
  if (user.role !== "admin") throw new ForbiddenError();
  const db = await getDb();
  const today = easternDate(now);
  return { today, changes: await loadTodayChanges(db, user, easternInstant(today)) };
}

async function loadTodayChanges(db: Database, user: CurrentUser, dayStart: Date): Promise<ChangeEntry[]> {
  const changes = await db
    .select({
      id: leadStatusHistory.id,
      leadId: leadStatusHistory.leadId,
      organizationName: organizations.name,
      kind: leadStatusHistory.kind,
      fromStatus: leadStatusHistory.fromStatus,
      toStatus: leadStatusHistory.toStatus,
      note: leadStatusHistory.note,
      source: leadStatusHistory.source,
      createdAt: leadStatusHistory.createdAt,
      actorName: actors.name,
      actorEmail: actors.email,
      actorLabel: leadStatusHistory.actorLabel,
    })
    .from(leadStatusHistory)
    .innerJoin(leads, eq(leadStatusHistory.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(actors, eq(leadStatusHistory.changedById, actors.id))
    // Unit 2.7: Instantly's email events (sent, opened, ...) stay on each
    // lead's timeline; here only its status changes show, so a campaign
    // send doesn't push the team's own changes off the list.
    .where(and(visibleTo(user), gte(leadStatusHistory.createdAt, dayStart), ne(leadStatusHistory.kind, "instantly_event")))
    .orderBy(desc(leadStatusHistory.createdAt))
    .limit(40);
  return changes.map(
    (c): ChangeEntry => ({
      id: c.id,
      leadId: c.leadId,
      organizationName: c.organizationName,
      kind: c.kind,
      fromStatus: c.fromStatus,
      toStatus: c.toStatus,
      note: c.note,
      actorName: c.actorEmail ? displayName({ name: c.actorName, email: c.actorEmail }) : c.actorLabel,
      source: c.source,
      at: c.createdAt.toISOString(),
    }),
  );
}

/**
 * Today in US Eastern as it was before Run 4: agreed times, leads due by the
 * imported due date, overdue by it, and the team's changes. No screen reads
 * it since R09 (Today reads `todayWork`, src/server/today-work.ts, and never
 * the imported due date); kept for its existing callers in the unit tests.
 */
export async function getToday({ now = new Date() }: Clock = {}): Promise<TodayData> {
  const user = await requireUser();
  const db = await getDb();
  const today = easternDate(now);
  const dayStart = easternInstant(today);
  const dayEnd = easternInstant(addDays(today, 1));
  const open = and(visibleTo(user), notInArray(leads.status, CLOSED), eq(leads.doNotCall, false));
  const agreedToday = and(gte(leads.agreedTime, dayStart), lt(leads.agreedTime, dayEnd));

  const [agreed, dueToday, overdue, changes] = await Promise.all([
    summaryQuery(db).where(and(open, agreedToday)).orderBy(asc(leads.agreedTime)).limit(100),
    summaryQuery(db)
      .where(
        and(
          open,
          eq(leads.dueDate, today),
          or(isNull(leads.agreedTime), lt(leads.agreedTime, dayStart), gte(leads.agreedTime, dayEnd)),
        ),
      )
      .orderBy(asc(organizations.name))
      .limit(100),
    summaryQuery(db)
      .where(and(open, lt(leads.dueDate, today)))
      .orderBy(asc(leads.dueDate), asc(organizations.name))
      .limit(50),
    loadTodayChanges(db, user, dayStart),
  ]);

  return {
    today,
    agreed: agreed.map((r) => toSummary(r)),
    dueToday: dueToday.map((r) => toSummary(r)),
    overdue: overdue.map((r) => toSummary(r)),
    changes,
  };
}

// --- Changes ------------------------------------------------------------------

export interface WriteResult {
  lead: LeadSummary;
  change: ChangeEntry | null;
  previousAssignedRepId: string | null;
  /** Unit 3.7a-1 (`writeLeadChange` only): the follow-up engine changed a step or a track. */
  followUpChanged?: boolean;
  /** Run 4, R08-C (`writeLeadChange` only): the same click was already saved, so nothing changed. */
  duplicate?: boolean;
}

/**
 * A status change as the status controls see it (unit 3.7a-1): the lead, and
 * whether the follow-up changed. Run 4, R08-C: `duplicate` when the same
 * click had already been saved (nothing was written this time).
 */
export interface StatusChangeResult {
  lead: LeadSummary;
  followUpChanged: boolean;
  duplicate?: boolean;
  /**
   * Unit 3.26 (done rule sales-small-fixes.md 3): the lead's next follow-up
   * step after the change, read once it is saved (`loadNextStep`), for the
   * toast's "Next: Day 3 call, Fri 3 PM ET"; null when none is running.
   * Only `changeLeadStatusReporting` (the person's own outcome) sets it.
   */
  next?: NextStepView | null;
}

/** A transaction handle (what `db.transaction` passes to its callback). */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type LeadChange = (current: typeof leads.$inferSelect) => {
  set: Partial<typeof leads.$inferInsert>;
  history:
    | (Omit<typeof leadStatusHistory.$inferInsert, "leadId" | "changedById" | "createdAt"> & {
        /** Default: the transaction's start (`now()`). SQL for a time relative to it (unit 2.11). */
        createdAt?: Date | SQL<Date>;
      })
    | null;
  organizationRep?: string | null;
};

/**
 * A change made by an integration rather than a person (unit 2.1): JustCall's
 * webhook, authenticated by its signature, not by a session. Its timeline rows
 * have no `changedById` and `source: "justcall"`, and the timeline shows
 * "JustCall" as the author. It may change any lead's status and notes (the
 * rep set the disposition in JustCall), but it can never clear do-not-call:
 * `clearDoNotCall` is refused for it like for any non-admin.
 *
 * It never changes the rep, with one exception (unit 2.11): a call by a rep
 * to an unassigned lead claims the lead for that rep, through
 * `claimLeadByCallInTx` only (the `CALL_CLAIM` option below can't be built
 * outside this module).
 */
export interface JustCallActor {
  system: "justcall";
}

/**
 * An N8N workflow's push (unit 2.5, src/server/n8n.ts), authenticated by its
 * key. Its timeline rows have no `changedById`, `source: "n8n"` and
 * `actorLabel` "N8N (workflow name)". Stricter than JustCall: it may only add
 * notes and fill the contact's empty fields (`N8N_LEAD_COLUMNS`); a change
 * that sets the status, the rep, do-not-call or anything else is refused here
 * (done rules n8n.md 1, 2 and 4), whatever its caller asked for.
 */
export interface N8nActor {
  system: "n8n";
  /** The `n8n_keys` row the push came with. */
  keyId: string;
  /** "N8N (Prospect research)": the author shown on the timeline. */
  label: string;
}

/**
 * Instantly.ai's webhook (unit 2.7, src/server/instantly.ts), authenticated by
 * the secret the CRM gave its subscription. Its timeline rows have no
 * `changedById`, `source: "instantly"` and `actorLabel` "Instantly". It may
 * move the status by the mapping (src/lib/instantly-events.ts) and set the
 * do-not-email mark, nothing else: never do-not-call (set or clear), never the
 * rep, never clear do-not-email, never the status Do not call.
 */
export interface InstantlyActor {
  system: "instantly";
}

/**
 * The CRM itself, acting on its own after a change (unit 2.12, "Leaving
 * outreach automatically", src/server/outreach-removals.ts). Its timeline
 * rows have no `changedById`, `source: "crm"` and `actorLabel`
 * "CRM (automatic)". It may only record that it took the lead out of JustCall
 * or an Instantly campaign, and clear the JustCall link fields when the
 * contact is gone: never the status, the rep, do not call or do not email.
 */
export interface CrmActor {
  system: "crm";
}

/**
 * An email that arrived in the shared mailbox (unit 5.4, src/server/mailbox-poll.ts;
 * docs/done/email-replies.md). Its timeline row has no `changedById`,
 * `source: "mailbox"` and `actorLabel` the sender ("Jane Doe", or the
 * address). It may only write one `email_received` row and set nothing:
 * never the status, the rep, do not call or do not email (rule 6).
 */
export interface MailboxActor {
  system: "mailbox";
  /** The sender, as the timeline and Today name them. */
  label: string;
}

/**
 * Unit 5.6 (docs/done/meetings.md 3): a change made to a meeting in the rep's
 * own Google Calendar, read back by the meetings job (src/server/meetings-sync.ts).
 * Its timeline rows have no `changedById`, `source: "calendar"` and
 * `actorLabel` "Google Calendar". It may only write a `meeting` row and move
 * the agreed time to the meeting's new time: never the status (a
 * cancellation is the rep's call), the rep, do not call or do not email.
 */
export interface CalendarActor {
  system: "calendar";
}

/**
 * Unit 3.3 (done rules docs/done/lead-assignment.md 1-4): the lead assignment
 * rules (src/server/lead-rotation.ts, `assignByRules`), giving a lead that
 * has no rep to the next rep in the rotation. Its timeline row has no
 * `changedById`, `source: "rules"` and `actorLabel` "The assignment rules";
 * the new rep's bell notification names "the assignment rules" too. It may
 * only give an unassigned lead that isn't do not call a rep (the lead and
 * its organization), with one `assignment` row: never the status, do not
 * call, or any other field, and never a lead that already has a rep.
 * `triggeredById`: the person whose action made the lead (the importer, the
 * person adding it, the admin pressing "Assign unassigned leads"), or null
 * for an integration; the rules never notify that person of a lead they
 * were given (as a person taking a lead tells nobody).
 */
export interface RulesActor {
  system: "rules";
  triggeredById: string | null;
}

/** An integration acting without a session. */
export type SystemActor = JustCallActor | N8nActor | InstantlyActor | CrmActor | MailboxActor | CalendarActor | RulesActor;

export const CALENDAR_ACTOR: CalendarActor = Object.freeze({ system: "calendar" });
export const CALENDAR_ACTOR_LABEL = "Google Calendar";

export const JUSTCALL_ACTOR: JustCallActor = Object.freeze({ system: "justcall" });
export const INSTANTLY_ACTOR: InstantlyActor = Object.freeze({ system: "instantly" });
export const CRM_ACTOR: CrmActor = Object.freeze({ system: "crm" });

/** The lead columns the CRM's own removal may set (unit 2.12): the JustCall link, cleared. */
export const CRM_LEAD_COLUMNS: ReadonlySet<string> = new Set(["justcallContactId", "justcallExportedAt", "justcallExportedById"]);

/** The lead columns Instantly's webhook may set (unit 2.7). */
export const INSTANTLY_LEAD_COLUMNS: ReadonlySet<string> = new Set([
  "status",
  "doNotEmail",
  "doNotEmailReason",
  "doNotEmailAt",
  "doNotEmailById",
]);

/** The lead columns an N8N push may set (and only while they are empty; the caller checks that). */
export const N8N_LEAD_COLUMNS: ReadonlySet<string> = new Set([
  "personName",
  "contactRole",
  "phone",
  "workingEmail",
  "publishedEmailCandidate",
]);

/** The author shown for an integration's change: "JustCall", "N8N (workflow name)" or "Instantly". */
export function systemActorLabel(actor: SystemActor): string {
  if (actor.system === "crm") return CRM_ACTOR_LABEL;
  if (actor.system === "mailbox") return actor.label;
  if (actor.system === "calendar") return CALENDAR_ACTOR_LABEL;
  if (actor.system === "rules") return RULES_ACTOR_LABEL;
  return actor.system === "n8n" ? actor.label : actor.system === "instantly" ? "Instantly" : "JustCall";
}

/** `lead_status_history.actorLabel` for an integration's row: N8N's and Instantly's carry their name. */
function storedActorLabel(actor: SystemActor): string | null {
  return actor.system === "justcall" ? null : systemActorLabel(actor);
}

/** A person (signed in, approved) or an integration. */
export type Actor = CurrentUser | SystemActor;

/**
 * Unit 2.11: the key of `applyLeadChangeInTx`'s option that lets a call claim
 * an unassigned lead for the rep who made it. Not exported, so the only code
 * that can pass it is `claimLeadByCallInTx` below: everywhere else an
 * integration (JustCall included) still can't change the rep.
 */
const CALL_CLAIM: unique symbol = Symbol("callClaim");

/** What a call claim may do: give an unassigned lead (and its organization) to `repId`, nothing else. */
interface CallClaim {
  repId: string;
}

export function isSystemActor(actor: Actor): actor is SystemActor {
  return "system" in actor;
}

/** What `applyLeadChangeInTx` did, for `publishAppliedChange` after the commit. */
export interface AppliedLeadChange {
  previousAssignedRepId: string | null;
  /** The timeline row written, or null when the change changed nothing. */
  row: typeof leadStatusHistory.$inferSelect | null;
  /**
   * Unit 2.4b: other leads with the same phone that this change paused,
   * because it marked the lead do not call, or (unit 2.4d) gave a lead that
   * is already do not call a new phone (src/server/outreach.ts,
   * `pauseLeadsSharingPhone`). Each gets its own `lead.changed`.
   */
  paused?: PausedLead[];
  /**
   * Unit 2.12: removals from JustCall or Instantly this change queued (it
   * made the lead do not call, trashed, do not email or Email allowed = No);
   * `publishAppliedChange` asks for them to run after the response.
   */
  removals?: number;
  /**
   * Unit 3.1a (done rule tasks.md 4): the change made the lead do not call,
   * which cancelled this many of its open outreach tasks (one timeline row,
   * `cancelOutreachTasksInTx`). `publishAppliedChange` publishes
   * `task.changed` for them; the CSV import does it itself.
   */
  tasksCancelled?: { count: number; ownerIds: string[] };
  /**
   * Unit 3.2a (done rules notifications.md 1 and 3): people this change gave
   * a notification (the lead's new rep, when someone else assigned it; or a
   * Review item added with the change). `publishAppliedChange` publishes
   * `notification.changed` for them; the CSV import does it itself
   * (`notifiedBy`). Paused leads carry their own (`PausedLead.notified`).
   */
  notified?: string[];
  /**
   * Unit 3.7a-1 (done rules follow-up.md 1 and 3): what the follow-up engine
   * did with this change (src/server/follow-up.ts): steps added, done,
   * cancelled or moved to a new rep, and the lead moved at the end of a
   * track. `publishAppliedChange` publishes `task.changed` for them.
   */
  followUp?: FollowUpResult;
  /** Run 4, R08-C: the same click (`requestKey`) was already saved; nothing was changed. */
  duplicate?: boolean;
  /**
   * Unit 6.1 (done rules platform.md 1-3): owners of tasks the workflow rules
   * created for this change (src/server/workflow-rules.ts).
   * `publishAppliedChange` publishes `task.changed` for them; the people the
   * rules notified are in `notified` with the rest.
   */
  workflowTaskOwnerIds?: string[];
}

/**
 * The body of `writeLeadChange`, inside a transaction the caller owns: locks
 * the lead, checks the user may change it, applies `change`, bumps the
 * version and writes one timeline row. Publishing is left to the caller,
 * after its commit. The CSV import uses this to fill in existing leads inside
 * its own transaction (src/server/imports.ts), and so does the JustCall
 * webhook (src/server/justcall.ts, as `JUSTCALL_ACTOR`); everything else goes
 * through `writeLeadChange`.
 *
 * The change that turns the do-not-call flag on (from any path) also resolves
 * the lead's own open `dnc_phone` items (unit 2.3c) and pauses every other
 * lead outside Trash with the same phone (unit 2.4b, `pauseLeadsSharingPhone`);
 * so does a change that gives a lead that is already do not call a new phone
 * (unit 2.4d): those come back in `paused` for the caller to publish.
 */
export async function applyLeadChangeInTx(
  tx: Tx,
  user: Actor,
  leadId: string,
  change: LeadChange,
  options: {
    /**
     * Only for the CSV import: a file may say not to call an organization
     * that belongs to another rep. Setting the flag only protects people
     * (done rules 2 and 5), so it is allowed on any lead, and the change may
     * then set nothing but `doNotCall` (anything else throws).
     */
    doNotCallOnly?: boolean;
    /**
     * Only for `clearDoNotCall` (src/server/do-not-call.ts, unit 1.7): the one
     * change allowed to turn the sticky do-not-call flag off. Admins only;
     * anyone else gets ForbiddenError here as well as in the caller.
     */
    clearDoNotCall?: boolean;
    /**
     * Only for `clearDoNotEmail` (src/server/do-not-email.ts, unit 2.7): the
     * one change allowed to turn the sticky do-not-email mark off. Admins
     * only; anyone else (Instantly included) gets ForbiddenError here.
     */
    clearDoNotEmail?: boolean;
    /** Only from `claimLeadByCallInTx` (unit 2.11); see `CALL_CLAIM`. */
    [CALL_CLAIM]?: CallClaim;
    /**
     * Unit 3.7a-1 (done rule follow-up.md 1): this change logs a call outcome
     * (since unit 3.7e, rule 1a: any person's status change, note or not,
     * `changeStatusAs`, except Undo; or a JustCall disposition,
     * src/server/justcall.ts), so the follow-up engine starts, advances or
     * replaces the lead's track. Without it (imports, Instantly, the
     * calendar, the CRM's own moves, Undo) a change can still stop the track
     * (a yes, do not call, Trash, Closed for now, Meeting booked, Missed
     * meeting) and hand its open step to a new rep.
     */
    outcome?: OutcomeLog;
    /**
     * Run 4, R08-C: the id the browser gave one click on an outcome button
     * (`changeStatusAs`). Under the lead's row lock, a click already saved
     * for this lead (a double click, a retried request) changes nothing:
     * no row, no version, no follow-up (`duplicate: true`). The row this
     * change writes carries it (`lead_status_history.request_key`).
     */
    requestKey?: string;
  } = {},
): Promise<AppliedLeadChange> {
  if (!isUuid(leadId)) throw new NotFoundError();
  if (options.requestKey !== undefined && !isUuid(options.requestKey)) throw new InvalidInputError("That click couldn't be read. Try again.");
  const system = isSystemActor(user);
  if (options.clearDoNotCall && (system || user.role !== "admin")) {
    throw new ForbiddenError("Only admins can clear do not call.");
  }
  if (options.clearDoNotEmail && (system || user.role !== "admin")) {
    throw new ForbiddenError("Only admins can clear do not email.");
  }
  const [current] = await tx
    .select({ lead: leads, orgDeletedAt: organizations.deletedAt, orgName: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("update", { of: leads })
    .limit(1);
  if (!current || current.lead.deletedAt || current.orgDeletedAt) throw new NotFoundError();
  const lead = current.lead;
  // An integration acts for the rep who made the call; it has no session to check.
  if (!system && !options.doNotCallOnly && !canEditLead(user, lead.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can change it.");
  }
  if (options.requestKey) {
    // R08-C: the lock above makes a second request with the same click wait for the first to commit;
    // then it sees the first one's row here and does nothing.
    const [seen] = await tx
      .select({ id: leadStatusHistory.id })
      .from(leadStatusHistory)
      .where(and(eq(leadStatusHistory.leadId, leadId), eq(leadStatusHistory.requestKey, options.requestKey)))
      .limit(1);
    if (seen) return { previousAssignedRepId: lead.assignedRepId, row: null, duplicate: true };
  }

  const { set, history, organizationRep } = change(lead);
  // Unit 4.3b (done rule lead-source.md 4): where a lead came from is set when it is created; afterwards only
  // an admin corrects it (src/server/lead-source.ts, and a merge filling an Unknown survivor). No integration does.
  if (("source" in set || "sourceDetail" in set || "sourceSetById" in set) && (system || user.role !== "admin")) {
    throw new ForbiddenError("Only admins can change where a lead came from.");
  }
  if (options.doNotCallOnly && (organizationRep !== undefined || Object.keys(set).some((k) => k !== "doNotCall"))) {
    throw new Error("A do-not-call-only change may only set doNotCall.");
  }
  const changesRep = organizationRep !== undefined || "assignedRepId" in set;
  const callClaim = options[CALL_CLAIM];
  const byRules = system && user.system === "rules";
  if (byRules) {
    // Unit 3.3 (done rule lead-assignment.md 4): the rules give an unassigned
    // lead that isn't do not call a rep, lead and organization alike, and
    // change nothing else. (Paused and Trash are checked by `assignByRules`
    // under this same lock; a lead in Trash is refused above.)
    const onlyTheRule =
      lead.assignedRepId === null &&
      !lead.doNotCall &&
      Object.keys(set).length === 1 &&
      typeof set.assignedRepId === "string" &&
      organizationRep === set.assignedRepId &&
      history?.kind === "assignment";
    if (!onlyTheRule) throw new ForbiddenError("The assignment rules can only give an unassigned lead a rep.");
  } else if (changesRep && callClaim) {
    // Unit 2.11: a call claims an unassigned lead for the rep who made it, and
    // nothing more: no other column, no lead that has a rep or is do not call.
    const onlyTheClaim =
      lead.assignedRepId === null &&
      !lead.doNotCall &&
      Object.keys(set).every((k) => k === "assignedRepId") &&
      set.assignedRepId === callClaim.repId &&
      organizationRep === callClaim.repId &&
      history?.kind === "assignment";
    if (!onlyTheClaim) throw new ForbiddenError("A call can only claim an unassigned lead for the rep who made it.");
  } else if (system && changesRep) {
    // An integration never changes who the lead belongs to (JustCall acts for
    // the rep who called; N8N only adds information), except through the call
    // claim above.
    throw new ForbiddenError("An integration can't change the rep.");
  }
  // N8N (unit 2.5, done rule n8n.md 1): notes and the contact's fields only.
  if (system && user.system === "n8n") {
    const refused = Object.keys(set).filter((k) => !N8N_LEAD_COLUMNS.has(k));
    if (refused.length) throw new ForbiddenError(`N8N can't change ${refused.join(", ")}.`);
    if (history && history.kind !== "note" && history.kind !== "edit") {
      throw new ForbiddenError("N8N can only add notes and fill empty fields.");
    }
  }
  // Instantly (unit 2.7, done rules instantly.md 3 and 4): the status by the
  // mapping and the do-not-email mark only; never do not call, set or cleared.
  if (system && user.system === "instantly") {
    const refused = Object.keys(set).filter((k) => !INSTANTLY_LEAD_COLUMNS.has(k));
    if (refused.length) throw new ForbiddenError(`Instantly can't change ${refused.join(", ")}.`);
    if (set.status === "do_not_call") throw new ForbiddenError("Instantly can't mark a lead do not call.");
    if (set.doNotEmail === false) throw new ForbiddenError("Only admins can clear do not email.");
    if (history && !["note", "status_change", "instantly_event"].includes(history.kind ?? "")) {
      throw new ForbiddenError("Instantly can only record email events and move the status.");
    }
  }
  // The CRM's own removal (unit 2.12): clears the JustCall link and records the removal, nothing else.
  if (system && user.system === "crm") {
    const refused = Object.keys(set).filter((k) => !CRM_LEAD_COLUMNS.has(k) || set[k as keyof typeof set] != null);
    if (refused.length) throw new ForbiddenError(`The CRM's automatic removal can't change ${refused.join(", ")}.`);
    if (history && history.kind !== "outreach_removed") {
      throw new ForbiddenError("The CRM's automatic removal can only record a removal.");
    }
  }
  // An email that arrived (unit 5.4, done rule email-replies.md 6): one timeline row, nothing else changes.
  if (system && user.system === "mailbox") {
    if (Object.keys(set).length || organizationRep !== undefined) throw new ForbiddenError("An incoming email can't change the lead.");
    if (history && history.kind !== "email_received") throw new ForbiddenError("An incoming email can only add itself to the timeline.");
  }
  // A meeting changed in Google Calendar (unit 5.6, done rule meetings.md 3): the agreed time and one row, nothing else.
  if (system && user.system === "calendar") {
    if (Object.keys(set).some((k) => k !== "agreedTime") || organizationRep !== undefined) {
      throw new ForbiddenError("Google Calendar can only move the agreed time.");
    }
    if (history && history.kind !== "meeting") throw new ForbiddenError("Google Calendar can only record a change to a meeting.");
  }
  if (!history) return { previousAssignedRepId: lead.assignedRepId, row: null };

  // Sticky: nothing clears the do-not-call flag once set (docs/architecture.md),
  // except an admin's "Clear do not call" (unit 1.7).
  const doNotCall = options.clearDoNotCall ? false : lead.doNotCall || Boolean(set.doNotCall);
  // Unit 2.7: do not email is sticky the same way; only an admin's "Clear do
  // not email" turns it off. The first mark's reason and time are kept.
  const doNotEmail = options.clearDoNotEmail ? false : lead.doNotEmail || Boolean(set.doNotEmail);
  const keepFirstMark =
    lead.doNotEmail && !options.clearDoNotEmail
      ? { doNotEmailReason: lead.doNotEmailReason, doNotEmailAt: lead.doNotEmailAt, doNotEmailById: lead.doNotEmailById }
      : {};
  await tx
    .update(leads)
    .set({
      ...set,
      ...keepFirstMark,
      doNotCall,
      doNotEmail,
      // Unit 3.10 (several-contacts.md 6): who asked not to be called goes with the flag.
      ...(options.clearDoNotCall ? { doNotCallContactId: null } : {}),
      version: lead.version + 1,
      updatedAt: new Date(),
    })
    .where(eq(leads.id, leadId));
  // Unit 3.10 (several-contacts.md 2): the lead's person, role, phone and working email mirror its primary
  // contact, so a change to them by any path (Edit details, "Use as working email", "Add email", an email
  // given with an outcome, the import's or N8N's fill) updates the primary contact in this transaction.
  if (touchesPrimary(set)) {
    await mirrorLeadToPrimaryInTx(tx, { ...lead, ...set } as typeof leads.$inferSelect, set, system ? null : user.id);
  }
  if (organizationRep !== undefined) {
    await tx
      .update(organizations)
      .set({ assignedRepId: organizationRep, updatedAt: new Date() })
      .where(eq(organizations.id, lead.organizationId));
  }
  const [row] = await tx
    .insert(leadStatusHistory)
    // The entry that turns the flag on is the one the Do Not Call section reads.
    .values({
      ...history,
      ...(system ? { source: user.system, actorLabel: storedActorLabel(user) } : {}),
      leadId,
      changedById: system ? null : user.id,
      marksDoNotCall: !lead.doNotCall && doNotCall,
      // Unit 3.7e: the status change that logged a call outcome (the Nurture page's "Outcome logged").
      logsOutcome: Boolean(options.outcome) && history.kind === "status_change",
      // R08-C: the click that made this change, so the same click again changes nothing.
      ...(options.requestKey ? { requestKey: options.requestKey } : {}),
    })
    .returning();
  // Unit 6.3 (done rule platform.md 7): the audit row of this change, in this transaction.
  await auditLeadChangeInTx(tx, system ? { system: user.system, label: systemActorLabel(user) } : user, {
    triggeredById: system && user.system === "rules" ? user.triggeredById : null,
    before: lead,
    after: { ...lead, ...set, ...keepFirstMark, doNotCall, doNotEmail },
    row,
    organizationName: current.orgName,
    organizationRepChanged: organizationRep !== undefined,
  });
  // Unit 6.2 (done rule platform.md 6): the webhooks' delivery rows, in this
  // transaction, with the lead as it is now (before the follow-up engine
  // below, whose own status moves announce themselves in `moveStatus`).
  // Nothing is posted here; the `webhooks.deliver` job does that.
  if (set.status !== undefined && set.status !== lead.status) {
    await webhookLeadChangedInTx(tx, "lead.status_changed", leadId, {
      previous_status: lead.status,
      logs_outcome: row.logsOutcome,
    });
  }
  if ("assignedRepId" in set && set.assignedRepId && set.assignedRepId !== lead.assignedRepId) {
    await webhookLeadChangedInTx(tx, "lead.rep_assigned", leadId, { previous_assigned_rep_id: lead.assignedRepId });
  }
  // Unit 3.2a (done rule notifications.md 1(a)): a lead given to someone by
  // another person tells them, in this transaction. Every change to an
  // existing lead's rep passes here (the record, the slide-over, bulk assign,
  // the CSV import). A person taking it for themselves tells nobody, and nor
  // does a call claiming it for the rep who made or took it: their own call
  // gave it to them ("Assigned to … by their call"), whoever's action applied
  // it (JustCall's webhook, or a person attaching the call from Review).
  const assignment = { leadId, repId: "assignedRepId" in set ? (set.assignedRepId ?? null) : lead.assignedRepId, previousRepId: lead.assignedRepId };
  const assignedNotified = callClaim
    ? []
    : byRules
      ? // Unit 3.3 (done rule lead-assignment.md 3): the new rep is told, by "the assignment rules".
        await notifyLeadsAssignedByRulesInTx(tx, [assignment], user.triggeredById)
      : await notifyLeadsAssignedInTx(tx, [assignment], system ? null : user.id);
  // Unit 4.5b (done rule reporting.md 16): a person's logged move to Meeting booked or Won (`options.outcome`:
  // every person's status change except Undo; never an import, an integration, the assignment rules or the
  // follow-up engine, all system actors) tells the rest of the team, in this transaction, once per change (a
  // repeat of the same status isn't a move). Won joins through `CELEBRATED_STATUSES` (src/lib/notifications.ts).
  const celebrated =
    !system && options.outcome && row.kind === "status_change" && isCelebratedMove(row.fromStatus, row.toStatus)
      ? await notifyCelebrationInTx(tx, { leadId, actorId: user.id, celebrated: row.toStatus })
      : [];
  const notified = [...new Set([...assignedNotified, ...celebrated])];
  // Unit 3.7a-1 (done rules follow-up.md 1 and 3): the follow-up engine, under
  // this lock and in this transaction, before do not call cancels the lead's
  // other outreach tasks below (so the track's own row names its step).
  const followUp = await followUpAfterChangeInTx(tx, {
    leadId,
    before: lead,
    outcome: options.outcome,
    actorUserId: system ? null : user.id,
    // Unit 3.27: only an outcome logged as a status change completes or sets a default next step.
    statusLogged: row.logsOutcome,
  });
  const followed = followUp ? { followUp } : {};
  const markedNow = !lead.doNotCall && doNotCall;
  let tasksCancelled: AppliedLeadChange["tasksCancelled"] | null = null;
  if (markedNow) {
    // Unit 2.3c: a lead paused because its phone is a do-not-call lead's
    // number is now do not call itself, which settles that question; the flag
    // keeps it from being contacted from here on (src/server/outreach.ts).
    const now = new Date();
    await tx
      .update(reviewItems)
      .set({ resolvedAt: now, resolvedById: system ? null : user.id, updatedAt: now })
      .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, "dnc_phone"), isNull(reviewItems.resolvedAt)));
    // Unit 3.1a (done rule tasks.md 4): every path that turns the flag on
    // passes here (a status change or "Mark do not call", the CSV import's
    // flag, a JustCall disposition), so this is where the lead's open Call
    // back, Send info and Follow up tasks are cancelled, with one timeline
    // row by the same author, just after this change's row.
    tasksCancelled = await cancelOutreachTasksInTx(tx, {
      leadId,
      status: row.toStatus,
      changedById: row.changedById,
      source: row.source,
      actorLabel: row.actorLabel,
    });
  }
  const cancelled = tasksCancelled ? { tasksCancelled } : {};
  // Unit 6.1 (done rules platform.md 1-3): the workflow rules this change triggers (a status entered, a new
  // rep, a reopen), in this transaction and under this lock, after the change, its row and the follow-up
  // engine's move. Their actions (bell, task, tag) never come back here, so they can't trigger a rule.
  const statusAfterChange = set.status ?? lead.status;
  const moveRow = followUp?.moveRow ?? null;
  const statusFinal = moveRow ? moveRow.toStatus : statusAfterChange;
  // Statuses the lead entered that it wasn't in before the change (No answer logged on a Closed for now lead that the
  // follow-up puts straight back in Closed for now entered No answer only).
  const statusesEntered: LeadStatus[] = [];
  if (statusAfterChange !== lead.status) statusesEntered.push(statusAfterChange);
  if (moveRow && moveRow.fromStatus !== moveRow.toStatus && moveRow.toStatus !== lead.status && !statusesEntered.includes(moveRow.toStatus)) {
    statusesEntered.push(moveRow.toStatus);
  }
  const workflow = await runWorkflowRulesInTx(tx, {
    leadId,
    historyId: row.id,
    at: row.createdAt,
    facts: {
      statusesEntered,
      repBefore: lead.assignedRepId,
      repAfter: assignment.repId,
      reopened: isReopen(lead.status, statusFinal),
    },
  });
  if (workflow?.notified.length) notified.push(...workflow.notified);
  const told = notified.length ? { notified: [...new Set(notified)] } : {};
  const ruled = workflow?.taskOwnerIds.length ? { workflowTaskOwnerIds: workflow.taskOwnerIds } : {};
  // Unit 2.4d (user decision 2026-12-20, option "b"): a lead that was already
  // do not call and stays so, given a new phone by any path (the record's
  // Edit, a CSV import or N8N filling an empty phone). Its own open
  // `dnc_phone` item, if any, is left as it is.
  const phoneGiven = lead.doNotCall && doNotCall && typeof set.phone === "string" && set.phone !== lead.phone;
  if (markedNow || phoneGiven) {
    // Unit 2.4b (and 2.4d): every other lead with this phone (outside Trash,
    // not do not call itself) is paused until a person resolves its own
    // Review item, so nothing calls or exports the number under another
    // lead's name.
    const paused = await pauseLeadsSharingPhone(tx, {
      leadId,
      organizationId: lead.organizationId,
      organizationName: current.orgName,
      phone: set.phone !== undefined ? set.phone : lead.phone,
      markedById: system ? null : user.id,
      markedByName: system ? systemActorLabel(user) : (displayName(user) ?? "Someone"),
      // N8N can't turn the flag on (refused above); JustCall and people can.
      // N8N can give a do-not-call lead a phone (an empty one, done rule n8n.md 4).
      // Instantly can do neither (refused above); typed for completeness.
      via:
        (markedNow && row.source === "n8n") ||
        row.source === "instantly" ||
        row.source === "crm" ||
        row.source === "mailbox" ||
        row.source === "calendar" ||
        row.source === "rules"
          ? "manual"
          : row.source,
      cause: markedNow ? "mark" : "phone_change",
      at: row.createdAt,
    });
    const removals = await queueRemovalsForChange(tx, user, lead, set, markedNow);
    if (paused.length) {
      return { previousAssignedRepId: lead.assignedRepId, row, paused, ...(removals ? { removals } : {}), ...cancelled, ...told, ...followed, ...ruled };
    }
    return { previousAssignedRepId: lead.assignedRepId, row, ...(removals ? { removals } : {}), ...cancelled, ...told, ...followed, ...ruled };
  }
  const removals = await queueRemovalsForChange(tx, user, lead, set, markedNow);
  return { previousAssignedRepId: lead.assignedRepId, row, ...(removals ? { removals } : {}), ...cancelled, ...told, ...followed, ...ruled };
}

/**
 * Unit 3.2a: everyone a change notified, its own (`notified`) and its paused
 * leads' (their `dnc_phone` Review items). `publishAppliedChange` publishes
 * them; so does the CSV import, which publishes `leads.imported` instead.
 */
export function notifiedBy(outcome: AppliedLeadChange): string[] {
  return [...(outcome.notified ?? []), ...(outcome.paused ?? []).flatMap((p) => p.notified ?? [])];
}

/**
 * Unit 3.2a: adds people a Review item added next to this change notified
 * (rule 1(b)), so `publishAppliedChange` tells them after the commit, as it
 * does `removals` (src/server/organizations.ts, src/server/justcall.ts).
 */
export function addNotified(outcome: AppliedLeadChange, userIds: string[]): void {
  if (userIds.length) outcome.notified = [...(outcome.notified ?? []), ...userIds];
}

/** Unit 3.2a: who a notification says did it: the person, or the integration by name ("JustCall"). */
export function notificationActorOf(actor: Actor): NotificationActor {
  return isSystemActor(actor) ? labelActor(systemActorLabel(actor)) : personActor(actor.id);
}

/**
 * Unit 2.12 (done rule phase2-followups.md 3): a change that blocks the lead
 * queues its removal from JustCall and its Instantly campaigns, in the same
 * transaction (the API calls run after the response; src/server/outreach-removals.ts):
 *  - marked do not call, or moved to Trash: JustCall and Instantly;
 *  - marked do not email by a person, or Email allowed set to No: Instantly.
 *    (Instantly's own unsubscribe already takes the address out of its
 *    campaigns, unit 2.7; that follow-up records its removal itself.)
 * Paused leads are queued where they are paused (`pauseLeadsSharingPhone`).
 */
async function queueRemovalsForChange(
  tx: Tx,
  user: Actor,
  before: typeof leads.$inferSelect,
  set: Partial<typeof leads.$inferInsert>,
  markedNow: boolean,
): Promise<number> {
  const trashed = !before.deletedAt && set.deletedAt instanceof Date;
  const reason: RemovalReason | null = markedNow ? "do_not_call" : trashed ? "trashed" : null;
  let queued = reason ? await queueOutreachRemovalsInTx(tx, [before.id], reason) : 0;
  const byInstantly = isSystemActor(user) && user.system === "instantly";
  const emailReason: RemovalReason | null =
    !before.doNotEmail && set.doNotEmail === true && !byInstantly
      ? "do_not_email"
      : before.emailAllowed !== "no" && set.emailAllowed === "no"
        ? "email_not_allowed"
        : null;
  if (emailReason && !reason) queued += await queueOutreachRemovalsInTx(tx, [before.id], emailReason, { targets: ["instantly"] });
  return queued;
}

/**
 * Locks the lead, checks the user may change it, applies `apply`, writes one
 * timeline row and bumps the version, all in one transaction; then publishes
 * the change.
 */
export async function writeLeadChange(
  db: Database,
  user: CurrentUser,
  leadId: string,
  apply: LeadChange,
  {
    alsoTask,
    inTx,
    ...options
  }: {
    clearDoNotCall?: boolean;
    /** Unit 3.7a-1: the change logs a call outcome (see `applyLeadChangeInTx`). */
    outcome?: OutcomeLog;
    /**
     * Unit 3.1a (done rule tasks.md 3): a task to add in the same
     * transaction, after the change (the note form's and "Change status with
     * a note"'s "Also add a task"). If it is refused, nothing is saved.
     */
    alsoTask?: ParsedTask;
    /**
     * Unit 5.6: more work in the same transaction, after the change, under
     * the lead's row lock (a meeting's own row, src/server/meetings.ts). If it
     * throws, nothing is saved.
     */
    inTx?: (tx: Tx, outcome: AppliedLeadChange) => Promise<void>;
    /** Run 4, R08-C: the outcome button's click id (see `applyLeadChangeInTx`). */
    requestKey?: string;
    /** Unit 8.2: runs first in the transaction, before the change; it may lock the lead and throw to refuse. */
    before?: (tx: Tx) => Promise<void>;
  } = {},
): Promise<WriteResult> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const { before, ...changeOptions } = options;
  const { outcome, task } = await db.transaction(async (tx) => {
    if (before) await before(tx);
    const outcome = await applyLeadChangeInTx(tx, user, leadId, apply, changeOptions);
    // R08-C: a click already saved adds nothing else either (no task, no extra rows).
    if (outcome.duplicate) return { outcome, task: null };
    const task = alsoTask ? await createTaskInTx(tx, user, leadId, alsoTask, { afterLeadChange: Boolean(outcome.row) }) : null;
    if (inTx) await inTx(tx, outcome);
    return { outcome, task };
  });
  const result = await publishAppliedChange(db, user, leadId, outcome);
  if (task) publishTaskChange(task.change);
  // Unit 3.7a-1: whether the follow-up engine changed anything (a step or a track), so the
  // status toast knows Undo couldn't put it back.
  return { ...result, followUpChanged: Boolean(outcome.followUp), ...(outcome.duplicate ? { duplicate: true } : {}) };
}

/**
 * After the transaction that ran `applyLeadChangeInTx` has committed: reads
 * the lead as it now is and publishes the change to open screens (the second
 * half of `writeLeadChange`). Editing an organization's details uses it after
 * its own transaction (src/server/organizations.ts).
 */
export async function publishAppliedChange(
  db: Database,
  user: Actor,
  leadId: string,
  outcome: AppliedLeadChange,
  {
    trashed = false,
  }: {
    /**
     * The lead was just moved to Trash (src/server/trash.ts, unit 1.7): it is
     * read even though it is deleted, and everyone who could see it is told
     * to drop it (`eventForViewer` turns the event into `lead.hidden`).
     */
    trashed?: boolean;
  } = {},
): Promise<WriteResult> {
  // Unit 2.12: removals this change queued (its own, or its paused leads') run after the response.
  if (outcome.removals || outcome.paused?.length) kickOutreachRemovals();
  try {
    return await publishLeadEvents(db, user, leadId, outcome, trashed);
  } finally {
    // Unit 3.2a: whoever this change (or its paused leads' Review items) gave a
    // notification counts their bell again: one event, after the lead's own,
    // and even if the lead can no longer be read.
    publishNotificationsChanged(notifiedBy(outcome));
  }
}

/** The body of `publishAppliedChange`: the lead's events and its paused leads'. */
async function publishLeadEvents(
  db: Database,
  user: Actor,
  leadId: string,
  outcome: AppliedLeadChange,
  trashed: boolean,
): Promise<WriteResult> {
  const summary = await loadSummary(db, leadId, { includeDeleted: trashed });
  if (!summary) throw new NotFoundError();
  if (!outcome.row) {
    await publishFollowUp(db, leadId, outcome.followUp, { publishMove: true });
    return { lead: summary, change: null, previousAssignedRepId: outcome.previousAssignedRepId };
  }

  const change: ChangeEntry = {
    id: outcome.row.id,
    leadId,
    organizationName: summary.organizationName,
    kind: outcome.row.kind,
    fromStatus: outcome.row.fromStatus,
    toStatus: outcome.row.toStatus,
    note: outcome.row.note,
    // JustCall's change has no author; screens show its source ("JustCall").
    // N8N's is named by its workflow: "N8N (Prospect research)" (unit 2.5).
    // Instantly's is "Instantly" (unit 2.7).
    actorName: isSystemActor(user) ? storedActorLabel(user) : displayName(user),
    source: outcome.row.source,
    at: outcome.row.createdAt.toISOString(),
  };
  publishLeadChange({
    lead: summary,
    change,
    previousAssignedRepId: outcome.previousAssignedRepId,
    ...(trashed ? { trashed: true } : {}),
  });
  // Unit 3.1a: the change made the lead do not call and cancelled its open outreach tasks.
  if (outcome.tasksCancelled) {
    publishTaskChange({ leadId, leadAssignedRepId: summary.assignedRepId, ownerIds: outcome.tasksCancelled.ownerIds });
  }
  // Unit 6.1: tasks the workflow rules created for this change.
  if (outcome.workflowTaskOwnerIds?.length) {
    publishTaskChange({ leadId, leadAssignedRepId: summary.assignedRepId, ownerIds: outcome.workflowTaskOwnerIds });
  }
  // Unit 3.7a-1: steps the follow-up engine added, finished, cancelled or moved, and the engine's own row
  // when it moved the lead (the lead's own event, above, already carries the status; this brings the
  // CRM's row, "… Moved to Closed for now.", to Today's "What changed" live too).
  try {
    await publishFollowUp(db, leadId, outcome.followUp, { publishMove: true });
  } catch (error) {
    console.error(`The follow-up steps on lead ${leadId} were saved but couldn't be published live.`, error);
  }
  // Unit 2.4b: the leads this change paused, so their open screens hide Call
  // and Export at once. Their pause is saved either way; a lead that can't be
  // published (moved to Trash since the commit) only misses the live update.
  for (const paused of outcome.paused ?? []) {
    try {
      // Their reps' notifications go out with this change's (`notifiedBy`), above.
      await publishAppliedChange(db, user, paused.leadId, { previousAssignedRepId: paused.previousAssignedRepId, row: paused.row });
    } catch (error) {
      console.error(`The pause on lead ${paused.leadId} was saved but couldn't be published live.`, error);
    }
  }
  return { lead: summary, change, previousAssignedRepId: outcome.previousAssignedRepId };
}

function cleanNote(note: string | null | undefined): string | null {
  if (note == null) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;
  if (trimmed.length > NOTE_MAX) throw new InvalidInputError(`Notes can be up to ${NOTE_MAX} characters.`);
  return trimmed;
}

/**
 * How a person's status change was made (unit 3.7e, done rules follow-up.md
 * 1a and 1b). Every one of them counts as that person's log of the outcome,
 * note or not, except Undo:
 *  - `log`: the record's and slide-over's "Change status with a note" (which
 *    the Status field opens), the board's Move to and its drag. An outcome
 *    that matters to the follow-up may be logged again with the status the
 *    lead already has, with or without a note ("Sehar logged No answer again").
 *  - `bulk`: a list's bulk change. A lead that already has the status isn't
 *    changed, so nothing is logged on it (no row, no follow-up).
 *  - `undo`: the toast's Undo, which puts the status back after a change that
 *    didn't touch the follow-up (the toast offers no Undo otherwise). It logs
 *    no outcome: putting a status back is not a call's result, and logging it
 *    would move the track on (No answer put back would count as another try).
 */
type StatusChangeHow = "log" | "bulk" | "undo";

async function changeStatusAs(
  db: Database,
  user: CurrentUser,
  leadId: string,
  toStatus: LeadStatus,
  note: string | null,
  {
    how,
    alsoTask,
    agreedTime,
    inTx,
    requestKey,
    email,
    requestNeedsAddress = false,
    decisionMaker,
    askedBy,
    before,
  }: {
    how: StatusChangeHow;
    /** Unit 8.2: runs first in the change's transaction (see `StatusChangeOptions.before`). */
    before?: (tx: Tx) => Promise<void>;
    /** Unit 3.10 (several-contacts.md 4): Not connected's "Who decides?" answer, read (`planDecisionMaker`). */
    decisionMaker?: DecisionMakerPlan;
    /** Unit 3.10 (rule 6): the contact who asked not to be called, with Do not call. */
    askedBy?: ContactView;
    /**
     * R05-E (sales-small-fixes.md 2): Email requested logged with the status
     * controls (`changeLeadStatusReporting`) must come with an address when
     * the lead has no working email.
     */
    requestNeedsAddress?: boolean;
    alsoTask?: ParsedTask;
    agreedTime?: Date;
    inTx?: (tx: Tx) => Promise<void>;
    /** Run 4, R08-C: the outcome button's click id; the same click twice is saved once. */
    requestKey?: string;
    /**
     * Run 4, R08: the address the outcome buttons ask for with Email requested
     * and Meeting booked when the lead has no working email (already read
     * with Edit's rules, `parseOutcomeEmail`). Saved as the working email in
     * the same transaction, with its own "edit" row.
     */
    email?: string;
  },
): Promise<StatusChangeResult> {
  if (!isLeadStatus(toStatus)) throw new InvalidInputError("Choose one of the listed statuses.");
  // Unit 3.18 (done rule requested-more-info.md 1) and R08: Requested more info can't be chosen any more.
  if (!isChoosableStatus(toStatus) && how !== "undo") {
    throw new InvalidInputError(`${statusLabel(toStatus)} is no longer used. Choose Email requested instead.`);
  }
  // Unit 3.7e (done rule follow-up.md 1a; was 3.7a-1's "with a note"): a
  // person's status change logs the outcome, note or not, so the follow-up
  // engine starts, advances, replaces or stops the lead's track. Integrations,
  // imports and the CRM's own moves never come through here.
  const outcome: OutcomeLog | undefined = how === "undo" ? undefined : { at: new Date(), byUserId: user.id };
  // Callback requested carries the agreed time (rule 8); unit 3.7c: Meeting booked carries the meeting time.
  const withTime = carriesAgreedTime(toStatus) && agreedTime ? { agreedTime } : {};
  // R08: the address given with the outcome becomes the working email when the lead has none.
  const givenEmail = email && carriesEmail(toStatus) ? email : undefined;
  let emailSet: string | null = null;
  let duplicateNotified: string[] = [];
  const withEmail = (lead: typeof leads.$inferSelect): Partial<typeof leads.$inferInsert> => {
    if (!givenEmail) return {};
    const current = lead.workingEmail?.trim();
    if (current) {
      if (current.toLowerCase() === givenEmail.toLowerCase()) return {};
      throw new InvalidInputError(`This lead already has a working email (${current}). Use Edit details to change it.`);
    }
    emailSet = givenEmail;
    return { workingEmail: givenEmail };
  };
  const afterChange = async (tx: Tx) => {
    if (emailSet) {
      if ((await unsubscribedAddresses(tx, [emailSet])).size) {
        throw new AddressUnsubscribedError(
          `${emailSet} unsubscribed: a lead with this address is marked do not email, so the CRM won't make it the working email.`,
        );
      }
      const [now] = await tx.select({ status: leads.status }).from(leads).where(eq(leads.id, leadId)).limit(1);
      await tx.insert(leadStatusHistory).values({
        leadId,
        kind: "edit",
        fromStatus: now?.status ?? toStatus,
        toStatus: now?.status ?? toStatus,
        changedById: user.id,
        source: "manual",
        note: `set the working email to ${emailSet} (given with ${statusLabel(toStatus)})`,
      });
      // Unit 3.4a (duplicates.md 1): a working email saved by hand is compared with the other organizations.
      duplicateNotified = (await checkLeadForDuplicates(tx, leadId, user)).notified;
    }
    if (inTx) await inTx(tx);
  };
  // Unit 3.10 (several-contacts.md 4): the "Who decides?" contact is written after the outcome's row, in its
  // transaction, and that row names it; anything it changed besides (a first contact becoming the primary)
  // is published after the commit.
  let decisionApplied: AppliedLeadChange | null = null;
  const afterChangeWithContacts = async (tx: Tx, applied: AppliedLeadChange) => {
    if (decisionMaker && applied.row) decisionApplied = await recordDecisionMakerInTx(tx, user, leadId, decisionMaker, applied.row.id);
    await afterChange(tx);
  };
  // The lines the outcome's row adds for them ("Who decides: Jane Doe (Decision maker)", "Asked by: …").
  const contactLines = (lead: typeof leads.$inferSelect): string[] => [
    ...(decisionMaker ? [`Who decides: ${decisionMaker.label}`] : []),
    ...(askedBy && !lead.doNotCall ? [`Asked by: ${contactWithRole(askedBy)}`] : []),
  ];
  const withLines = (text: string | null, lead: typeof leads.$inferSelect) => [text, ...contactLines(lead)].filter(Boolean).join("\n") || null;
  const contactOf = (lead: typeof leads.$inferSelect) =>
    decisionMaker?.existing?.id ?? (askedBy && !lead.doNotCall ? askedBy.id : null);
  const result = await writeLeadChange(
    db,
    user,
    leadId,
    (lead) => {
      // R05-E (sales-small-fixes.md 2): a person logging Email requested on a lead with no working email gives
      // the address with it, so the request doesn't start blocked. The outcome buttons ask first; this refuses a
      // call that skips them (the board's Move to included). Undo, bulk changes and a meeting cancellation's
      // answer don't pass `requestNeedsAddress`, and are left as they were.
      if (requestNeedsAddress && toStatus === "email_requested" && how === "log" && !givenEmail && !lead.workingEmail?.trim()) {
        throw new InvalidInputError(EMAIL_REQUESTED_NEEDS_ADDRESS);
      }
      const emailChange = withEmail(lead);
      if (lead.status === toStatus) {
        // Unit 3.7a-1: an outcome logged again ("No answer" on the Day 3
        // call): one row that says so, "Sehar logged No answer again". Unit
        // 3.7e (rule 1a): from "Change status with a note", note or not.
        if (REPEATABLE_OUTCOMES.has(toStatus) && (note || how === "log")) {
          return {
            set: { ...withTime, ...emailChange },
            history: {
              kind: "status_change",
              fromStatus: lead.status,
              toStatus,
              note: withLines(note, lead),
              source: "manual",
              contactId: contactOf(lead),
            },
          };
        }
        // Otherwise the status it already has: nothing to change. A note sent
        // with it is kept as a plain note, not a "moved it from X to X" entry.
        // (No address is saved here, so none is reported as set: the outcome
        // buttons' Email requested and Meeting booked are repeatable, above.)
        emailSet = null;
        // Unit 3.10: a "Who decides?" answer on a lead already Not connected is kept as a note that names the contact.
        if (!note && !decisionMaker) return { set: {}, history: null };
        return {
          set: {},
          history: {
            kind: "note",
            fromStatus: lead.status,
            toStatus: lead.status,
            note: withLines(note, lead),
            source: "manual",
            contactId: decisionMaker?.existing?.id ?? null,
          },
        };
      }
      // Run 3 (R04): Meeting booked logged with no meeting time (the board's Move to and drag, a bulk change)
      // means no meeting time is known. An agreed time left from before (a callback's, say) isn't this meeting's
      // time, so it is cleared, and said so on the same row; otherwise Meetings, Today and the meetings job would
      // read it as the meeting (a pending slot, or a missed invitation when it has passed). Undo keeps it.
      const stale = how !== "undo" && !agreedTime ? clearStaleAgreedTime(toStatus, lead.agreedTime) : { set: {}, line: null };
      const rowNote = stale.line ? [note, stale.line].filter(Boolean).join("\n") : note;
      return {
        set: {
          status: toStatus,
          // Sticky: once do-not-call, always do-not-call (docs/architecture.md).
          doNotCall: lead.doNotCall || toStatus === "do_not_call",
          // Unit 3.10 (several-contacts.md 6): who asked, when this change marks the lead.
          ...(askedBy && !lead.doNotCall && toStatus === "do_not_call" ? { doNotCallContactId: askedBy.id } : {}),
          ...withTime,
          ...stale.set,
          ...emailChange,
        },
        history: {
          kind: "status_change",
          fromStatus: lead.status,
          toStatus,
          note: withLines(rowNote, lead),
          source: "manual",
          contactId: contactOf(lead),
        },
      };
    },
    {
      ...(alsoTask ? { alsoTask } : {}),
      ...(outcome ? { outcome } : {}),
      inTx: afterChangeWithContacts,
      ...(requestKey ? { requestKey } : {}),
      ...(before ? { before } : {}),
    },
  );
  publishNotificationsChanged(duplicateNotified);
  let lead = result.lead;
  const extra = decisionApplied as AppliedLeadChange | null;
  if (extra) {
    try {
      lead = (await publishAppliedChange(db, user, leadId, extra)).lead;
    } catch (error) {
      console.error(`The decision maker on lead ${leadId} was saved but couldn't be published live.`, error instanceof Error ? error.message : error);
    }
  }
  return {
    lead,
    followUpChanged: Boolean(result.followUpChanged),
    ...(result.duplicate ? { duplicate: true } : {}),
  };
}

/** Unit 3.10 (several-contacts.md 6): the contact who asked not to be called, read before the change; null when none was picked. */
async function readAskedBy(db: Database, user: CurrentUser, leadId: string, contactId: unknown): Promise<ContactView | null> {
  if (contactId == null || contactId === "") return null;
  // The lead's contacts only for someone who may change the lead (the change checks it again under the lock).
  await assertMayChangeContacts(user, leadId);
  const contact = typeof contactId === "string" ? (await loadContacts(db, leadId)).find((c) => c.id === contactId) : undefined;
  if (!contact) throw new InvalidInputError("That contact is no longer on this lead. Pick another, or leave it empty.");
  return contact;
}

/** R08: the outcomes the buttons ask an email address with (when the lead has no working email). */
function carriesEmail(status: LeadStatus): boolean {
  return status === "email_requested" || status === "meeting_booked";
}

/**
 * R08: the address typed with Email requested or Meeting booked, read with
 * Edit's rules (`parseOrganizationEdit`). Empty means none was given.
 */
function parseOutcomeEmail(toStatus: LeadStatus, value: unknown): string | undefined {
  if (!carriesEmail(toStatus)) return undefined;
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return undefined;
  const parsed = parseOrganizationEdit({ workingEmail: text });
  if (!parsed.ok || typeof parsed.lead.workingEmail !== "string") {
    throw new InvalidInputError(`${text} isn't an email address. Check it and try again.`);
  }
  return parsed.lead.workingEmail;
}

/**
 * Unit 5.6 (docs/done/meetings.md 2 and 3): the same status change as
 * "Change status with a note" (`changeLeadStatus`), for the meetings code,
 * which has already checked the session: booking or moving a meeting logs
 * Meeting booked with the meeting time as the agreed time, so the 3.7c
 * Meeting booked follow-up starts (or restarts) exactly as it does from the
 * status form; answering a cancellation with Missed meeting logs that
 * outcome. `inTx` writes the meeting's own row in the same transaction.
 * The note is required: it says on the timeline what happened to the meeting
 * (since unit 3.7e any person's status change logs the outcome, note or not).
 */
export async function changeLeadStatusForMeeting(
  db: Database,
  user: CurrentUser,
  leadId: string,
  toStatus: LeadStatus,
  note: string,
  { agreedTime, inTx }: { agreedTime?: Date; inTx?: (tx: Tx) => Promise<void> } = {},
): Promise<StatusChangeResult> {
  const cleaned = cleanNote(note);
  if (!cleaned) throw new InvalidInputError("A meeting's status change needs a note.");
  return changeStatusAs(db, user, leadId, toStatus, cleaned, { how: "log", agreedTime, inTx });
}

/** The statuses a time is sent with: Callback requested (unit 3.7a-1) and Meeting booked, the meeting's time (unit 3.7c). */
function carriesAgreedTime(status: LeadStatus): boolean {
  return status === "callback_requested" || status === "meeting_booked";
}

/**
 * Unit 3.7a-1 (done rule follow-up.md 8): the agreed time sent with Callback
 * requested, US Eastern wall-clock "YYYY-MM-DDTHH:mm" (as the Agreed time
 * field takes it), saved as the lead's agreed time. Unit 3.7c (rule 10): the
 * meeting time sent with Meeting booked, the same way. Optional (the
 * record's form requires it); ignored for any other status.
 */
function parseCallbackTime(toStatus: LeadStatus, value: unknown): Date | undefined {
  if (!carriesAgreedTime(toStatus)) return undefined;
  const text = typeof value === "string" ? value.trim() : "";
  // The record's form asks for it; the board's Move to and JustCall have none to give, so the
  // callback's first step (or the meeting's later steps) is then due now and its note says to
  // agree or set a time (src/lib/follow-up.ts).
  if (!text) return undefined;
  const parsed = parseLeadWorkEdit({ agreedTime: text });
  if (!parsed.ok || !parsed.changes.agreedTime) {
    const what = toStatus === "meeting_booked" ? "meeting time" : "agreed time";
    throw new InvalidInputError(`The ${what} must be a date and a time in Eastern time, like 2026-12-22 14:30.`);
  }
  return parsed.changes.agreedTime;
}

/**
 * Changes a lead's status and records it in the timeline. Choosing "Do not
 * call" also sets the lead's do-not-call flag, which no later status change
 * clears. An optional note is saved on the same timeline row, so the timeline
 * shows it as part of the change (unit 1.6). Choosing the status it already
 * has changes nothing; with a note, the note is added as a plain note.
 *
 * Unit 3.1a (done rule tasks.md 3): `task` ("Also add a task") is added in
 * the same transaction, after the change; a task that is refused refuses the
 * whole change. The task itself changes nothing on the lead.
 *
 * Unit 3.7a-1 (done rules follow-up.md 1 and 8), changed by unit 3.7e (rule
 * 1a): the change logs the outcome, with a note or without one, and the
 * follow-up engine starts, advances, replaces or stops the track; an outcome
 * that means something to the follow-up (No answer, Voicemail, Callback
 * requested, Email requested, Not interested, Nurture) may be logged again
 * with the status it already has, note or not. Callback requested takes
 * `agreedTime` (Eastern), saved as the lead's agreed time; without one (the
 * board's Move to) the callback's first step is due now. Unit 3.7c: Meeting
 * booked and Missed meeting may be logged again too, and Meeting booked takes
 * `agreedTime` as the meeting time (a new one reschedules the Meeting booked
 * follow-up). `undo`: the toast's Undo putting the status back, which logs
 * nothing (`StatusChangeHow`).
 */
export async function changeLeadStatus(
  leadId: string,
  toStatus: LeadStatus,
  note?: string | null,
  task?: TaskInput | null,
  agreedTime?: string | null,
  options?: StatusChangeOptions | null,
): Promise<LeadSummary> {
  return (await changeLeadStatusReporting(leadId, toStatus, note, task, agreedTime, options)).lead;
}

/**
 * The extras of a person's status change:
 *  - `undo`: the toast's Undo putting the status back (logs nothing).
 *  - `requestKey` (Run 4, R08-C): the outcome button's click id, a UUID the
 *    browser makes per click; the same id twice for one lead is saved once.
 *  - `email` (R08): the address asked for with Email requested or Meeting
 *    booked when the lead has no working email; it becomes the working email.
 */
export interface StatusChangeOptions {
  undo?: boolean;
  requestKey?: string | null;
  email?: string | null;
  /**
   * Unit 3.10 (done rule several-contacts.md 4): with Not connected, the
   * answer to "Who decides?": an existing contact of the lead (`contactId`)
   * or a new one (name, phone, email), marked decision maker. Optional.
   */
  decisionMaker?: DecisionMakerChoice | null;
  /** Unit 3.10 (rule 6): with Do not call, the contact who asked (optional), stored on the lead. */
  doNotCallContactId?: string | null;
  /**
   * Unit 8.2 (rep-workflow-fixes.md section 2): server callers only. Runs first in the change's transaction,
   * before the change (it may lock the lead and throw to refuse it, e.g. "Close with reason" re-checking that
   * the lead still needs a decision). Never set from a Server Action's input.
   */
  before?: (tx: Tx) => Promise<void>;
}

/**
 * `changeLeadStatus` for the status controls (unit 3.7a-1): also says whether
 * the follow-up engine changed a step or a track, in which case the toast
 * offers no Undo (a plain status change back couldn't undo the follow-up).
 * R08-C: `duplicate` when the same click (`requestKey`) was already saved.
 */
export async function changeLeadStatusReporting(
  leadId: string,
  toStatus: LeadStatus,
  note?: string | null,
  task?: TaskInput | null,
  agreedTime?: string | null,
  options?: StatusChangeOptions | null,
): Promise<StatusChangeResult> {
  const user = await requireUser();
  const db = await getDb();
  const alsoTask = task ? parseTaskOrThrow(task) : undefined;
  const cleaned = cleanNote(note);
  const requestKey = options?.requestKey ?? undefined;
  if (requestKey !== undefined && !isUuid(requestKey)) throw new InvalidInputError("That click couldn't be read. Try again.");
  const email = parseOutcomeEmail(toStatus, options?.email);
  const logging = options?.undo !== true;
  // Unit 3.10: read before the change, so a contact that isn't the lead's refuses the whole outcome.
  const decisionMaker = logging && toStatus === "not_connected" ? await planDecisionMaker(user, leadId, options?.decisionMaker ?? null) : null;
  const askedBy = logging && toStatus === "do_not_call" ? await readAskedBy(db, user, leadId, options?.doNotCallContactId ?? null) : null;
  const result = await changeStatusAs(db, user, leadId, toStatus, cleaned, {
    how: logging ? "log" : "undo",
    requestNeedsAddress: true,
    alsoTask,
    agreedTime: parseCallbackTime(toStatus, agreedTime),
    ...(requestKey ? { requestKey } : {}),
    ...(email ? { email } : {}),
    ...(decisionMaker ? { decisionMaker } : {}),
    ...(askedBy ? { askedBy } : {}),
    // Unit 8.2: a server caller's check, in the same transaction, before the change.
    ...(typeof options?.before === "function" ? { before: options.before } : {}),
  });
  // Unit 3.26: what is next, for the toast (a read after the commit; an Undo or a repeated click says nothing).
  if (options?.undo === true || result.duplicate) return result;
  // The outcome is already saved: a failed read only drops the "Next: …" line, never reports the save as failed.
  const next = await loadNextStep(db, leadId).catch((error: unknown) => {
    console.error("loadNextStep failed after a saved outcome", error);
    return null;
  });
  return { ...result, next };
}

/**
 * Changes the status of several leads; each is checked on its own. Unit 3.7e
 * (done rule follow-up.md 1a): each change is the person's log of the outcome,
 * so it starts, replaces or stops that lead's follow-up as the record's would;
 * a lead that already has the status is left as it is.
 */
export async function bulkChangeLeadStatus(
  leadIds: string[],
  toStatus: LeadStatus,
): Promise<{ changed: LeadSummary[]; refused: { leadId: string; reason: string }[] }> {
  const user = await requireUser();
  const db = await getDb();
  if (!Array.isArray(leadIds) || leadIds.length === 0) throw new InvalidInputError("Select at least one lead.");
  if (leadIds.length > BULK_LIMIT) throw new InvalidInputError(`Select up to ${BULK_LIMIT} leads at a time.`);
  const changed: LeadSummary[] = [];
  const refused: { leadId: string; reason: string }[] = [];
  for (const leadId of new Set(leadIds)) {
    try {
      changed.push((await changeStatusAs(db, user, leadId, toStatus, null, { how: "bulk" })).lead);
    } catch (error) {
      if (error instanceof ForbiddenError || error instanceof NotFoundError) {
        refused.push({ leadId, reason: error.message });
      } else {
        throw error;
      }
    }
  }
  return { changed, refused };
}

/**
 * Adds a note to the lead's timeline without changing its status. Unit 3.1a
 * (done rule tasks.md 3): `task` ("Also add a task") is added in the same
 * transaction; if it is refused, the note isn't saved either.
 */
export async function addLeadNote(leadId: string, note: string, task?: TaskInput | null): Promise<LeadSummary> {
  const user = await requireUser();
  const db = await getDb();
  const text = cleanNote(note);
  if (!text) throw new InvalidInputError("Write a note first.");
  const alsoTask = task ? parseTaskOrThrow(task) : undefined;
  const result = await writeLeadChange(
    db,
    user,
    leadId,
    (lead) => ({
      set: {},
      history: { kind: "note", fromStatus: lead.status, toStatus: lead.status, note: text, source: "manual" },
    }),
    alsoTask ? { alsoTask } : {},
  );
  return result.lead;
}

/**
 * Saves an edit of a lead's working fields: next step, due date, agreed time
 * (Eastern wall-clock text, stored as an instant) and work tab (unit 1.6).
 * `changes` holds only the fields the person changed, as text; an empty value
 * clears the field. Two people editing different fields don't overwrite each
 * other.
 *
 * Who: admins, and reps on their own and unassigned leads (`canEditLeadWork`).
 * A rep who can't see the lead gets `NotFoundError` or `ForbiddenError` from
 * `applyLeadChangeInTx`, like any other change.
 *
 * Writes only what really differs, bumps the version and adds one "edit"
 * entry to the timeline naming the fields and their new values, then
 * publishes `lead.changed`, so open tables, boards, Today and records update.
 * Nothing here contacts the lead, so it is allowed on a do-not-call lead, and
 * the flag stays as it is.
 */
export async function updateLeadWork(
  leadId: string,
  changes: Partial<Record<LeadWorkField, string>>,
): Promise<{ changed: LeadWorkField[]; lead: LeadSummary }> {
  const user = await requireUser();
  const db = await getDb();
  const parsed = parseLeadWorkEdit(changes);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  // Run 2 (lead-states.md 4): the imported work tab stays on the record, read-only; only an import sets it.
  if ("workTab" in parsed.changes) throw new InvalidInputError("The work tab is imported and can't be edited.");

  let changed: LeadWorkField[] = [];
  const result = await writeLeadChange(db, user, leadId, (lead) => {
    if (!canEditLeadWork(user, lead.assignedRepId)) {
      throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can change its next step, dates and work tab.");
    }
    const differs: LeadWorkChanges = {};
    for (const field of LEAD_WORK_FIELD_NAMES) {
      if (!(field in parsed.changes)) continue;
      const next = parsed.changes[field] ?? null;
      if (workValueDiffers(field, lead[field] ?? null, next)) Object.assign(differs, { [field]: next });
    }
    changed = LEAD_WORK_FIELD_NAMES.filter((f) => f in differs);
    if (!changed.length) return { set: {}, history: null };
    return {
      set: differs,
      history: {
        kind: "edit",
        fromStatus: lead.status,
        toStatus: lead.status,
        source: "manual",
        note: describeLeadWorkEdit(differs),
      },
    };
  });
  return { changed, lead: result.lead };
}

/**
 * "Mark do not call" on the lead record (unit 1.6): sets the status to Do not
 * call and the sticky do-not-call flag in one change, with an optional note
 * on the same timeline row. From then on nothing in the CRM may call, text,
 * email or export the lead to JustCall (done rules 2 and 5); a later status
 * change, including Undo, keeps the flag (`applyLeadChangeInTx` never clears
 * it). Clearing the flag is not possible here (unit 1.7 decides who may).
 *
 * Who: admins, and reps on their own and unassigned leads (`canEditLeadWork`).
 * A lead that already has the status Do not call is left as it is.
 */
export async function markLeadDoNotCall(leadId: string, note?: string | null): Promise<LeadSummary> {
  const user = await requireUser();
  const db = await getDb();
  const text = cleanNote(note);
  const result = await writeLeadChange(db, user, leadId, (lead) => {
    if (!canEditLeadWork(user, lead.assignedRepId)) {
      throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can mark it do not call.");
    }
    if (lead.status === "do_not_call") return { set: {}, history: null };
    return {
      set: { status: "do_not_call", doNotCall: true },
      history: { kind: "status_change", fromStatus: lead.status, toStatus: "do_not_call", note: text, source: "manual" },
    };
  });
  return result.lead;
}

/**
 * The change that gives a lead (and its organization) to `repId`, or to nobody
 * with null: one "assignment" timeline row, "Assigned to Sehar" or
 * "Unassigned". Nothing when the lead already has that rep.
 */
function assignmentChange(
  lead: typeof leads.$inferSelect,
  repId: string | null,
  repName: string | null,
): ReturnType<LeadChange> {
  if (lead.assignedRepId === repId) return { set: {}, history: null };
  return {
    set: { assignedRepId: repId },
    organizationRep: repId,
    history: {
      kind: "assignment",
      fromStatus: lead.status,
      toStatus: lead.status,
      note: repId && repName ? `Assigned to ${repName}` : "Unassigned",
      source: "manual",
    },
  };
}

/**
 * Assigns leads (and their organizations) to a rep, or unassigns them with
 * `repId = null`. Admins, and reps an admin has allowed to assign reps
 * (`users.canAssignReps`); such a rep reaches only the leads they can edit
 * (their own and unassigned ones). The rep must be an approved user: a pending
 * person can't sign in yet, and their leads would vanish from everyone else's
 * view. Each lead is its own change; leads that were deleted meanwhile are
 * skipped, so the result lists only the leads that were assigned.
 */
export async function assignRep(leadIds: string[], repId: string | null): Promise<LeadSummary[]> {
  const user = await requireUser();
  const db = await getDb();
  if (!canAssignReps(user)) {
    throw new ForbiddenError("Only admins, or reps an admin has allowed to, can assign reps.");
  }
  if (!Array.isArray(leadIds) || leadIds.length === 0) throw new InvalidInputError("Select at least one lead.");
  if (leadIds.length > BULK_LIMIT) throw new InvalidInputError(`Select up to ${BULK_LIMIT} leads at a time.`);

  let repName: string | null = null;
  if (repId !== null) {
    if (!isUuid(repId)) throw new InvalidInputError("Choose a rep from the list.");
    const [rep] = await db
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(and(eq(users.id, repId), eq(users.status, "approved")))
      .limit(1);
    if (!rep) throw new InvalidInputError("Only approved team members can be assigned leads.");
    repName = displayName(rep);
  }

  const updated: LeadSummary[] = [];
  for (const leadId of new Set(leadIds)) {
    try {
      const result = await writeLeadChange(db, user, leadId, (lead) => assignmentChange(lead, repId, repName));
      updated.push(result.lead);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  return updated;
}

/**
 * "Assign to me" (unit 1.6): any approved user takes an unassigned lead (and
 * its organization) for themselves, without the "Can assign reps" permission
 * (`canClaimLead`). The same change as an assignment: the same "Assigned to"
 * timeline row and the same `lead.changed` event, whose
 * `previousAssignedRepId` of null tells every other rep's screens to hide the
 * lead (`eventForViewer` sends them `lead.hidden`).
 *
 * A lead that already has a rep is refused (that is reassigning, which needs
 * `canAssignReps`); one already theirs is left as it is.
 */
export async function claimLead(leadId: string): Promise<LeadSummary> {
  const user = await requireUser();
  const db = await getDb();
  const name = displayName(user);
  const result = await writeLeadChange(db, user, leadId, (lead) => {
    if (lead.assignedRepId === user.id) return { set: {}, history: null };
    if (!canClaimLead(user, lead.assignedRepId)) {
      throw new ForbiddenError("This lead already has a rep. Only an admin, or someone allowed to assign reps, can reassign it.");
    }
    return {
      set: { assignedRepId: user.id },
      organizationRep: user.id,
      history: {
        kind: "assignment",
        fromStatus: lead.status,
        toStatus: lead.status,
        note: `Assigned to ${name}`,
        source: "manual",
      },
    };
  });
  return result.lead;
}

/**
 * "Unassign" on the lead record and the slide-over (unit 2.11, done rule
 * phase2-followups.md 1: "do give the option to unassign to the admin"):
 * admins only (`canUnassignLead`); a rep gets ForbiddenError whatever their
 * "Can assign reps" permission. The same change as the table's "Nobody
 * (unassign)": the lead and its organization lose their rep, one "Unassigned"
 * timeline row, `lead.changed` (the lead now shows for every rep). A lead
 * that has no rep is left as it is.
 */
export async function unassignLead(leadId: string): Promise<LeadSummary> {
  const user = await requireUser();
  if (!canUnassignLead(user)) throw new ForbiddenError("Only admins can unassign a lead.");
  const db = await getDb();
  const result = await writeLeadChange(db, user, leadId, (lead) => assignmentChange(lead, null, null));
  return result.lead;
}

/** "Assigned to Sehar by their call": the timeline row of a call claim (unit 2.11). */
export function callClaimNote(repName: string): string {
  return `Assigned to ${repName} by their call`;
}

/**
 * Unit 2.11 (done rule phase2-followups.md 1): a rep's call to a lead that
 * has no rep claims the lead (and its organization) for that rep, inside the
 * transaction that records the call. The three places a call is recorded call
 * this after their own work on the lead:
 *
 * - click-to-call (src/server/click-to-call.ts): `actor` is the person who
 *   pressed Call, who is also `callerId`;
 * - the JustCall webhook matching a call to one lead (src/server/justcall.ts,
 *   `applyCallToLead`): `actor` is `JUSTCALL_ACTOR`, `callerId` the call's
 *   agent (`calls.agentUserId`, the CRM user whose sign-in email is the agent's);
 * - attaching a call from Review (src/server/call-review.ts): `actor` is the
 *   person attaching, `callerId` still the call's agent, never the person
 *   attaching (an admin who attaches a rep's call gives the lead to that rep).
 *
 * Nothing happens (null) unless all of these hold, checked under the lead's
 * row lock: the caller is a rep (`isCallClaimant`: role rep, approved; an
 * admin's call never claims); the lead exists outside Trash; it has no rep;
 * it is not do not call; its outreach is not paused (no open `dnc_phone`
 * item). A lead with a rep is never reassigned.
 *
 * This is the one way `JUSTCALL_ACTOR` may change a rep: the `CALL_CLAIM`
 * option it passes to `applyLeadChangeInTx` can't be built elsewhere, and
 * `applyLeadChangeInTx` refuses anything with it but this exact change.
 *
 * The timeline row ("Assigned to Sehar by their call", kind `assignment`) is
 * dated a millisecond after the transaction's other rows, so it shows above
 * the call that caused it. The caller publishes the returned change after its
 * commit (its `previousAssignedRepId` of null makes other reps' screens drop
 * the lead).
 */
export async function claimLeadByCallInTx(
  tx: Tx,
  actor: Actor,
  leadId: string,
  callerId: string | null,
  { source }: { source: "manual" | "justcall" },
): Promise<AppliedLeadChange | null> {
  if (!callerId || !isUuid(callerId) || !isUuid(leadId)) return null;
  const [caller] = await tx
    .select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status })
    .from(users)
    .where(eq(users.id, callerId))
    .limit(1);
  if (!caller || !isCallClaimant(caller)) return null;

  // The lead's lock first (as every lead writer), then the pause check.
  const [current] = await tx
    .select({
      assignedRepId: leads.assignedRepId,
      doNotCall: leads.doNotCall,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("update", { of: leads })
    .limit(1);
  if (!current || current.deletedAt || current.orgDeletedAt) return null;
  if (current.assignedRepId !== null || current.doNotCall) return null;
  if (await hasOpenDncPhoneItem(tx, leadId)) return null;

  const repName = displayName(caller) ?? "a rep";
  const outcome = await applyLeadChangeInTx(
    tx,
    actor,
    leadId,
    (lead) =>
      lead.assignedRepId !== null || lead.doNotCall
        ? { set: {}, history: null }
        : {
            set: { assignedRepId: caller.id },
            organizationRep: caller.id,
            history: {
              kind: "assignment",
              fromStatus: lead.status,
              toStatus: lead.status,
              source,
              note: callClaimNote(repName),
              // Rows written in one transaction share its start time; the claim
              // comes after the call that caused it.
              createdAt: sql<Date>`now() + interval '1 millisecond'`,
            },
          },
    { [CALL_CLAIM]: { repId: caller.id } },
  );
  return outcome.row ? outcome : null;
}

// --- Download CSV ---------------------------------------------------------------

const EMAIL_ALLOWED_CSV = { yes: "Yes", no: "No", unknown: "Unknown" } as const;

/** Run 2 (lead-states.md 2): the columns after the 24 import columns; the import ignores them. */
const LEAD_STATE_CSV_COLUMNS = ["State", "Current next step", "Current due (ET)", "Current owner"] as const;

/** Unit 4.1: the deal's value (plain dollars, "12500.50") and expected close date (YYYY-MM-DD); the import ignores them. */
const DEAL_CSV_COLUMNS = ["Deal value (USD)", "Expected close date"] as const;

/**
 * Unit 4.3b (done rule lead-source.md 3): where the lead came from ("CSV import", "Referral", ...) and its
 * detail as the downloader may see it on the record (`visibleSourceDetail`), last; the import ignores them.
 */
const SOURCE_CSV_COLUMNS = ["Source", "Source detail"] as const;

/**
 * The current filter as a CSV in the 24-column organizations format
 * (docs/samples/organizations.csv), all matching rows, not just one page,
 * followed by the lead's state and current obligation (Run 2).
 *
 * Do-not-call leads are always left out: nothing the CRM produces may carry a
 * do-not-call lead's contact details out of it (done rules 2 and 5).
 */
export async function exportLeadsCsv(query: LeadQuery, options: Clock & { warm?: boolean; ids?: string[] } = {}): Promise<LeadsExport & { csv: string }> {
  const { header, rows, ...counts } = await exportLeadsTable(query, { ...options, auditCsv: true });
  return { csv: toCsv(header, rows), header, rows, ...counts };
}

/** The export's counts, header and rows: Download CSV and Send to Google Sheet (unit 6.5) both write these. */
export interface LeadsExport {
  header: readonly string[];
  rows: (string | number | null)[][];
  rowCount: number;
  /** Rows the filter matches that could be downloaded (not do-not-call), before the cap. */
  matchingRows: number;
  /** True when `matchingRows` is over EXPORT_LIMIT, so only the first EXPORT_LIMIT are in the file. */
  truncated: boolean;
  leftOutDoNotCall: number;
  /**
   * Unit 3.17, with `ids`: selected leads that weren't found among those the
   * person may see (moved to Trash since, another rep's, unknown). 0 without `ids`.
   */
  leftOutNotFound: number;
}

/**
 * The export as header and rows (unit 6.5: the one builder Download CSV and
 * Send to Google Sheet share, so the two can never differ). Runs
 * `requireUser()`; the same visibility, cap and do-not-call rule as above.
 */
export async function exportLeadsTable(
  query: LeadQuery,
  options: Clock & {
    warm?: boolean;
    ids?: string[];
    /** Unit 6.3's audit row for a CSV download (`export.leads_csv`); Download CSV sets it, Send to Google Sheet doesn't. */
    auditCsv?: boolean;
  } = {},
): Promise<LeadsExport> {
  const user = await requireUser();
  const db = await getDb();
  const now = options.now ?? new Date();
  // Unit 3.17 (done rule select-all.md 2): Download CSV of the bulk bar's selection. The ids
  // were resolved from this same query (or ticked on its page), so they replace its filters;
  // visibility, the sort and the do-not-call rule stay. At most EXPORT_LIMIT, like the filter's.
  const ids = options.ids;
  let selected: string[] | null = null;
  if (ids !== undefined) {
    if (!Array.isArray(ids)) throw new InvalidInputError("Select at least one lead to download.");
    selected = [...new Set(ids.filter(isUuid).map((id) => id.toLowerCase()))];
    if (selected.length === 0) throw new InvalidInputError("Select at least one lead to download.");
    if (selected.length > EXPORT_LIMIT) {
      throw new InvalidInputError(`One download holds ${EXPORT_LIMIT.toLocaleString("en-US")} rows. Select fewer leads.`);
    }
  }
  const where = selected
    ? and(visibleTo(user), inArray(leads.id, selected))
    : and(visibleTo(user), filtersFor(query, now, { warm: Boolean(options.warm) }));

  // One snapshot for the counts and the rows, so the headers and the file agree
  // even while someone else is changing leads.
  const { dnc, matchingRows, rows } = await db.transaction(
    async (tx) => {
      const [counts] = await countLeads(tx, where);

      const rows = await tx
        .select({
          // Run 2 (lead-states.md 2): the state and the current obligation, after the 24 import columns.
          ...obligationColumns(now),
          assignedRepId: leads.assignedRepId,
          doNotEmail: leads.doNotEmail,
          organization: organizations.name,
          ein: organizations.ein,
          personName: leads.personName,
          contactRole: leads.contactRole,
          phone: leads.phone,
          workingEmail: leads.workingEmail,
          publishedEmailCandidate: leads.publishedEmailCandidate,
          emailAllowed: leads.emailAllowed,
          permissionEvidence: leads.permissionEvidence,
          website: organizations.website,
          domain: organizations.domain,
          mailingAddress: organizations.mailingAddress,
          repName: users.name,
          repEmail: users.email,
          focusArea: organizations.focusArea,
          mission: organizations.mission,
          reportedRevenueUsd: organizations.reportedRevenueUsd,
          taxPeriod: organizations.taxPeriod,
          researchNotes: organizations.researchNotes,
          researchSource: organizations.researchSource,
          workTab: leads.workTab,
          status: leads.status,
          nextStep: leads.nextStep,
          dueDate: leads.dueDate,
          agreedTime: leads.agreedTime,
          dealValueCents: leads.dealValueCents,
          expectedCloseDate: leads.expectedCloseDate,
          source: leads.source,
          sourceDetail: leads.sourceDetail,
          sourceSetById: leads.sourceSetById,
        })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        .leftJoin(obligationTask, obligationTaskJoin)
        .leftJoin(obligationOwners, obligationOwnerJoin)
        .where(and(where, eq(leads.doNotCall, false)))
        .orderBy(...orderFor(query, now))
        .limit(EXPORT_LIMIT);
      return { dnc: counts.dnc, matchingRows: counts.downloadable, rows };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  const body = rows.map((r) => {
    const rep = r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null;
    const obligation = toObligation(r);
    return [
      r.organization,
      r.ein,
      r.personName,
      r.contactRole,
      r.phone,
      r.workingEmail,
      r.publishedEmailCandidate,
      EMAIL_ALLOWED_CSV[r.emailAllowed],
      r.permissionEvidence,
      r.website,
      r.domain,
      r.mailingAddress,
      rep ? rep.split(/\s+/)[0] : "",
      r.focusArea,
      r.mission,
      r.reportedRevenueUsd,
      r.taxPeriod,
      r.researchNotes,
      r.researchSource,
      r.workTab,
      statusLabel(r.status),
      r.nextStep,
      r.dueDate,
      r.agreedTime ? formatEasternCsv(r.agreedTime) : "",
      // Run 2: the derived state and the current obligation (the stored next step and due date above are history).
      LEAD_STATE_LABELS[obligation.state],
      obligationTitle(obligation),
      obligation.dueAt ? formatEasternCsv(new Date(obligation.dueAt)) : "",
      obligation.ownerName ?? "",
      // Unit 4.1: the deal.
      dealValueInput(r.dealValueCents),
      r.expectedCloseDate ?? "",
      // Unit 4.3b: the source.
      LEAD_SOURCE_LABELS[r.source] ?? LEAD_SOURCE_LABELS.unknown,
      visibleSourceDetail(user, r) ?? "",
    ];
  });
  // Unit 6.3 (done rule platform.md 7, "exports"): who downloaded what. The filter, not the rows.
  // Only for the CSV download (unit 6.5: the Sheet shares this builder; Send to Google Sheet writes its own `export.sheet_sent` row, src/server/sheets-export.ts).
  if (options.auditCsv) await audit(db, {
    actor: user,
    action: "export.leads_csv",
    target: { type: "export", label: options.warm ? "Interested leads" : "Organizations" },
    details: {
      filter: selected ? { selectedLeads: selected.length } : auditFilter({ ...query, ...(options.warm ? { list: "interested" } : {}) }),
      rows: rows.length,
      truncated: matchingRows > EXPORT_LIMIT,
      leftOutDoNotCall: dnc,
    },
  });
  return {
    header: [...ORGANIZATION_CSV_COLUMNS, ...LEAD_STATE_CSV_COLUMNS, ...DEAL_CSV_COLUMNS, ...SOURCE_CSV_COLUMNS],
    rows: body,
    rowCount: rows.length,
    matchingRows,
    truncated: matchingRows > EXPORT_LIMIT,
    leftOutDoNotCall: dnc,
    leftOutNotFound: selected ? Math.max(0, selected.length - dnc - matchingRows) : 0,
  };
}
