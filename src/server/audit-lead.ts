import { eq, inArray } from "drizzle-orm";
import { leads, organizations, users, type leadStatusHistory } from "@/db/schema";
import type { AuditAction } from "@/lib/audit";
import { audit, auditActorOf, auditDiff, type AuditActor, type AuditEntry } from "./audit";
import type { Tx } from "./leads";

/**
 * Unit 6.3: the audit row of a change to a lead, written by
 * `applyLeadChangeInTx` (src/server/leads.ts) in its transaction, right after
 * the lead's timeline row. Every change to a lead passes there (status, rep,
 * do not call, do not email, fields, notes, Trash and restore, exports to
 * JustCall, campaigns, emails, JustCall's, Instantly's, N8N's and the
 * mailbox's changes), so this is where those rows come from.
 *
 * `before` / `after` hold the lead's columns that changed (the rep also by
 * name, as `assignedRep`); the timeline row's note goes in `details.note`.
 */

type LeadRow = typeof leads.$inferSelect;
type HistoryRow = typeof leadStatusHistory.$inferSelect;
type HistoryKind = HistoryRow["kind"];

/** Columns compared for the diff: everything a person or an integration can change. */
const LEAD_AUDIT_COLUMNS = [
  "status",
  "assignedRepId",
  "personName",
  "contactRole",
  "phone",
  "workingEmail",
  "publishedEmailCandidate",
  "emailAllowed",
  "permissionEvidence",
  "workTab",
  "importedStatus",
  "nextStep",
  "dueDate",
  "agreedTime",
  "doNotCall",
  // Batch 8 merge (unit 3.10, several-contacts.md 6): the contact who asked for do not call.
  "doNotCallContactId",
  "doNotEmail",
  "doNotEmailReason",
  "justcallContactId",
  "justcallExportedAt",
  "deletedAt",
  // Unit 4.1 (merged into 6.3): the deal.
  "dealValueCents",
  "expectedCloseDate",
  // Unit 4.3b (merged after 6.3): where the lead came from, which only an admin corrects (and a merge fills).
  "source",
  "sourceDetail",
] as const satisfies readonly (keyof LeadRow)[];

/** Unit 4.1's Deal block: an edit that changes only these is `lead.deal_changed`. */
const DEAL_COLUMNS: ReadonlySet<string> = new Set(["dealValueCents", "expectedCloseDate"]);

function comparableValue(value: unknown): string {
  return value instanceof Date ? value.toISOString() : JSON.stringify(value ?? null);
}

const ACTION_OF_KIND: Partial<Record<HistoryKind, AuditAction>> = {
  status_change: "lead.status_changed",
  note: "lead.note_added",
  assignment: "lead.rep_changed",
  edit: "lead.edited",
  trashed: "lead.trashed",
  restored: "lead.restored",
  dnc_cleared: "lead.do_not_call_cleared",
  dne_cleared: "lead.do_not_email_cleared",
  justcall_export: "lead.exported_to_justcall",
  justcall_call: "lead.call_started",
  instantly_event: "lead.email_event",
  instantly_campaign_add: "lead.added_to_instantly_campaign",
  email_sent: "lead.email_sent",
  instantly_reply_sent: "lead.reply_sent",
  outreach_removed: "lead.removed_from_outreach",
  dialer_campaign_added: "lead.added_to_dialer_campaign",
  dialer_campaign_removed: "lead.removed_from_dialer_campaign",
  email_received: "lead.email_received",
  meeting: "lead.meeting_changed",
  track_started: "lead.follow_up",
  track_step: "lead.follow_up",
  track_ended: "lead.follow_up",
  task_cancelled: "task.cancelled",
};

/** Timeline kinds whose writer records its own, more specific audit row. */
const SELF_AUDITED_KINDS: ReadonlySet<HistoryKind> = new Set(["file_added", "file_removed"]);

/** The action of a lead change: by the timeline row's kind, sharpened by what actually changed. */
export function leadAuditAction(kind: HistoryKind, before: LeadRow, after: Record<string, unknown>): AuditAction {
  const statusChanged = after.status !== undefined && after.status !== before.status;
  if (kind === "status_change" && !statusChanged) {
    if (after.doNotCall === true && !before.doNotCall) return "lead.do_not_call_marked";
    if (after.doNotEmail === true && !before.doNotEmail) return "lead.do_not_email_marked";
    return "lead.outcome_logged";
  }
  if ((kind === "note" || kind === "instantly_event") && after.doNotEmail === true && !before.doNotEmail) return "lead.do_not_email_marked";
  if (kind === "edit") {
    const was = before as unknown as Record<string, unknown>;
    const changed = LEAD_AUDIT_COLUMNS.filter((k) => k in after && comparableValue(after[k]) !== comparableValue(was[k]));
    if (changed.length && changed.every((k) => DEAL_COLUMNS.has(k))) return "lead.deal_changed";
  }
  return ACTION_OF_KIND[kind] ?? "lead.changed";
}

async function repNames(tx: Tx, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string"))];
  if (!wanted.length) return new Map();
  const rows = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name?.trim() || r.email]));
}

export async function auditLeadChangeInTx(
  tx: Tx,
  actor: { id: string; email: string; name: string | null } | { system: string; label?: string | null },
  {
    before,
    after,
    row,
    organizationName,
    organizationRepChanged,
    triggeredById = null,
  }: {
    /** The assignment rules' change: the person whose action set them off, if any. */
    triggeredById?: string | null;
    before: LeadRow;
    /** The lead's values as written (the change's `set` over the row). */
    after: Record<string, unknown>;
    row: HistoryRow;
    organizationName: string;
    organizationRepChanged: boolean;
  },
): Promise<void> {
  const diff = auditDiff(before as unknown as Record<string, unknown>, after, LEAD_AUDIT_COLUMNS);
  // A file added or removed writes its own row (`file.uploaded` / `file.removed`, src/server/lead-files.ts).
  // An organization's own edit writes `organization.edited` and passes here with nothing of the lead's changed.
  if (!diff && (SELF_AUDITED_KINDS.has(row.kind) || row.kind === "edit")) return;
  const changes = diff ?? { before: {}, after: {} };
  if ("assignedRepId" in changes.after) {
    const names = await repNames(tx, [before.assignedRepId, after.assignedRepId as string | null]);
    changes.before.assignedRep = before.assignedRepId ? (names.get(before.assignedRepId) ?? "a removed user") : null;
    const next = after.assignedRepId as string | null;
    changes.after.assignedRep = next ? (names.get(next) ?? "a removed user") : null;
  }
  await audit(tx, {
    actor: auditActorOf(actor),
    action: leadAuditAction(row.kind, before, after),
    target: { type: "lead", id: before.id, label: organizationName },
    before: Object.keys(changes.before).length ? changes.before : null,
    after: Object.keys(changes.after).length ? changes.after : null,
    details: {
      organizationId: before.organizationId,
      timelineEntryId: row.id,
      // Instantly's notes quote the start of a reply (`timelineLine`): an email body is never stored here.
      ...(row.note && row.source !== "instantly" ? { note: row.note } : {}),
      ...(organizationRepChanged ? { organizationRepChanged: true } : {}),
      ...(triggeredById ? { triggeredById } : {}),
    },
  });
}

/**
 * The audit actor of a timeline row's author, for writers that only know the
 * row's `changedById` / `source` / `actorLabel` (cancelled tasks, the
 * follow-up engine's rows): the person when there is one, otherwise
 * `system:<source>` (`system:crm` for the CRM's own moves).
 */
export async function auditActorFromHistory(
  tx: Tx,
  row: { changedById: string | null; source: HistoryRow["source"] | null | undefined; actorLabel?: string | null },
): Promise<AuditActor> {
  if (row.changedById) {
    const [person] = await tx.select({ id: users.id, email: users.email, name: users.name }).from(users).where(eq(users.id, row.changedById)).limit(1);
    if (person) return person;
  }
  const source = row.source ?? "crm";
  return { system: source === "manual" ? "crm" : source, label: source === "n8n" || source === "mailbox" ? (row.actorLabel ?? null) : null };
}

/**
 * Unit 6.3 (done rule platform.md 7): one audit row for a task change, in the
 * task's transaction. The record is "<title> (<organization>)", so a search
 * by the organization's name finds its tasks too.
 */
export async function auditTaskInTx(
  tx: Tx,
  actor: AuditActor,
  action: AuditEntry["action"],
  lead: Pick<LeadRow, "id" | "organizationId">,
  task: { id: string; title: string },
  change: { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; details?: Record<string, unknown> } = {},
): Promise<void> {
  const [org] = await tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, lead.organizationId)).limit(1);
  await audit(tx, {
    actor,
    action,
    target: { type: "task", id: task.id, label: org ? `${task.title} (${org.name})` : task.title },
    before: change.before ?? null,
    after: change.after ?? null,
    details: { leadId: lead.id, organizationId: lead.organizationId, ...change.details },
  });
}

/**
 * Unit 6.3: a meeting's audit row, in the transaction of its change
 * (src/server/meetings.ts). The record is "<title> (<organization>)".
 */
export async function auditMeetingInTx(
  tx: Tx,
  actor: AuditActor,
  action: AuditEntry["action"],
  meeting: { id: string; leadId: string; title?: string | null },
  change: { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; details?: Record<string, unknown> } = {},
): Promise<void> {
  const [lead] = await tx
    .select({ organizationId: leads.organizationId, name: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, meeting.leadId))
    .limit(1);
  const title = meeting.title?.trim() || "Meeting";
  await audit(tx, {
    actor,
    action,
    target: { type: "meeting", id: meeting.id, label: lead ? `${title} (${lead.name})` : title },
    before: change.before ?? null,
    after: change.after ?? null,
    details: { leadId: meeting.leadId, ...(lead ? { organizationId: lead.organizationId } : {}), ...change.details },
  });
}
