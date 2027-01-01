import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, like, lt, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { calls, leads, organizations, users } from "@/db/schema";
import { assignCallOutcomes, callAsksOutcome } from "@/lib/call-outcome";
import { CONNECTED_CALL_TYPE, LEGACY_CONNECTED_MIN_SECONDS } from "@/lib/analytics";
import { safeRecordingUrl } from "@/lib/call-review";
import {
  CALLS_PAGE_SIZE,
  missedCallLabel,
  NO_DISPOSITION,
  UNKNOWN_AGENT,
  type CallMatch,
  type CallOrganization,
  type CallPage,
  type CallQuery,
  type CallRow,
  type LeadCall,
  type LeadCalls,
} from "@/lib/calls";
import { toCsv } from "@/lib/csv";
import { dispositionRule } from "@/lib/justcall-dispositions";
import { outreachBlock } from "@/lib/outreach";
import { EXPORT_LIMIT, isUuid, phoneSearchDigits } from "@/lib/lead-query";
import { addDays, easternInstant, formatEasternCsv } from "@/lib/time";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit, auditFilter } from "./audit";
import { loadLoggedOutcomes } from "./call-outcome";
import { loadCallSheets } from "./call-scripts";
import { loadCallCoaching, maySeeCoaching } from "./call-scoring";
import { NotFoundError } from "./errors";
import { canViewLead } from "./lead-access";
import { canReadLead } from "./comment-reads";
import { contactStoppedSql } from "./contact-stop";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";
import { contactWithRole } from "@/lib/contacts";
import { contactMatchesPattern, loadContacts } from "./contact-store";

/**
 * The Calls section and a lead's Calls panel (unit 2.3; docs/architecture.md,
 * "Calls").
 *
 * Every exported function starts with `requireUser()`. Who sees which call:
 * - admins: every call;
 * - a rep: the calls they made or took (`calls.agentUserId`, the CRM user
 *   with the JustCall agent's email), and the calls on leads they may see
 *   (their own and unassigned ones, not in Trash).
 * A rep never sees another rep's organization: their own call to another
 * rep's lead shows "another rep's organization" with no name, id or contact,
 * and searching by name never finds it. An unmatched call by another rep is
 * simply not theirs.
 *
 * Download CSV keeps a call to a do-not-call lead (it is history, not a
 * contact list) but leaves out its contact details: the person, the number,
 * the call notes, the recording and the AI notes. A call counts as
 * do-not-call when its lead is, or when its number is the number of any
 * do-not-call lead (for calls that matched no lead or several).
 *
 * Unit 4.6: a call's coaching score (src/server/call-scoring.ts) is shown to
 * the call's rep (its agent) and admins only (`maySeeCoaching`): the lead's
 * Calls panel gets the Coaching block, the list's row and the CSV its counts.
 *
 * Read-only: nothing here calls, texts, emails or exports to JustCall.
 */

/** How many calls a lead's Calls panel lists (newest first). */
export const LEAD_CALLS_LIMIT = 50;

export const CALL_CSV_COLUMNS = [
  "Date (ET)",
  "Time (ET)",
  "Direction",
  "Organization",
  "Contact",
  "Phone",
  "Rep",
  "Duration (seconds)",
  "Disposition",
  "Call notes",
  "Match",
  // Unit 2.3b: "Yes (After hours)" for an incoming call nobody answered.
  "Missed",
  "Do not call",
  "Recording",
  "AI notes",
  "Transcript",
  // Unit 4.6: the call's coaching score, for the call's rep and admins only (empty for anyone else).
  "Coaching questions asked",
  "Rep talk share (%)",
] as const;

const OTHER_REP = "Another rep's organization";
const agents = alias(users, "agents");

/** A rep's own or unassigned lead (any lead for admins); the lead may be in Trash. */
function seesLead(user: CurrentUser): SQL {
  if (user.role === "admin") return isNotNull(leads.id);
  return and(isNotNull(leads.id), or(isNull(leads.assignedRepId), eq(leads.assignedRepId, user.id)))!;
}

/** Calls this person may see (undefined: all of them, for admins). */
function visibleCalls(user: CurrentUser): SQL | undefined {
  if (user.role === "admin") return undefined;
  return or(
    eq(calls.agentUserId, user.id),
    and(
      isNotNull(leads.id),
      isNull(leads.deletedAt),
      isNull(organizations.deletedAt),
      or(isNull(leads.assignedRepId), eq(leads.assignedRepId, user.id)),
    ),
  );
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const MATCH_CONDITIONS: Record<CallMatch, SQL> = {
  matched: eq(calls.matchStatus, "matched"),
  unmatched: and(eq(calls.matchStatus, "unmatched"), isNull(calls.resolution))!,
  multiple: and(eq(calls.matchStatus, "multiple"), isNull(calls.resolution))!,
  wrong_number: eq(calls.resolution, "wrong_number"),
  pending: eq(calls.matchStatus, "pending"),
};

/** The WHERE clause for the list's filters (not visibility). */
function callFilters(user: CurrentUser, query: CallQuery): SQL | undefined {
  const conditions: (SQL | undefined)[] = [];
  if (query.q) {
    const pattern = `%${escapeLike(query.q)}%`;
    const digits = phoneSearchDigits(query.q);
    conditions.push(
      or(
        // Names only where this person may see the organization.
        // Unit 3.10: any contact's name of the lead too.
        and(seesLead(user), or(ilike(organizations.name, pattern), ilike(leads.personName, pattern), contactMatchesPattern(pattern))),
        digits !== null ? like(calls.contactPhone, `%${digits}%`) : undefined,
        digits !== null ? like(calls.contactNumberRaw, `%${digits}%`) : undefined,
      ),
    );
  }
  if (query.reps.length) {
    const ids = query.reps.filter(isUuid);
    conditions.push(
      or(
        ids.length ? inArray(calls.agentUserId, ids) : undefined,
        query.reps.includes(UNKNOWN_AGENT) ? isNull(calls.agentUserId) : undefined,
      ),
    );
  }
  if (query.from) conditions.push(gte(calls.startedAt, easternInstant(query.from)));
  if (query.to) conditions.push(lt(calls.startedAt, easternInstant(addDays(query.to, 1))));
  if (query.dispositions.length) {
    const named = query.dispositions.filter((d) => d !== NO_DISPOSITION).map((d) => d.toLowerCase());
    conditions.push(
      or(
        named.length ? inArray(sql`lower(${calls.disposition})`, named) : undefined,
        query.dispositions.includes(NO_DISPOSITION) ? isNull(calls.disposition) : undefined,
      ),
    );
  }
  if (query.matches.length) conditions.push(or(...query.matches.map((m) => MATCH_CONDITIONS[m])));
  // Unit 2.3b: incoming calls nobody answered, to call back.
  if (query.missed) conditions.push(eq(calls.missed, true));
  // Unit 4.2 (the Overview's links): outgoing calls ("calls made"), and those that connected, exactly as
  // Sales Analytics counts them (src/server/analytics.ts, `connectedSql`; src/lib/analytics.ts, open question 431).
  if (query.outgoing || query.connected) conditions.push(eq(calls.direction, "outgoing"));
  if (query.connected) conditions.push(connectedCallWhere);
  return conditions.length ? and(...conditions) : undefined;
}

/** Connected (src/lib/analytics.ts `isConnectedCall`, open question 431) on the `calls` table. */
const connectedCallWhere = sql`(case
  when ${calls.callType} is null then coalesce(${calls.durationSeconds}, 0) >= ${sql.raw(String(LEGACY_CONNECTED_MIN_SECONDS))}
  else regexp_replace(lower(${calls.callType}), '[^a-z]', '', 'g') = ${CONNECTED_CALL_TYPE} end)`;

/** An open Review item for this call (unit 2.1 stores the call id in `details.callId`). */
const openReviewItem = sql<boolean>`exists (
  select 1 from review_items ri
  where ri.details ->> 'callId' = ${calls.id}::text and ri.resolved_at is null and ri.lead_id is null
)`;

/** The call's number is a do-not-call lead's, whatever lead the call has (or none). */
const numberIsDoNotCall = sql<boolean>`(${calls.contactPhone} is not null and exists (
  select 1 from leads dnc where dnc.phone = ${calls.contactPhone} and dnc.do_not_call
))`;

const rowColumns = {
  id: calls.id,
  startedAt: calls.startedAt,
  direction: calls.direction,
  contactPhone: calls.contactPhone,
  contactNumberRaw: calls.contactNumberRaw,
  agentUserId: calls.agentUserId,
  agentEmail: calls.agentEmail,
  agentName: calls.agentName,
  agentUserName: agents.name,
  agentUserEmail: agents.email,
  durationSeconds: calls.durationSeconds,
  disposition: calls.disposition,
  notes: calls.notes,
  matchStatus: calls.matchStatus,
  resolution: calls.resolution,
  missed: calls.missed,
  callType: calls.callType,
  missedReason: calls.missedReason,
  recordingUrl: calls.recordingUrl,
  aiSummary: calls.aiSummary,
  hasTranscript: sql<boolean>`${calls.aiTranscript} is not null`,
  // Unit 3.11: the call's script tick sheet as asked / total questions (null when none).
  scriptCounts: sql<{ asked: number; total: number } | null>`(
    select json_build_object(
      'asked', (select count(*) from jsonb_array_elements(css.script_snapshot -> 'questions') q where css.ticked @> jsonb_build_array(q ->> 'id')),
      'total', jsonb_array_length(coalesce(css.script_snapshot -> 'questions', '[]'::jsonb))
    )
    from call_script_sheets css where css.call_id = ${calls.id}
    order by css.updated_at desc limit 1
  )`,
  // Unit 4.6: the call's coaching score once done (shown only to the call's rep and admins, `toRow`).
  coachingCounts: sql<{ asked: number; total: number; ratio: number | null } | null>`(
    select json_build_object('asked', cs.questions_asked, 'total', cs.questions_total, 'ratio', cs.talk_ratio)
    from call_scores cs where cs.call_id = ${calls.id} and cs.status = 'done'
  )`,
  leadId: leads.id,
  leadRepId: leads.assignedRepId,
  personName: leads.personName,
  leadDoNotCall: leads.doNotCall,
  // Unit 3.26: the row's Call icon (the lead's own phone; hidden for a stopped contact, R06's `contactStoppedSql`).
  leadPhone: leads.phone,
  leadContactStopped: contactStoppedSql(),
  leadDeletedAt: leads.deletedAt,
  organizationId: organizations.id,
  organizationName: organizations.name,
  organizationDeletedAt: organizations.deletedAt,
  openReview: openReviewItem,
};

function baseQuery(db: Database | Tx, columns: typeof rowColumns) {
  return db
    .select(columns)
    .from(calls)
    .leftJoin(leads, eq(calls.leadId, leads.id))
    .leftJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(agents, eq(calls.agentUserId, agents.id));
}

type Row = Awaited<ReturnType<typeof baseQuery>>[number];

function newestFirst() {
  return [sql`coalesce(${calls.startedAt}, ${calls.createdAt}) desc`, desc(calls.id)];
}

function matchOf(row: { matchStatus: string; resolution: string | null }): CallMatch {
  if (row.resolution === "wrong_number") return "wrong_number";
  return (["matched", "unmatched", "multiple", "pending"] as const).find((m) => m === row.matchStatus) ?? "pending";
}

function agentOf(row: {
  agentUserId: string | null;
  agentUserName: string | null;
  agentUserEmail: string | null;
  agentEmail: string | null;
  agentName: string | null;
}): { agent: string | null; agentIsUser: boolean } {
  if (row.agentUserId && row.agentUserEmail) {
    return { agent: displayName({ name: row.agentUserName, email: row.agentUserEmail }), agentIsUser: true };
  }
  return { agent: row.agentEmail ?? row.agentName ?? null, agentIsUser: false };
}

function organizationOf(user: CurrentUser, row: Row): CallOrganization {
  if (!row.leadId || !row.organizationId || !row.organizationName) return { state: "none" };
  if (!canViewLead(user, row.leadRepId)) return { state: "other_rep" };
  return {
    state: "visible",
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    leadId: row.leadId,
    personName: row.personName,
    doNotCall: Boolean(row.leadDoNotCall),
    inTrash: Boolean(row.leadDeletedAt || row.organizationDeletedAt),
    phone: row.leadPhone ?? null,
    outreachBlock: outreachBlock({ doNotCall: Boolean(row.leadDoNotCall), dncPhoneReviewOpen: Boolean(row.leadContactStopped) }),
  };
}

function directionOf(value: string | null): "incoming" | "outgoing" | null {
  return value === "incoming" || value === "outgoing" ? value : null;
}

/** Unit 2.3b: a missed incoming call, with why ("After hours"), or null. */
function missedOf(row: { missed: boolean; callType: string | null; missedReason: string | null }): { label: string | null } | null {
  return row.missed ? { label: missedCallLabel(row.callType, row.missedReason) } : null;
}

function toRow(user: CurrentUser, row: Row): CallRow {
  const match = matchOf(row);
  const mayReview = user.role === "admin" || (row.agentUserId !== null && row.agentUserId === user.id);
  return {
    id: row.id,
    startedAt: row.startedAt?.toISOString() ?? null,
    direction: directionOf(row.direction),
    phone: row.contactPhone ?? row.contactNumberRaw,
    ...agentOf(row),
    durationSeconds: row.durationSeconds,
    disposition: row.disposition,
    match,
    missed: missedOf(row),
    // A missed call that matched no lead has no Review item (unit 2.3b), so no link.
    reviewReason:
      row.openReview && mayReview && (match === "unmatched" || match === "multiple")
        ? match === "unmatched"
          ? "unmatched_call"
          : "multi_match_call"
        : null,
    organization: organizationOf(user, row),
    hasRecording: safeRecordingUrl(row.recordingUrl) !== null,
    hasTranscript: Boolean(row.hasTranscript),
    hasAiNotes: Boolean(row.aiSummary),
    script: scriptCountsOf(row.scriptCounts),
    coaching: maySeeCoaching(user, row.agentUserId) ? coachingCountsOf(row.coachingCounts) : null,
  };
}

/** Unit 4.6: the subquery's JSON (a string on some drivers) as numbers, or null. */
function coachingCountsOf(value: unknown): { asked: number; total: number; talkShare: number | null } | null {
  const v = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!v || typeof v !== "object") return null;
  const { asked, total, ratio } = v as { asked?: unknown; total?: unknown; ratio?: unknown };
  const a = Number(asked);
  const t = Number(total);
  const r = ratio === null || ratio === undefined ? null : Number(ratio);
  if (!Number.isFinite(a) || !Number.isFinite(t)) return null;
  return { asked: a, total: t, talkShare: r !== null && Number.isFinite(r) ? r : null };
}

/** Unit 3.11: the subquery's JSON (a string on some drivers) as numbers, or null. */
function scriptCountsOf(value: unknown): { asked: number; total: number } | null {
  const v = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!v || typeof v !== "object") return null;
  const asked = Number((v as { asked?: unknown }).asked);
  const total = Number((v as { total?: unknown }).total);
  return Number.isFinite(asked) && Number.isFinite(total) && total > 0 ? { asked, total } : null;
}

/** A page of calls for the Calls section, newest first. */
export async function listCalls(query: CallQuery): Promise<CallPage> {
  const user = await requireUser();
  const db = await getDb();
  const where = and(visibleCalls(user), callFilters(user, query));
  const [{ total }] = await db
    .select({ total: count() })
    .from(calls)
    .leftJoin(leads, eq(calls.leadId, leads.id))
    .leftJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(where);
  const lastPage = Math.max(1, Math.ceil(total / CALLS_PAGE_SIZE));
  const page = Math.min(query.page, lastPage);
  const rows = await baseQuery(db, rowColumns)
    .where(where)
    .orderBy(...newestFirst())
    .limit(CALLS_PAGE_SIZE)
    .offset((page - 1) * CALLS_PAGE_SIZE);
  return { rows: rows.map((r) => toRow(user, r)), total, page, pageSize: CALLS_PAGE_SIZE };
}

/** The dispositions on calls this person may see, for the Disposition filter. */
export async function listCallDispositions(): Promise<string[]> {
  const user = await requireUser();
  const db = await getDb();
  const rows = await db
    .selectDistinct({ disposition: calls.disposition })
    .from(calls)
    .leftJoin(leads, eq(calls.leadId, leads.id))
    .leftJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(visibleCalls(user), isNotNull(calls.disposition)))
    .orderBy(asc(calls.disposition))
    .limit(200);
  // JustCall's own spelling, one per spelling ignoring case.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { disposition } of rows) {
    const key = disposition!.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(disposition!);
  }
  return out;
}

export interface CallsCsv extends CallsExport {
  csv: string;
}

/** The export's header, rows and counts: Download CSV and Send to Google Sheet (unit 6.5) both write these. */
export interface CallsExport {
  header: readonly string[];
  rows: (string | number | null)[][];
  rowCount: number;
  /** Calls the filter matches, before the cap. */
  matchingRows: number;
  truncated: boolean;
  /** Rows in the file whose contact details were left out (do-not-call). */
  doNotCallRows: number;
}

/**
 * "Download CSV" on Calls: the current filter, newest first, at most
 * EXPORT_LIMIT rows (as Organizations). Do-not-call calls keep their row with
 * the contact details left out (module comment).
 */
export async function exportCallsCsv(query: CallQuery): Promise<CallsCsv> {
  const table = await exportCallsTable(query, { auditCsv: true });
  return { ...table, csv: toCsv(table.header, table.rows) };
}

/**
 * The export as header and rows (unit 6.5: the one builder Download CSV and
 * Send to Google Sheet share). Runs `requireUser()`; same filter, cap and
 * do-not-call handling as the CSV.
 */
export async function exportCallsTable(
  query: CallQuery,
  /** `auditCsv`: unit 6.3's audit row for a CSV download (`export.calls_csv`); Download CSV sets it, Send to Google Sheet doesn't. */
  { auditCsv = false }: { auditCsv?: boolean } = {},
): Promise<CallsExport> {
  const user = await requireUser();
  const db = await getDb();
  const where = and(visibleCalls(user), callFilters(user, query));
  const { matchingRows, rows } = await db.transaction(
    async (tx) => {
      const [{ total }] = await tx
        .select({ total: count() })
        .from(calls)
        .leftJoin(leads, eq(calls.leadId, leads.id))
        .leftJoin(organizations, eq(leads.organizationId, organizations.id))
        .where(where);
      const rows = await baseQuery(tx, rowColumns)
        .where(where)
        .orderBy(...newestFirst())
        .limit(EXPORT_LIMIT);
      const dncIds = new Set(
        rows.length
          ? (
              await tx
                .select({ id: calls.id })
                .from(calls)
                .where(and(inArray(calls.id, rows.map((r) => r.id)), numberIsDoNotCall))
            ).map((d) => d.id)
          : [],
      );
      return { matchingRows: total, rows: rows.map((r) => ({ ...r, numberDoNotCall: dncIds.has(r.id) })) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  let doNotCallRows = 0;
  const body = rows.map((row) => {
    const view = toRow(user, row);
    const org = view.organization;
    const dnc = Boolean(row.leadDoNotCall) || row.numberDoNotCall;
    if (dnc) doNotCallRows++;
    const when = row.startedAt ? formatEasternCsv(row.startedAt).split(" ") : ["", ""];
    return [
      when[0],
      when[1],
      view.direction === "incoming" ? "Incoming" : view.direction === "outgoing" ? "Outgoing" : "",
      org.state === "visible" ? org.organizationName : org.state === "other_rep" ? OTHER_REP : "",
      dnc || org.state !== "visible" ? "" : org.personName,
      dnc ? "" : view.phone,
      view.agent,
      view.durationSeconds,
      view.disposition,
      dnc ? "" : row.notes,
      matchCsv(view.match),
      view.missed ? (view.missed.label ? `Yes (${view.missed.label})` : "Yes") : "No",
      dnc ? "Yes" : "No",
      dnc ? "" : safeRecordingUrl(row.recordingUrl),
      dnc ? "" : row.aiSummary,
      view.hasTranscript ? "Yes" : "No",
      view.coaching && view.coaching.total ? `${view.coaching.asked} of ${view.coaching.total}` : "",
      view.coaching && view.coaching.talkShare !== null ? String(Math.round(view.coaching.talkShare * 100)) : "",
    ];
  });
  // Unit 6.3 (done rule platform.md 7, "exports"): who downloaded what. The filter, not the rows.
  // Only for the CSV download (unit 6.5: the Sheet shares this builder; Send to Google Sheet writes its own `export.sheet_sent` row, src/server/sheets-export.ts).
  if (auditCsv) await audit(db, {
    actor: user,
    action: "export.calls_csv",
    target: { type: "export", label: "Calls" },
    details: { filter: auditFilter({ ...query, page: 1 }), rows: rows.length, truncated: matchingRows > EXPORT_LIMIT, doNotCallRows },
  });
  return {
    header: CALL_CSV_COLUMNS,
    rows: body,
    rowCount: rows.length,
    matchingRows,
    truncated: matchingRows > EXPORT_LIMIT,
    doNotCallRows,
  };
}

function matchCsv(match: CallMatch): string {
  switch (match) {
    case "matched":
      return "Organization";
    case "unmatched":
      return "No organization";
    case "multiple":
      return "Several organizations";
    case "wrong_number":
      return "Wrong number";
    case "pending":
      return "Waiting for JustCall";
  }
}

/** A lead's calls for its Calls panel (the slide-over, through GET /api/leads/[id]/calls). */
export async function listLeadCalls(leadId: string): Promise<LeadCalls> {
  const user = await requireUser();
  const db = await getDb();
  return loadLeadCalls(db, user, leadId);
}

/**
 * The body of `listLeadCalls`, for callers that already checked the session
 * (the organization record). The lead's own rule: not in Trash, and the
 * viewer's own or unassigned for a rep; anything else is `NotFoundError`.
 * Every call on the lead is listed, whoever made it.
 */
export async function loadLeadCalls(db: Database, user: CurrentUser, leadId: string): Promise<LeadCalls> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [lead] = await db
    .select({ id: leads.id, assignedRepId: leads.assignedRepId, doNotCall: leads.doNotCall })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  // Unit 3.5 (comments.md rule 4): a rep a live comment mentions reads the record's calls too (read-only).
  if (!lead || !(await canReadLead(db, user, lead))) throw new NotFoundError();

  const rows = await db
    .select({
      call: calls,
      agentUserName: agents.name,
      agentUserEmail: agents.email,
    })
    .from(calls)
    .leftJoin(agents, eq(calls.agentUserId, agents.id))
    .where(eq(calls.leadId, leadId))
    .orderBy(...newestFirst())
    .limit(LEAD_CALLS_LIMIT + 1);

  // Unit 3.25: each call's outcome (JustCall's disposition, or one a person logged after the call).
  const listed = rows.slice(0, LEAD_CALLS_LIMIT);
  const forOutcome = listed.map(({ call }) => ({
    id: call.id,
    at: call.startedAt ?? call.createdAt,
    dispositionStatus: call.handledDisposition ? (dispositionRule(call.handledDisposition)?.status ?? null) : null,
    disposition: call.handledDisposition,
    asked: callAsksOutcome(call),
  }));
  const since = forOutcome.reduce<Date | null>((min, c) => (min === null || c.at < min ? c.at : min), null);
  const { outcomes, loggable } = assignCallOutcomes(forOutcome, since ? await loadLoggedOutcomes(db, leadId, since) : []);
  // Unit 3.11: the rep's script tick sheet on each call.
  const sheets = await loadCallSheets(
    db,
    listed.map(({ call }) => call.id),
  );
  // Unit 4.6: each call's Coaching block, for the call's rep and admins only.
  const coaching = await loadCallCoaching(
    db,
    user,
    listed.map(({ call }) => ({
      id: call.id,
      agentUserId: call.agentUserId,
      missed: call.missed,
      leadId: call.leadId,
      hasTranscript: Boolean(call.aiTranscript?.length),
      transcriptArrivedAt: call.aiReportAt ?? call.createdAt,
    })),
  );

  // Unit 3.10 (several-contacts.md 3): on a lead with several contacts, each call names the contact it was with.
  const contacts = await loadContacts(db, leadId);
  const contactName = (id: string | null) => {
    if (!id || contacts.length < 2) return null;
    const c = contacts.find((x) => x.id === id);
    return c ? contactWithRole(c) : null;
  };
  const list: LeadCall[] = listed.map(({ call, agentUserName, agentUserEmail }) => {
    const insights = call.aiInsights ?? { moments: [], tags: [], actionItems: [] };
    return {
      id: call.id,
      startedAt: call.startedAt?.toISOString() ?? null,
      direction: directionOf(call.direction),
      missed: missedOf(call),
      ...agentOf({ ...call, agentUserName, agentUserEmail }),
      durationSeconds: call.durationSeconds,
      disposition: call.disposition,
      notes: call.notes,
      recordingUrl: safeRecordingUrl(call.recordingUrl),
      ai: call.aiReportAt
        ? {
            summary: call.aiSummary,
            sentiment: call.aiSentiment,
            score: call.aiScore,
            moments: insights.moments ?? [],
            tags: insights.tags ?? [],
            actionItems: insights.actionItems ?? [],
            at: call.aiReportAt.toISOString(),
          }
        : null,
      transcript: call.aiTranscript?.length
        ? call.aiTranscript.map((line) => ({ speaker: line.speaker, text: line.text, start: line.start }))
        : null,
      outcome: outcomes.get(call.id) ?? null,
      outcomeAsked: callAsksOutcome(call),
      outcomeLoggable: call.id === loggable,
      contactName: contactName(call.contactId),
      script: sheets.get(call.id) ?? null,
      coaching: coaching.get(call.id) ?? null,
    };
  });
  return { leadId: lead.id, doNotCall: lead.doNotCall, calls: list, more: rows.length > LEAD_CALLS_LIMIT };
}
