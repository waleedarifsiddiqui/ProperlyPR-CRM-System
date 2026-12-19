import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leads, organizations, reviewItems } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { outreachBlock, type OutreachBlock } from "@/lib/outreach";
import { DoNotCallError, NotFoundError, OutreachPausedError } from "./errors";
import type { Tx } from "./leads";

/**
 * The one server-side guard for outreach (unit 2.3c; done rules 2 and 5).
 *
 * Anything that calls, texts, emails or exports a lead to JustCall must call
 * `assertOutreachAllowed(reader, leadId)` first, on the server, whatever the
 * screen showed. It refuses:
 *  - a do-not-call lead (`leads.doNotCall`), with DoNotCallError;
 *  - a lead with an open `dnc_phone` Review item (its phone is also a
 *    do-not-call lead's number; user decision 2026-12-19, "Prevent outreach
 *    until the issue has been resolved"), with OutreachPausedError, which is a
 *    kind of DoNotCallError.
 * Only resolving the item (Review's "Mark resolved") lifts the second; marking
 * the lead do not call resolves it too, and then the first applies.
 *
 * The lead summary carries the same answer as `outreachBlock` (read with one
 * `exists` in src/server/lead-summary.ts) so screens can hide the Call and
 * Email links and say why, but that is for people; this is the check.
 *
 * Nothing in the CRM contacts anyone yet (2.4 Export to JustCall, 2.6
 * click-to-call and phase 4 email/SMS will); this is the function they call.
 */

type Reader = Database | Tx;

/** The reason of the Review item that pauses outreach. */
export const DNC_PHONE_REASON = "dnc_phone" as const;

/** An open `dnc_phone` item on the row's lead, as SQL (true/false). */
function openDncPhoneItem(leadId: typeof leads.id) {
  return sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leadId} and ${reviewItems.reason} = ${DNC_PHONE_REASON} and ${reviewItems.resolvedAt} is null)`;
}

/**
 * Why the CRM won't contact these leads, by id; leads that may be contacted
 * are left out. For lists (Export to JustCall in 2.4): one query for all.
 * Leads that don't exist or are in Trash are reported as not found.
 */
export async function outreachBlocks(
  reader: Reader,
  leadIds: string[],
): Promise<Map<string, OutreachBlock | "not_found">> {
  const ids = [...new Set(leadIds.filter(isUuid))];
  const out = new Map<string, OutreachBlock | "not_found">();
  for (const id of leadIds) if (!isUuid(id)) out.set(id, "not_found");
  if (!ids.length) return out;
  const rows = await reader
    .select({
      id: leads.id,
      doNotCall: leads.doNotCall,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      dncPhoneReviewOpen: openDncPhoneItem(leads.id).mapWith(Boolean),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(inArray(leads.id, ids));
  const found = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const row = found.get(id);
    if (!row || row.deletedAt || row.orgDeletedAt) {
      out.set(id, "not_found");
      continue;
    }
    const block = outreachBlock({ doNotCall: row.doNotCall, dncPhoneReviewOpen: row.dncPhoneReviewOpen });
    if (block) out.set(id, block);
  }
  return out;
}

/**
 * Throws unless the CRM may contact this lead now: NotFoundError for a lead
 * that doesn't exist or is in Trash, DoNotCallError for a do-not-call lead,
 * OutreachPausedError while a `dnc_phone` item is open on it.
 *
 * Inside a transaction the lead row is locked FOR SHARE, so it can't be
 * marked do not call between this check and the caller's commit. Callers
 * must still check who the person is (`requireUser()`, `canViewLead`).
 */
export async function assertOutreachAllowed(reader: Reader, leadId: string): Promise<void> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [row] = await reader
    .select({ id: leads.id, doNotCall: leads.doNotCall, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("share", { of: leads })
    .limit(1);
  if (!row || row.deletedAt || row.orgDeletedAt) throw new NotFoundError();
  if (row.doNotCall) throw new DoNotCallError();
  const [open] = await reader
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, DNC_PHONE_REASON), isNull(reviewItems.resolvedAt)))
    .limit(1);
  if (open) throw new OutreachPausedError();
}

/** A do-not-call lead that has a given phone number. */
export interface DoNotCallPhoneMatch {
  leadId: string;
  organizationId: string;
  name: string;
  assignedRepId: string | null;
}

/**
 * Do-not-call leads (outside Trash) whose phone is `phone`, other than
 * `exceptLeadId`, oldest first, at most `limit`. A lead in Trash can't be
 * called by anyone, so it doesn't count.
 */
export async function doNotCallLeadsWithPhone(
  reader: Reader,
  phone: string,
  { exceptLeadId = null, limit = 50 }: { exceptLeadId?: string | null; limit?: number } = {},
): Promise<DoNotCallPhoneMatch[]> {
  return reader
    .select({
      leadId: leads.id,
      organizationId: organizations.id,
      name: organizations.name,
      assignedRepId: leads.assignedRepId,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        eq(leads.phone, phone),
        eq(leads.doNotCall, true),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        exceptLeadId ? ne(leads.id, exceptLeadId) : undefined,
      ),
    )
    .orderBy(asc(organizations.createdAt), asc(leads.id))
    .limit(limit);
}

/** Whether the lead already has an open `dnc_phone` item (so it isn't added twice). */
export async function hasOpenDncPhoneItem(reader: Reader, leadId: string): Promise<boolean> {
  const [row] = await reader
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, DNC_PHONE_REASON), isNull(reviewItems.resolvedAt)))
    .limit(1);
  return Boolean(row);
}
