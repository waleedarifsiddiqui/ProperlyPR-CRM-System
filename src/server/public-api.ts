import { and, asc, eq, gte, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import { calls, leads, organizations, tasks, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { LEAD_STATUSES, type LeadStatus } from "@/lib/status-values";
import type { Tx } from "./leads";

/**
 * The public read API's resources (unit 6.2, done rule platform.md 5;
 * docs/api.md). Read only: nothing here writes. The route
 * (src/app/api/v1/[[...path]]/route.ts) and the key, rate limit and log
 * around it are in src/server/public-api-handler.ts.
 *
 * Visibility: admin-level. A key is made by an admin and sees what an admin
 * sees: every organization, lead, call, email and task. Left out on purpose:
 * tokens, secrets, hashes, `permission_evidence`, JustCall's raw payloads and
 * AI transcripts, Gmail ids and raw headers (an email carries what the inbox
 * shows: from, to, subject, text, attachment names).
 *
 * Every list is ordered by `updated_at`, then `id`, and paged with an opaque
 * cursor holding the last row's `updated_at` (to the microsecond, as text)
 * and `id`, so a row changed while a client pages moves to the end instead of
 * being skipped. Field names are snake_case; times are ISO 8601 in UTC.
 */

type Db = Database | Tx;
export type ApiItem = Record<string, unknown>;

export const API_RESOURCES = ["organizations", "leads", "calls", "emails", "tasks", "users"] as const;
export type ApiResource = (typeof API_RESOURCES)[number];

export const API_DEFAULT_LIMIT = 100;
export const API_MAX_LIMIT = 500;

/** A refusal the handler answers as `{ error, status }`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function isApiResource(value: string): value is ApiResource {
  return (API_RESOURCES as readonly string[]).includes(value);
}

// --- Query parameters -------------------------------------------------------------

interface Cursor {
  t: string;
  i: string;
}

export interface ListQuery {
  limit: number;
  cursor: Cursor | null;
  updatedSince: Date | null;
  includeTrashed: boolean;
  filters: Record<string, string>;
}

/** The filters each resource takes, besides `limit`, `cursor` and `updated_since`. */
const FILTERS: Record<ApiResource, readonly string[]> = {
  organizations: ["include_trashed", "rep"],
  leads: ["include_trashed", "status", "rep", "organization"],
  calls: ["lead", "since"],
  emails: ["lead", "since", "direction"],
  tasks: ["lead", "owner", "open"],
  users: [],
};

const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as Cursor).t === "string" &&
      CURSOR_TIME.test((parsed as Cursor).t) &&
      isUuid((parsed as Cursor).i)
    ) {
      return { t: (parsed as Cursor).t, i: (parsed as Cursor).i };
    }
  } catch {
    // Falls through to the refusal below.
  }
  throw new ApiError(400, "The cursor isn't one this API gave out. Start again without it.");
}

/** An ISO 8601 date or date-time (a date alone is midnight UTC). */
export function parseIsoTime(value: string, name: string): Date {
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(text)) {
    throw new ApiError(400, `${name} must be an ISO 8601 time, like 2027-01-01T00:00:00Z.`);
  }
  const at = new Date(/T| /.test(text) && !/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? `${text.replace(" ", "T")}Z` : text);
  if (Number.isNaN(at.getTime())) throw new ApiError(400, `${name} isn't a real time.`);
  return at;
}

/** Reads a list request's query string; anything it doesn't know is refused, so a typo isn't silently ignored. */
export function parseListQuery(resource: ApiResource, params: URLSearchParams): ListQuery {
  const allowed = new Set(["limit", "cursor", "updated_since", ...FILTERS[resource]]);
  const filters: Record<string, string> = {};
  let limit = API_DEFAULT_LIMIT;
  let cursor: Cursor | null = null;
  let updatedSince: Date | null = null;
  for (const name of new Set(params.keys())) {
    if (!allowed.has(name)) {
      throw new ApiError(400, `Unknown parameter "${name}". ${resource} takes: ${[...allowed].join(", ")}.`);
    }
    if (params.getAll(name).length > 1) throw new ApiError(400, `Give "${name}" once.`);
    const value = params.get(name)!;
    if (name === "limit") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > API_MAX_LIMIT) {
        throw new ApiError(400, `limit must be a whole number from 1 to ${API_MAX_LIMIT}.`);
      }
      limit = Number(value);
    } else if (name === "cursor") {
      cursor = decodeCursor(value);
    } else if (name === "updated_since") {
      updatedSince = parseIsoTime(value, "updated_since");
    } else {
      filters[name] = value.trim();
    }
  }
  const includeTrashed = readFlag(filters, "include_trashed") ?? false;
  return { limit, cursor, updatedSince, includeTrashed, filters };
}

function readFlag(filters: Record<string, string>, name: string): boolean | null {
  const value = filters[name];
  if (value === undefined) return null;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new ApiError(400, `${name} must be 1 or 0.`);
}

function readId(filters: Record<string, string>, name: string): string | null {
  const value = filters[name];
  if (value === undefined) return null;
  if (!isUuid(value)) throw new ApiError(400, `${name} must be an id (a UUID).`);
  return value.toLowerCase();
}

/** `rep`/`owner`: a user id, or `none` for nobody. */
function readPerson(filters: Record<string, string>, name: string): string | "none" | null {
  if (filters[name] === "none") return "none";
  return readId(filters, name);
}

function readStatuses(filters: Record<string, string>): LeadStatus[] | null {
  const value = filters.status;
  if (value === undefined) return null;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = list.filter((s) => !(LEAD_STATUSES as readonly string[]).includes(s));
  if (!list.length || unknown.length) {
    throw new ApiError(400, `status must be one or more of ${LEAD_STATUSES.join(", ")}, separated by commas.`);
  }
  return list as LeadStatus[];
}

// --- Shared helpers ---------------------------------------------------------------

/** The column's value as text to the microsecond, UTC ("2027-01-01T10:00:00.123456Z"): the cursor's time. */
function cursorTime(column: AnyPgColumn | SQL): SQL<string> {
  return sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** `(updated_at, id) > (cursor)`: the rows after the cursor. */
function afterCursor(updatedAt: AnyPgColumn | SQL, id: AnyPgColumn | SQL, cursor: Cursor | null): SQL | undefined {
  if (!cursor) return undefined;
  return sql`(${updatedAt}, ${id}) > (${cursor.t}::timestamptz, ${cursor.i}::uuid)`;
}

/**
 * A time as ISO 8601 UTC. Columns come back as `Date`; raw SQL (the email
 * union, `coalesce`) may come back in Postgres' text form
 * ("2027-01-01 10:00:00.123456+00"), which is normalised first.
 */
function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value)
    .trim()
    .replace(" ", "T")
    .replace(/([+-]\d{2})$/, "$1:00");
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? String(value) : at.toISOString();
}

/** A boolean from a column or raw SQL (where a driver could hand back "t"/"f"). */
function bool(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}

/** A JSON array from raw SQL (parsed by the driver, or still text). */
function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

interface Page {
  data: ApiItem[];
  next_cursor: string | null;
}

function page(rows: { item: ApiItem; cursorTs: string }[], limit: number): Page {
  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : rows;
  const last = shown[shown.length - 1];
  return {
    data: shown.map((r) => r.item),
    next_cursor: more && last ? encodeCursor({ t: last.cursorTs, i: String(last.item.id) }) : null,
  };
}

// --- Organizations ----------------------------------------------------------------

const orgColumns = {
  id: organizations.id,
  name: organizations.name,
  industry: organizations.industry,
  ein: organizations.ein,
  website: organizations.website,
  domain: organizations.domain,
  mailingAddress: organizations.mailingAddress,
  focusArea: organizations.focusArea,
  mission: organizations.mission,
  reportedRevenueUsd: organizations.reportedRevenueUsd,
  taxPeriod: organizations.taxPeriod,
  researchNotes: organizations.researchNotes,
  researchSource: organizations.researchSource,
  assignedRepId: organizations.assignedRepId,
  importBatchId: organizations.importBatchId,
  deletedAt: organizations.deletedAt,
  createdAt: organizations.createdAt,
  updatedAt: organizations.updatedAt,
  // Do not call lives on the lead; an organization is do not call when any of its leads is. (The outer
  // column is written out in full: in a one-table select Drizzle leaves it unqualified, and inside the
  // subquery "id" would be the lead's.)
  doNotCall: sql<boolean>`exists (select 1 from leads l where l.organization_id = "organizations"."id" and l.do_not_call)`,
  leadIds: sql<string[]>`coalesce((select json_agg(l.id order by l.created_at, l.id) from leads l where l.organization_id = "organizations"."id"), '[]'::json)`,
  cursorTs: cursorTime(organizations.updatedAt),
};

type OrgRow = { [K in keyof typeof orgColumns]: unknown };

function orgItem(r: OrgRow): ApiItem {
  return {
    id: r.id,
    name: r.name,
    industry: r.industry,
    ein: r.ein,
    website: r.website,
    domain: r.domain,
    mailing_address: r.mailingAddress,
    focus_area: r.focusArea,
    mission: r.mission,
    reported_revenue_usd: r.reportedRevenueUsd,
    tax_period: r.taxPeriod,
    research_notes: r.researchNotes,
    research_source: r.researchSource,
    assigned_rep_id: r.assignedRepId,
    do_not_call: bool(r.doNotCall),
    lead_ids: jsonArray(r.leadIds),
    import_batch_id: r.importBatchId,
    deleted_at: iso(r.deletedAt),
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

async function selectOrganizations(db: Db, where: SQL | undefined, limit?: number) {
  const query = db
    .select(orgColumns)
    .from(organizations)
    .where(where)
    .orderBy(asc(organizations.updatedAt), asc(organizations.id));
  const rows = limit ? await query.limit(limit) : await query;
  return rows.map((r) => ({ item: orgItem(r), cursorTs: r.cursorTs }));
}

async function listOrganizations(db: Db, q: ListQuery): Promise<Page> {
  const rep = readPerson(q.filters, "rep");
  const where = and(
    q.includeTrashed ? undefined : isNull(organizations.deletedAt),
    rep === "none" ? isNull(organizations.assignedRepId) : rep ? eq(organizations.assignedRepId, rep) : undefined,
    q.updatedSince ? gte(organizations.updatedAt, q.updatedSince) : undefined,
    afterCursor(organizations.updatedAt, organizations.id, q.cursor),
  );
  return page(await selectOrganizations(db, where, q.limit + 1), q.limit);
}

// --- Leads ------------------------------------------------------------------------

const leadColumns = {
  id: leads.id,
  organizationId: leads.organizationId,
  organizationName: organizations.name,
  personName: leads.personName,
  contactRole: leads.contactRole,
  phone: leads.phone,
  workingEmail: leads.workingEmail,
  publishedEmailCandidate: leads.publishedEmailCandidate,
  emailAllowed: leads.emailAllowed,
  workTab: leads.workTab,
  importedStatus: leads.importedStatus,
  status: leads.status,
  nextStep: leads.nextStep,
  dueDate: leads.dueDate,
  agreedTime: leads.agreedTime,
  doNotCall: leads.doNotCall,
  doNotEmail: leads.doNotEmail,
  doNotEmailReason: leads.doNotEmailReason,
  doNotEmailAt: leads.doNotEmailAt,
  assignedRepId: leads.assignedRepId,
  justcallExportedAt: leads.justcallExportedAt,
  version: leads.version,
  // A lead is in Trash when it or its organization is.
  deletedAt: sql<Date | null>`coalesce(${leads.deletedAt}, ${organizations.deletedAt})`,
  createdAt: leads.createdAt,
  updatedAt: leads.updatedAt,
  cursorTs: cursorTime(leads.updatedAt),
};

type LeadRow = { [K in keyof typeof leadColumns]: unknown };

function leadItem(r: LeadRow): ApiItem {
  return {
    id: r.id,
    organization_id: r.organizationId,
    organization_name: r.organizationName,
    person_name: r.personName,
    contact_role: r.contactRole,
    phone: r.phone,
    working_email: r.workingEmail,
    published_email_candidate: r.publishedEmailCandidate,
    email_allowed: r.emailAllowed,
    work_tab: r.workTab,
    imported_status: r.importedStatus,
    status: r.status,
    next_step: r.nextStep,
    due_date: r.dueDate,
    agreed_time: iso(r.agreedTime),
    do_not_call: Boolean(r.doNotCall),
    do_not_email: Boolean(r.doNotEmail),
    do_not_email_reason: r.doNotEmailReason,
    do_not_email_at: iso(r.doNotEmailAt),
    assigned_rep_id: r.assignedRepId,
    justcall_exported_at: iso(r.justcallExportedAt),
    version: r.version,
    deleted_at: iso(r.deletedAt),
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

async function selectLeads(db: Db, where: SQL | undefined, limit?: number) {
  const query = db
    .select(leadColumns)
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(where)
    .orderBy(asc(leads.updatedAt), asc(leads.id));
  const rows = limit ? await query.limit(limit) : await query;
  return rows.map((r) => ({ item: leadItem(r), cursorTs: r.cursorTs }));
}

async function listLeads(db: Db, q: ListQuery): Promise<Page> {
  const statuses = readStatuses(q.filters);
  const rep = readPerson(q.filters, "rep");
  const organization = readId(q.filters, "organization");
  const where = and(
    q.includeTrashed ? undefined : and(isNull(leads.deletedAt), isNull(organizations.deletedAt)),
    statuses ? inArray(leads.status, statuses) : undefined,
    rep === "none" ? isNull(leads.assignedRepId) : rep ? eq(leads.assignedRepId, rep) : undefined,
    organization ? eq(leads.organizationId, organization) : undefined,
    q.updatedSince ? gte(leads.updatedAt, q.updatedSince) : undefined,
    afterCursor(leads.updatedAt, leads.id, q.cursor),
  );
  return page(await selectLeads(db, where, q.limit + 1), q.limit);
}

/** Leads as the API returns them, by id (Trash included), for webhook payloads. */
export async function loadApiLeads(db: Db, ids: readonly string[]): Promise<ApiItem[]> {
  const out: ApiItem[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    if (part.length) out.push(...(await selectLeads(db, inArray(leads.id, part))).map((r) => r.item));
  }
  return out;
}

// --- Calls ------------------------------------------------------------------------

const callColumns = {
  id: calls.id,
  leadId: calls.leadId,
  source: calls.source,
  justcallCallId: calls.justcallCallId,
  direction: calls.direction,
  contactPhone: calls.contactPhone,
  contactNumberRaw: calls.contactNumberRaw,
  justcallNumber: calls.justcallNumber,
  agentUserId: calls.agentUserId,
  agentEmail: calls.agentEmail,
  agentName: calls.agentName,
  matchStatus: calls.matchStatus,
  startedAt: calls.startedAt,
  endedAt: calls.endedAt,
  durationSeconds: calls.durationSeconds,
  disposition: calls.disposition,
  notes: calls.notes,
  recordingUrl: calls.recordingUrl,
  callType: calls.callType,
  missed: calls.missed,
  missedReason: calls.missedReason,
  aiSummary: calls.aiSummary,
  aiSentiment: calls.aiSentiment,
  createdAt: calls.createdAt,
  updatedAt: calls.updatedAt,
  cursorTs: cursorTime(calls.updatedAt),
};

type CallRow = { [K in keyof typeof callColumns]: unknown };

function callItem(r: CallRow): ApiItem {
  return {
    id: r.id,
    lead_id: r.leadId,
    source: r.source,
    justcall_call_id: r.justcallCallId,
    direction: r.direction,
    contact_phone: r.contactPhone,
    contact_number: r.contactNumberRaw,
    justcall_number: r.justcallNumber,
    agent_user_id: r.agentUserId,
    agent_email: r.agentEmail,
    agent_name: r.agentName,
    match_status: r.matchStatus,
    started_at: iso(r.startedAt),
    ended_at: iso(r.endedAt),
    duration_seconds: r.durationSeconds,
    disposition: r.disposition,
    notes: r.notes,
    recording_url: r.recordingUrl,
    call_type: r.callType,
    missed: Boolean(r.missed),
    missed_reason: r.missedReason,
    ai_summary: r.aiSummary,
    ai_sentiment: r.aiSentiment,
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

async function selectCalls(db: Db, where: SQL | undefined, limit?: number) {
  const query = db.select(callColumns).from(calls).where(where).orderBy(asc(calls.updatedAt), asc(calls.id));
  const rows = limit ? await query.limit(limit) : await query;
  return rows.map((r) => ({ item: callItem(r), cursorTs: r.cursorTs }));
}

async function listCalls(db: Db, q: ListQuery): Promise<Page> {
  const lead = readId(q.filters, "lead");
  const since = q.filters.since !== undefined ? parseIsoTime(q.filters.since, "since") : null;
  const where = and(
    lead ? eq(calls.leadId, lead) : undefined,
    since ? sql`coalesce(${calls.startedAt}, ${calls.createdAt}) >= ${since.toISOString()}::timestamptz` : undefined,
    q.updatedSince ? gte(calls.updatedAt, q.updatedSince) : undefined,
    afterCursor(calls.updatedAt, calls.id, q.cursor),
  );
  return page(await selectCalls(db, where, q.limit + 1), q.limit);
}

/** A call as the API returns it, for the `call.logged` payload. */
export async function loadApiCall(db: Db, id: string): Promise<ApiItem | null> {
  return (await selectCalls(db, eq(calls.id, id)))[0]?.item ?? null;
}

// --- Emails (sent from the CRM through Gmail, and received in the shared inbox) ---

/**
 * One list of both tables: `lead_emails` (sent from the CRM, `direction`
 * "sent") and `received_emails` (the shared inbox, "received"; `lead_id` null
 * while one is on Review). Ids are UUIDs from one generator, so one id names
 * one email.
 */
const EMAILS = sql`(
  select e.id, 'sent'::text as direction, e.lead_id, e.from_email, null::text as from_name, null::text as reply_to_email,
    e.to_email as to_emails, e.subject, e.body_text, '[]'::jsonb as attachment_names, e.sent_at as at, e.sent_by_id,
    null::text as matched_by, null::timestamptz as dismissed_at, e.created_at, e.updated_at
  from lead_emails e
  union all
  select r.id, 'received'::text, r.lead_id, r.from_email, r.from_name, r.reply_to_email,
    r.to_emails, r.subject, r.body_text, r.attachment_names, r.received_at, null::uuid,
    r.matched_by, r.dismissed_at, r.created_at, r.updated_at
  from received_emails r
) x`;

const X = {
  id: sql`x.id`,
  updatedAt: sql`x.updated_at`,
};

interface EmailRow {
  id: string;
  direction: string;
  lead_id: string | null;
  from_email: string;
  from_name: string | null;
  reply_to_email: string | null;
  to_emails: string | null;
  subject: string | null;
  body_text: string | null;
  attachment_names: unknown;
  at: unknown;
  sent_by_id: string | null;
  matched_by: string | null;
  dismissed_at: unknown;
  created_at: unknown;
  updated_at: unknown;
  cursor_ts: string;
  [key: string]: unknown;
}

function emailItem(r: EmailRow): ApiItem {
  return {
    id: r.id,
    direction: r.direction,
    lead_id: r.lead_id,
    from_email: r.from_email,
    from_name: r.from_name,
    reply_to_email: r.reply_to_email,
    to: r.to_emails,
    subject: r.subject,
    body_text: r.body_text,
    attachment_names: jsonArray(r.attachment_names),
    at: iso(r.at),
    sent_by_id: r.sent_by_id,
    matched_by: r.matched_by,
    dismissed_at: iso(r.dismissed_at),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

async function selectEmails(db: Db, where: SQL | undefined, limit?: number) {
  const result = await db.execute<EmailRow>(sql`
    select x.*, ${cursorTime(X.updatedAt)} as cursor_ts
    from ${EMAILS}
    ${where ? sql`where ${where}` : sql``}
    order by x.updated_at asc, x.id asc
    ${limit ? sql`limit ${limit}` : sql``}`);
  return result.rows.map((r) => ({ item: emailItem(r), cursorTs: r.cursor_ts }));
}

async function listEmails(db: Db, q: ListQuery): Promise<Page> {
  const lead = readId(q.filters, "lead");
  const since = q.filters.since !== undefined ? parseIsoTime(q.filters.since, "since") : null;
  const direction = q.filters.direction;
  if (direction !== undefined && direction !== "sent" && direction !== "received") {
    throw new ApiError(400, "direction must be sent or received.");
  }
  const where = and(
    lead ? sql`x.lead_id = ${lead}::uuid` : undefined,
    since ? sql`x.at >= ${since.toISOString()}::timestamptz` : undefined,
    direction ? sql`x.direction = ${direction}` : undefined,
    q.updatedSince ? sql`x.updated_at >= ${q.updatedSince.toISOString()}::timestamptz` : undefined,
    afterCursor(X.updatedAt, X.id, q.cursor),
  );
  return page(await selectEmails(db, where, q.limit + 1), q.limit);
}

/** An email as the API returns it, for the `email.reply_received` payload. */
export async function loadApiEmail(db: Db, id: string): Promise<ApiItem | null> {
  return (await selectEmails(db, sql`x.id = ${id}::uuid`))[0]?.item ?? null;
}

// --- Tasks ------------------------------------------------------------------------

const taskColumns = {
  id: tasks.id,
  leadId: tasks.leadId,
  organizationId: tasks.organizationId,
  ownerId: tasks.ownerId,
  createdById: tasks.createdById,
  type: tasks.type,
  title: tasks.title,
  note: tasks.note,
  dueAt: tasks.dueAt,
  status: tasks.status,
  completedAt: tasks.completedAt,
  completedById: tasks.completedById,
  cancelledAt: tasks.cancelledAt,
  cancelReason: tasks.cancelReason,
  trackId: tasks.trackId,
  defaultStep: tasks.defaultStep,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
  cursorTs: cursorTime(tasks.updatedAt),
};

type TaskRow = { [K in keyof typeof taskColumns]: unknown };

function taskItem(r: TaskRow): ApiItem {
  return {
    id: r.id,
    lead_id: r.leadId,
    organization_id: r.organizationId,
    owner_id: r.ownerId,
    created_by_id: r.createdById,
    type: r.type,
    title: r.title,
    note: r.note,
    due_at: iso(r.dueAt),
    status: r.status,
    completed_at: iso(r.completedAt),
    completed_by_id: r.completedById,
    cancelled_at: iso(r.cancelledAt),
    cancel_reason: r.cancelReason,
    follow_up_step: r.trackId !== null,
    default_step: r.defaultStep,
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

async function selectTasks(db: Db, where: SQL | undefined, limit?: number) {
  const query = db.select(taskColumns).from(tasks).where(where).orderBy(asc(tasks.updatedAt), asc(tasks.id));
  const rows = limit ? await query.limit(limit) : await query;
  return rows.map((r) => ({ item: taskItem(r), cursorTs: r.cursorTs }));
}

async function listTasks(db: Db, q: ListQuery): Promise<Page> {
  const lead = readId(q.filters, "lead");
  const owner = readPerson(q.filters, "owner");
  const open = readFlag(q.filters, "open");
  const where = and(
    lead ? eq(tasks.leadId, lead) : undefined,
    owner === "none" ? isNull(tasks.ownerId) : owner ? eq(tasks.ownerId, owner) : undefined,
    open === true ? eq(tasks.status, "open") : open === false ? sql`${tasks.status} <> 'open'` : undefined,
    q.updatedSince ? gte(tasks.updatedAt, q.updatedSince) : undefined,
    afterCursor(tasks.updatedAt, tasks.id, q.cursor),
  );
  return page(await selectTasks(db, where, q.limit + 1), q.limit);
}

// --- Users (id, name, emails, role, status only) ----------------------------------

const userColumns = {
  id: users.id,
  name: users.name,
  email: users.email,
  // Written out in full, as for organizations above.
  extraEmails: sql<string[]>`coalesce((select json_agg(ue.email order by ue.created_at, ue.email) from user_emails ue where ue.user_id = "users"."id"), '[]'::json)`,
  role: users.role,
  status: users.status,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
  cursorTs: cursorTime(users.updatedAt),
};

type UserRow = { [K in keyof typeof userColumns]: unknown };

function userItem(r: UserRow): ApiItem {
  return {
    id: r.id,
    name: r.name,
    // The primary sign-in email first, then the extra ones (unit 3.31).
    emails: [r.email, ...jsonArray(r.extraEmails)],
    role: r.role,
    status: r.status,
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

async function selectUsers(db: Db, where: SQL | undefined, limit?: number) {
  const query = db.select(userColumns).from(users).where(where).orderBy(asc(users.updatedAt), asc(users.id));
  const rows = limit ? await query.limit(limit) : await query;
  return rows.map((r) => ({ item: userItem(r), cursorTs: r.cursorTs }));
}

async function listUsers(db: Db, q: ListQuery): Promise<Page> {
  const where = and(
    q.updatedSince ? gte(users.updatedAt, q.updatedSince) : undefined,
    afterCursor(users.updatedAt, users.id, q.cursor),
  );
  return page(await selectUsers(db, where, q.limit + 1), q.limit);
}

// --- Dispatch ---------------------------------------------------------------------

const LISTS: Record<ApiResource, (db: Db, q: ListQuery) => Promise<Page>> = {
  organizations: listOrganizations,
  leads: listLeads,
  calls: listCalls,
  emails: listEmails,
  tasks: listTasks,
  users: listUsers,
};

const ONE: Record<ApiResource, (db: Db, id: string) => Promise<ApiItem | null>> = {
  organizations: async (db, id) => (await selectOrganizations(db, eq(organizations.id, id)))[0]?.item ?? null,
  leads: async (db, id) => (await selectLeads(db, eq(leads.id, id)))[0]?.item ?? null,
  calls: loadApiCall,
  emails: loadApiEmail,
  tasks: async (db, id) => (await selectTasks(db, eq(tasks.id, id)))[0]?.item ?? null,
  users: async (db, id) => (await selectUsers(db, eq(users.id, id)))[0]?.item ?? null,
};

/** `GET /api/v1/<resource>`: one page. */
export async function listApiResource(db: Db, resource: ApiResource, params: URLSearchParams): Promise<Page> {
  return LISTS[resource](db, parseListQuery(resource, params));
}

/** `GET /api/v1/<resource>/<id>`: one record (Trash included, with `deleted_at`), or 404. */
export async function getApiResource(db: Db, resource: ApiResource, id: string, params: URLSearchParams): Promise<{ data: ApiItem }> {
  const unknown = [...new Set(params.keys())];
  if (unknown.length) throw new ApiError(400, `Unknown parameter "${unknown[0]}". A single record takes none.`);
  const notFound = new ApiError(404, `No ${resource.replace(/s$/, "")} with that id.`);
  if (!isUuid(id)) throw notFound;
  const item = await ONE[resource](db, id.toLowerCase());
  if (!item) throw notFound;
  return { data: item };
}
