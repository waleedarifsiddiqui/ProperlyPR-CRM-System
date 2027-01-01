import { and, desc, eq, getTableColumns, gte, ilike, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  apiKeys,
  auditLog,
  callScripts,
  leadComments,
  leadFiles,
  leads,
  meetings,
  n8nKeys,
  organizations,
  tasks,
  users,
  webhooks,
  workflowRules,
} from "@/db/schema";
import {
  actionsInGroup,
  AUDIT_ACTIONS,
  AUDIT_CSV_COLUMNS,
  AUDIT_PAGE_SIZE,
  AUDIT_SYSTEM_SOURCES,
  decodeAuditCursor,
  describeAuditRow,
  easternAuditValues,
  encodeAuditCursor,
  type AuditAction,
  type AuditGroup,
  type AuditPage,
  type AuditPersonOption,
  type AuditQuery,
  type AuditRowView,
} from "@/lib/audit";
import { toCsv } from "@/lib/csv";
import { EXPORT_LIMIT, isUuid } from "@/lib/lead-query";
import { easternDayRange } from "@/lib/sales-inbox";
import { formatEasternCsv } from "@/lib/time";
import { audit, auditFilter } from "./audit";
import { requireAdmin } from "./auth";

/**
 * Reading the audit log (unit 6.3; done rule docs/done/platform.md 7: "Admins
 * search by person, record, action and date; reps see nothing"). Every
 * function here starts with `requireAdmin()`, so a rep calling one gets
 * `ForbiddenError` whatever the page shows. Writing is `audit()` in
 * src/server/audit.ts.
 */

// --- Reading (admins only) -------------------------------------------------------

function actorCondition(actor: string): SQL {
  if (actor.startsWith("system:")) {
    const source = actor.slice("system:".length);
    // `system:n8n` and `system:n8n (Workflow)`. The source is escaped: `sign_in` and `follow_up` hold `_`.
    return or(eq(auditLog.actorLabel, `system:${source}`), sql`${auditLog.actorLabel} like ${`system:${escapeLike(source)} (%`}`)!;
  }
  return eq(auditLog.actorId, actor);
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function conditions(query: AuditQuery): SQL[] {
  const where: SQL[] = [];
  if (query.actor) where.push(actorCondition(query.actor));
  if (query.targetType) where.push(eq(auditLog.targetType, query.targetType));
  if (query.targetType && query.targetId) where.push(eq(auditLog.targetId, query.targetId));
  if (query.action) {
    if (query.action.startsWith("group:")) {
      const actions = actionsInGroup(query.action.slice("group:".length) as AuditGroup);
      where.push(actions.length ? inArray(auditLog.action, actions) : sql`false`);
    } else {
      where.push(eq(auditLog.action, query.action));
    }
  }
  const { start, end } = easternDayRange(query.from, query.to);
  if (start) where.push(gte(auditLog.at, start));
  if (end) where.push(lt(auditLog.at, end));
  if (query.q) {
    const pattern = `%${escapeLike(query.q)}%`;
    // The action's plain-English label too ("Changed status"), as the list shows it.
    const lower = query.q.toLowerCase();
    const labelled = (Object.keys(AUDIT_ACTIONS) as AuditAction[]).filter((a) => AUDIT_ACTIONS[a].label.toLowerCase().includes(lower));
    where.push(
      or(ilike(auditLog.targetLabel, pattern), ilike(auditLog.action, pattern), ...(labelled.length ? [inArray(auditLog.action, labelled)] : []))!,
    );
  }
  return where;
}

type StoredRow = typeof auditLog.$inferSelect;

function viewOf(row: StoredRow, href: string | null): AuditRowView {
  return {
    id: row.id,
    at: row.at.toISOString(),
    actorId: row.actorId,
    actorLabel: row.actorLabel,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    targetLabel: row.targetLabel,
    before: row.before ?? null,
    after: row.after ?? null,
    details: row.details ?? null,
    source: row.source,
    requestId: row.requestId,
    href,
  };
}

/**
 * Where each row's record opens, for the records that still exist: a lead,
 * task, comment, file or meeting opens its organization; an organization
 * itself; a user, the Users page; an N8N key, Settings → N8N. One query per
 * record type on the page (at most 50 rows).
 */
async function linksFor(db: Database, rows: StoredRow[]): Promise<Map<string, string>> {
  const idsOf = (type: string) => [...new Set(rows.filter((r) => r.targetType === type && r.targetId && isUuid(r.targetId)).map((r) => r.targetId!))];
  const links = new Map<string, string>();
  const key = (type: string, id: string) => `${type}:${id}`;
  const org = (id: string) => `/organizations/${id}`;

  const leadIds = idsOf("lead");
  const orgIds = idsOf("organization");
  const taskIds = idsOf("task");
  const commentIds = idsOf("comment");
  const fileIds = idsOf("file");
  const meetingIds = idsOf("meeting");
  const userIds = idsOf("user");
  const keyIds = idsOf("n8n_key");
  const [leadRows, orgRows, taskRows, commentRows, fileRows, meetingRows, userRows, keyRows] = await Promise.all([
    leadIds.length ? db.select({ id: leads.id, org: leads.organizationId }).from(leads).where(inArray(leads.id, leadIds)) : [],
    orgIds.length ? db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.id, orgIds)) : [],
    taskIds.length
      ? db.select({ id: tasks.id, org: leads.organizationId }).from(tasks).innerJoin(leads, eq(tasks.leadId, leads.id)).where(inArray(tasks.id, taskIds))
      : [],
    commentIds.length
      ? db
          .select({ id: leadComments.id, org: leads.organizationId })
          .from(leadComments)
          .innerJoin(leads, eq(leadComments.leadId, leads.id))
          .where(inArray(leadComments.id, commentIds))
      : [],
    fileIds.length ? db.select({ id: leadFiles.id, org: leadFiles.organizationId }).from(leadFiles).where(inArray(leadFiles.id, fileIds)) : [],
    meetingIds.length
      ? db.select({ id: meetings.id, org: leads.organizationId }).from(meetings).innerJoin(leads, eq(meetings.leadId, leads.id)).where(inArray(meetings.id, meetingIds))
      : [],
    userIds.length ? db.select({ id: users.id }).from(users).where(inArray(users.id, userIds)) : [],
    keyIds.length ? db.select({ id: n8nKeys.id }).from(n8nKeys).where(inArray(n8nKeys.id, keyIds)) : [],
  ]);
  for (const r of leadRows) links.set(key("lead", r.id), org(r.org));
  for (const r of orgRows) links.set(key("organization", r.id), org(r.id));
  for (const r of taskRows) links.set(key("task", r.id), org(r.org));
  for (const r of commentRows) links.set(key("comment", r.id), org(r.org));
  for (const r of fileRows) links.set(key("file", r.id), org(r.org));
  for (const r of meetingRows) links.set(key("meeting", r.id), org(r.org));
  for (const r of userRows) links.set(key("user", r.id), "/settings/users");
  for (const r of keyRows) links.set(key("n8n_key", r.id), "/settings/n8n");
  // Batch 6 merge: API keys, webhooks (unit 6.2) and workflow rules (unit 6.1) open their Settings pages.
  const apiKeyIds = idsOf("api_key");
  const webhookIds = idsOf("webhook");
  const ruleIds = idsOf("workflow_rule");
  const [apiKeyRows, webhookRows, ruleRows] = await Promise.all([
    apiKeyIds.length ? db.select({ id: apiKeys.id }).from(apiKeys).where(inArray(apiKeys.id, apiKeyIds)) : [],
    webhookIds.length ? db.select({ id: webhooks.id }).from(webhooks).where(inArray(webhooks.id, webhookIds)) : [],
    ruleIds.length ? db.select({ id: workflowRules.id }).from(workflowRules).where(inArray(workflowRules.id, ruleIds)) : [],
  ]);
  for (const r of apiKeyRows) links.set(key("api_key", r.id), "/settings/api-keys");
  for (const r of webhookRows) links.set(key("webhook", r.id), "/settings/webhooks");
  for (const r of ruleRows) links.set(key("workflow_rule", r.id), "/settings");
  // Batch 7 merge: a call script that still exists (unit 3.11) opens Settings, where its card is.
  const scriptIds = idsOf("call_script");
  const scriptRows = scriptIds.length ? await db.select({ id: callScripts.id }).from(callScripts).where(inArray(callScripts.id, scriptIds)) : [];
  for (const r of scriptRows) links.set(key("call_script", r.id), "/settings");
  for (const r of rows) {
    if (r.targetType === "settings") links.set(key("settings", r.targetId ?? ""), "/settings");
  }
  return links;
}

/** The Person filter: everyone who has a user row (by name), then the system sources. */
async function personOptions(db: Database): Promise<AuditPersonOption[]> {
  const people = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).orderBy(users.email);
  const named = people
    .map((p) => ({ value: p.id, label: p.name?.trim() ? `${p.name.trim()} (${p.email})` : p.email }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const systems = Object.entries(AUDIT_SYSTEM_SOURCES).map(([source, label]) => ({ value: `system:${source}`, label: `${label} (system)` }));
  return [...named, ...systems];
}

/** One page of the log, newest first, after `query.cursor` (keyset paging: no OFFSET). Admins only. */
export async function listAudit(query: AuditQuery): Promise<AuditPage> {
  await requireAdmin();
  const db = await getDb();
  const where = conditions(query);
  const cursor = decodeAuditCursor(query.cursor);
  if (cursor) {
    // Row comparison at full (microsecond) precision: the cursor's time is text, cast here.
    where.push(sql`(${auditLog.at}, ${auditLog.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
  }
  const [found, people] = await Promise.all([
    db
      .select({
        ...getTableColumns(auditLog),
        // The exact stored time, for the next page's cursor (a JS Date would drop the microseconds).
        cursorAt: sql<string>`to_char(${auditLog.at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(auditLog)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(auditLog.at), desc(auditLog.id))
      .limit(AUDIT_PAGE_SIZE + 1),
    personOptions(db),
  ]);
  const rows = found.slice(0, AUDIT_PAGE_SIZE);
  const links = await linksFor(db, rows);
  const last = rows.at(-1);
  return {
    rows: rows.map((r) => viewOf(r, r.targetId ? (links.get(`${r.targetType}:${r.targetId}`) ?? null) : null)),
    nextCursor: found.length > AUDIT_PAGE_SIZE && last ? encodeAuditCursor(last.cursorAt, last.id) : null,
    paged: Boolean(cursor),
    people,
  };
}

/**
 * "Download CSV": every row of the current filter, newest first, at most
 * EXPORT_LIMIT (10,000), in `AUDIT_CSV_COLUMNS`, times in US Eastern. Admins
 * only. The download itself is recorded (`export.audit_csv`) with the filter
 * and the row count.
 */
export async function exportAuditCsv(query: AuditQuery): Promise<{ csv: string; rowCount: number; truncated: boolean }> {
  const admin = await requireAdmin();
  const db = await getDb();
  const where = conditions({ ...query, cursor: null });
  const found = await db
    .select()
    .from(auditLog)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(EXPORT_LIMIT + 1);
  const rows = found.slice(0, EXPORT_LIMIT);
  const json = (value: unknown) => (value == null ? "" : JSON.stringify(value));
  const csv = toCsv(
    AUDIT_CSV_COLUMNS,
    rows.map((r) => [
      formatEasternCsv(r.at),
      r.actorLabel,
      r.action,
      describeAuditRow({ action: r.action, before: r.before ?? null, after: r.after ?? null, details: r.details ?? null }),
      r.targetType,
      r.targetId,
      r.targetLabel,
      json(easternAuditValues(r.before)),
      json(easternAuditValues(r.after)),
      json(easternAuditValues(r.details)),
      r.source,
      r.requestId,
    ]),
  );
  await audit(db, {
    actor: admin,
    action: "export.audit_csv",
    target: { type: "export", label: "Audit log" },
    details: { filter: auditFilter({ ...query, cursor: null }), rows: rows.length, truncated: found.length > EXPORT_LIMIT },
  });
  return { csv, rowCount: rows.length, truncated: found.length > EXPORT_LIMIT };
}
