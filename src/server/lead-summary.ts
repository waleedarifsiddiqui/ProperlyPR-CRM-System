import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import { importBatches, leadCampaigns, leadDialerCampaigns, leadStatusHistory, leadTags, leads, organizations, reviewItems, tags, users } from "@/db/schema";
import type { ChangeEntry, LeadCampaignView, LeadSummary } from "@/lib/lead-types";
import type { DialerCampaignView } from "@/lib/sales-dialer";
import { outreachBlock } from "@/lib/outreach";
import { readTagChips } from "@/lib/tags";
import type { SlotCalendar } from "@/lib/meeting-state";
import { slotCalendarSql } from "./meeting-state";
import { obligationColumns, obligationOwnerJoin, obligationOwners, obligationTask, obligationTaskJoin, toObligation, type ObligationRow } from "./obligation";

/**
 * Reading a lead's summary, one timeline entry and an import's reassignments,
 * as they are stored now.
 *
 * Shared by src/server/leads.ts (lists, the board, Today, publishing a change)
 * and by the live-updates transport (src/server/live-transport.ts), which
 * rebuilds an event from the small envelope another server instance sent over
 * Postgres NOTIFY. No session here: callers do their own checks (leads.ts
 * starts every exported function with `requireUser()`; live events are
 * filtered per person by `eventForViewer`). This module must not import
 * src/server/auth.ts, so start-up code can load it.
 */

/** The name shown for a person: their name, or the part of the email before @. */
export function displayName(user: { name: string | null; email: string } | null): string | null {
  if (!user) return null;
  return user.name?.trim() || user.email.split("@")[0];
}

export const summaryColumns = {
  id: leads.id,
  organizationId: leads.organizationId,
  organizationName: organizations.name,
  industry: organizations.industry,
  mailingAddress: organizations.mailingAddress,
  website: organizations.website,
  personName: leads.personName,
  contactRole: leads.contactRole,
  phone: leads.phone,
  workingEmail: leads.workingEmail,
  publishedEmailCandidate: leads.publishedEmailCandidate,
  emailAllowed: leads.emailAllowed,
  workTab: leads.workTab,
  status: leads.status,
  nextStep: leads.nextStep,
  dueDate: leads.dueDate,
  agreedTime: leads.agreedTime,
  doNotCall: leads.doNotCall,
  /**
   * An open `dnc_phone` Review item on the lead (unit 2.3c): its phone is a
   * do-not-call lead's number, so outreach is paused (src/server/outreach.ts).
   */
  dncPhoneReviewOpen: sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id} and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`.mapWith(
    Boolean,
  ),
  /** When the lead was last exported to JustCall (unit 2.4). */
  justcallExportedAt: leads.justcallExportedAt,
  /** Do not email (unit 2.7): the mark, why and when. */
  doNotEmail: leads.doNotEmail,
  doNotEmailReason: leads.doNotEmailReason,
  doNotEmailAt: leads.doNotEmailAt,
  assignedRepId: leads.assignedRepId,
  repName: users.name,
  repEmail: users.email,
  importBatchId: organizations.importBatchId,
  version: leads.version,
  updatedAt: leads.updatedAt,
  /** Unit 3.4b: the lead's tags as chips (id, name, colour), read with the row. */
  tags: sql<unknown>`coalesce((select json_agg(json_build_object('id', ${tags.id}, 'name', ${tags.name}, 'color', ${tags.color}) order by lower(${tags.name})) from ${leadTags} inner join ${tags} on ${tags.id} = ${leadTags.tagId} where ${leadTags.leadId} = ${leads.id}), '[]'::json)`,
  /** Unit 4.1: the deal's value (cents) and expected close date. */
  dealValueCents: leads.dealValueCents,
  expectedCloseDate: leads.expectedCloseDate,
  /** Unit 4.3b: where the lead came from (its detail is read by `loadLeadDetail`, shaped for the viewer). */
  source: leads.source,
};

/**
 * Run 2 (the shared rule): the summary's columns with the lead's obligation
 * and state (src/server/obligation.ts), as of `now`. The query must also join
 * `obligationTask` and `obligationOwners` (`summaryQuery` does).
 */
export function leadSummaryColumns(now: Date = new Date()) {
  // Unit 8.4: the calendar's evidence for the agreed meeting slot (the meeting's state beside Meeting booked).
  return { ...summaryColumns, ...obligationColumns(now), meetingSlot: slotCalendarSql };
}

/** Only for the row type below: the summary columns without the obligation. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function baseSummaryQuery(db: Database) {
  return db
    .select(summaryColumns)
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(users, eq(leads.assignedRepId, users.id));
}

type SummaryRow = Awaited<ReturnType<typeof baseSummaryQuery>>[number] &
  Partial<Omit<ObligationRow, keyof typeof summaryColumns>> & {
    /** Unit 8.4: read with `leadSummaryColumns`. */
    meetingSlot?: SlotCalendar | null;
  };

export function toSummary(row: SummaryRow): LeadSummary {
  return {
    // Run 2: present whenever the query read `leadSummaryColumns` (every list, Today, the record, live events).
    ...(row.obKind !== undefined ? { obligation: toObligation(row as SummaryRow & ObligationRow) } : {}),
    // Unit 8.4: the agreed meeting slot's calendar evidence (when the query read it).
    ...(row.meetingSlot !== undefined ? { meetingSlot: row.meetingSlot } : {}),
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    industry: row.industry ?? null,
    mailingAddress: row.mailingAddress ?? null,
    website: row.website ?? null,
    personName: row.personName ?? null,
    contactRole: row.contactRole ?? null,
    phone: row.phone ?? null,
    workingEmail: row.workingEmail ?? null,
    publishedEmailCandidate: row.publishedEmailCandidate ?? null,
    emailAllowed: row.emailAllowed ?? "unknown",
    workTab: row.workTab ?? null,
    status: row.status,
    nextStep: row.nextStep ?? null,
    dueDate: row.dueDate ?? null,
    agreedTime: row.agreedTime ? row.agreedTime.toISOString() : null,
    doNotCall: Boolean(row.doNotCall),
    outreachBlock: outreachBlock({ doNotCall: Boolean(row.doNotCall), dncPhoneReviewOpen: Boolean(row.dncPhoneReviewOpen) }),
    justcallExportedAt: row.justcallExportedAt ? row.justcallExportedAt.toISOString() : null,
    doNotEmail: Boolean(row.doNotEmail),
    doNotEmailReason: row.doNotEmail ? (row.doNotEmailReason ?? null) : null,
    doNotEmailAt: row.doNotEmail && row.doNotEmailAt ? row.doNotEmailAt.toISOString() : null,
    assignedRepId: row.assignedRepId ?? null,
    assignedRepName: row.repEmail ? displayName({ name: row.repName ?? null, email: row.repEmail }) : null,
    importBatchId: row.importBatchId ?? null,
    version: row.version ?? 1,
    updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
    tags: readTagChips(row.tags),
    dealValueCents: row.dealValueCents ?? null,
    expectedCloseDate: row.expectedCloseDate ?? null,
    source: row.source ?? "unknown",
  };
}

/** Lead summaries with their obligation (Run 2): the joins `leadSummaryColumns` needs. */
export function summaryQuery(db: Database, now: Date = new Date()) {
  return db
    .select(leadSummaryColumns(now))
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .leftJoin(obligationTask, obligationTaskJoin)
    .leftJoin(obligationOwners, obligationOwnerJoin);
}

/**
 * One lead's summary, as it is stored now. Deleted leads are left out unless
 * `includeDeleted` (the "moved to Trash" event still needs the lead's rep).
 */
export async function loadSummary(
  db: Database,
  leadId: string,
  { includeDeleted = false }: { includeDeleted?: boolean } = {},
): Promise<LeadSummary | null> {
  const [row] = await summaryQuery(db)
    .where(
      includeDeleted
        ? eq(leads.id, leadId)
        : and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)),
    )
    .limit(1);
  return row ? toSummary(row) : null;
}

const actors = alias(users, "actors");

/**
 * One timeline entry of a lead as a live-update change (`ChangeEntry`), the
 * same shape `publishAppliedChange` in leads.ts builds from the row it just
 * wrote: the actor is the person who made the change (`changedById`), shown
 * with `displayName`. Null when the entry doesn't exist or belongs to another
 * lead.
 */
export async function loadChangeEntry(
  db: Database,
  changeId: string,
  leadId: string,
  organizationName: string,
): Promise<ChangeEntry | null> {
  const [row] = await db
    .select({
      id: leadStatusHistory.id,
      leadId: leadStatusHistory.leadId,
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
    .leftJoin(actors, eq(leadStatusHistory.changedById, actors.id))
    .where(and(eq(leadStatusHistory.id, changeId), eq(leadStatusHistory.leadId, leadId)))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    leadId: row.leadId,
    organizationName,
    kind: row.kind,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    note: row.note,
    actorName: row.actorEmail ? displayName({ name: row.actorName, email: row.actorEmail }) : row.actorLabel,
    source: row.source,
    at: row.createdAt.toISOString(),
  };
}

/**
 * The Instantly campaigns the CRM put the lead in that it hasn't left
 * (`lead_campaigns` without `removedAt`; unit 2.8), oldest first, for the
 * record and the slide-over ("In Instantly campaign X since …").
 */
export async function loadLeadCampaigns(db: Database, leadId: string): Promise<LeadCampaignView[]> {
  const rows = await db
    .select({
      campaignId: leadCampaigns.campaignId,
      campaignName: leadCampaigns.campaignName,
      addedAt: leadCampaigns.addedAt,
      addedByName: actors.name,
      addedByEmail: actors.email,
    })
    .from(leadCampaigns)
    .leftJoin(actors, eq(leadCampaigns.addedById, actors.id))
    .where(and(eq(leadCampaigns.leadId, leadId), isNull(leadCampaigns.removedAt)))
    .orderBy(asc(leadCampaigns.addedAt), asc(leadCampaigns.id));
  return rows.map((r) => ({
    campaignId: r.campaignId,
    campaignName: r.campaignName,
    addedAt: r.addedAt.toISOString(),
    addedByName: r.addedByEmail ? displayName({ name: r.addedByName, email: r.addedByEmail }) : null,
  }));
}

/**
 * Unit 2.16: the Sales Dialer campaigns the CRM put the lead in that it
 * hasn't left (`lead_dialer_campaigns` without `removedAt`), oldest first,
 * for the JustCall row ("In Sales Dialer campaign X since …"). One entry per
 * campaign: a lead added again after a phone edit has a row for each number
 * (both are taken out when it leaves), shown once, since the first add.
 */
export async function loadLeadDialerCampaigns(db: Database, leadId: string): Promise<DialerCampaignView[]> {
  const rows = await db
    .select({
      campaignId: leadDialerCampaigns.campaignId,
      campaignName: leadDialerCampaigns.campaignName,
      addedAt: leadDialerCampaigns.addedAt,
      addedByName: actors.name,
      addedByEmail: actors.email,
    })
    .from(leadDialerCampaigns)
    .leftJoin(actors, eq(leadDialerCampaigns.addedById, actors.id))
    .where(and(eq(leadDialerCampaigns.leadId, leadId), isNull(leadDialerCampaigns.removedAt)))
    .orderBy(asc(leadDialerCampaigns.addedAt), asc(leadDialerCampaigns.id));
  const seen = new Set<string>();
  return rows
    .filter((r) => !seen.has(r.campaignId) && Boolean(seen.add(r.campaignId)))
    .map((r) => ({
      campaignId: r.campaignId,
      campaignName: r.campaignName,
      addedAt: r.addedAt.toISOString(),
      addedByName: r.addedByEmail ? displayName({ name: r.addedByName, email: r.addedByEmail }) : null,
    }));
}

/** An existing lead an import gave a rep (see `LeadsImportedEvent` in events.ts). */
export interface ImportReassignment {
  leadId: string;
  assignedRepId: string | null;
  previousAssignedRepId: string | null;
}

/**
 * The existing leads an import gave a rep, as the import stored them on its
 * batch row (`import_batches.reassigned`, unit 1.10). Null when the batch
 * doesn't exist.
 */
export async function loadImportReassigned(db: Database, batchId: string): Promise<ImportReassignment[] | null> {
  const [row] = await db
    .select({ reassigned: importBatches.reassigned })
    .from(importBatches)
    .where(eq(importBatches.id, batchId))
    .limit(1);
  return row ? row.reassigned : null;
}
