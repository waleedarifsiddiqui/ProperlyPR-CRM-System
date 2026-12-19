import { and, asc, count, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb } from "@/db/client";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import type { DoNotCallItem, DoNotCallPage } from "@/lib/record-sections";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser } from "@/server/auth";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { applyLeadChangeInTx, displayName, publishAppliedChange } from "./leads";

/**
 * The Do Not Call section (unit 1.7).
 *
 * The list: every lead with `doNotCall = true` that isn't in Trash, for admins
 * all of them, for a rep their own and unassigned ones (the leads' rule). Each
 * shows when, by whom and why it was marked, read from the timeline entry that
 * turned the flag on (`lead_status_history.marks_do_not_call`). Contact details
 * are data, not actions: the page has no tel: or mailto: links.
 *
 * Clearing the flag is admins only (docs/decisions.md, "Permissions"), needs
 * a reason, and is the only change in the CRM that may turn the flag off
 * (`applyLeadChangeInTx`'s `clearDoNotCall` option, which checks the role
 * again). Anyone else gets ForbiddenError from the server, whatever the
 * screen showed.
 */

const LIST_LIMIT = 500;
const REASON_MAX = 2000;
const markers = alias(users, "markers");

export async function listDoNotCall(): Promise<DoNotCallPage> {
  const user = await requireUser();
  const db = await getDb();
  const conditions: (SQL | undefined)[] = [
    eq(leads.doNotCall, true),
    isNull(leads.deletedAt),
    isNull(organizations.deletedAt),
  ];
  if (user.role !== "admin") {
    conditions.push(or(isNull(leads.assignedRepId), eq(leads.assignedRepId, user.id)));
  }
  const where = and(...conditions);

  const [{ total }] = await db
    .select({ total: count() })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(where);
  const rows = await db
    .select({
      leadId: leads.id,
      organizationId: organizations.id,
      organizationName: organizations.name,
      personName: leads.personName,
      contactRole: leads.contactRole,
      phone: leads.phone,
      workingEmail: leads.workingEmail,
      publishedEmailCandidate: leads.publishedEmailCandidate,
      status: leads.status,
      repName: users.name,
      repEmail: users.email,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .where(where)
    .orderBy(asc(organizations.name), asc(leads.id))
    .limit(LIST_LIMIT);

  // The latest entry that turned the flag on, per lead.
  const marks = rows.length
    ? await db
        .selectDistinctOn([leadStatusHistory.leadId], {
          leadId: leadStatusHistory.leadId,
          createdAt: leadStatusHistory.createdAt,
          note: leadStatusHistory.note,
          source: leadStatusHistory.source,
          actorName: markers.name,
          actorEmail: markers.email,
        })
        .from(leadStatusHistory)
        .leftJoin(markers, eq(leadStatusHistory.changedById, markers.id))
        .where(
          and(
            inArray(
              leadStatusHistory.leadId,
              rows.map((r) => r.leadId),
            ),
            eq(leadStatusHistory.marksDoNotCall, true),
          ),
        )
        .orderBy(leadStatusHistory.leadId, desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id))
    : [];
  const markOf = new Map(marks.map((m) => [m.leadId, m]));

  const items: DoNotCallItem[] = rows.map((r) => {
    const mark = markOf.get(r.leadId);
    const by = mark
      ? mark.actorEmail
        ? displayName({ name: mark.actorName, email: mark.actorEmail })
        : mark.source === "import"
          ? "Import"
          : mark.source === "justcall"
            ? "JustCall"
            : null
      : null;
    return {
      leadId: r.leadId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      personName: r.personName,
      contactRole: r.contactRole,
      phone: r.phone,
      workingEmail: r.workingEmail,
      publishedEmailCandidate: r.publishedEmailCandidate,
      status: r.status,
      assignedRepName: r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null,
      markedAt: mark ? mark.createdAt.toISOString() : null,
      markedBy: by,
      reason: mark?.note ?? null,
    };
  });
  return { items, total, limit: LIST_LIMIT, canClear: user.role === "admin" };
}

/** One timeline row, as `statusAfterClearingDoNotCall` reads it. */
export interface StatusStep {
  fromStatus: LeadStatus | null;
  toStatus: LeadStatus;
}

/**
 * The status a lead gets when an admin clears its do-not-call flag (unit
 * 2.3c; user decision 2026-12-19: "retain the lead's previous status rather
 * than resetting it to New"). `history` is the lead's timeline, newest first.
 *
 * - The status isn't Do not call (the flag came from an import or JustCall
 *   without changing the status, or someone moved the lead on since): it is
 *   the lead's status, and it stays. `source: "current"`.
 * - The status is Do not call: the status it had just before it became Do not
 *   call, read from the newest timeline row that moved it into Do not call
 *   (normally the row that set the flag). `source: "previous"`.
 * - Nothing to go back to (it was created as Do not call, or the row is
 *   missing): New. `source: "none"`.
 */
export function statusAfterClearingDoNotCall(
  current: LeadStatus,
  history: StatusStep[],
): { status: LeadStatus; source: "current" | "previous" | "none" } {
  if (current !== "do_not_call") return { status: current, source: "current" };
  const entered = history.find((h) => h.toStatus === "do_not_call" && h.fromStatus !== "do_not_call");
  if (entered?.fromStatus) return { status: entered.fromStatus, source: "previous" };
  return { status: "new", source: "none" };
}

/**
 * "Clear do not call" (admins only). Turns the flag off and gives the lead
 * back the status it had before it was marked (`statusAfterClearingDoNotCall`:
 * a lead at Do not call goes back to its status before that, or New if there
 * was none; a lead in any other status keeps it), and writes a `dnc_cleared`
 * timeline entry from the old status to the new one with the admin's reason,
 * which is required. Publishes `lead.changed`, so open screens update. A lead
 * that isn't do-not-call is refused.
 */
export async function clearDoNotCall(leadId: string, reason: string): Promise<LeadSummary> {
  const user = await requireUser();
  if (user.role !== "admin") throw new ForbiddenError("Only admins can clear do not call.");
  const text = typeof reason === "string" ? reason.trim() : "";
  if (!text) throw new InvalidInputError("Write why the flag is being cleared. The reason is kept on the lead's timeline.");
  if (text.length > REASON_MAX) throw new InvalidInputError(`The reason can be up to ${REASON_MAX} characters.`);
  if (!isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const outcome = await db.transaction(async (tx) => {
    // Lock the lead before reading its timeline, so the status read is the
    // one the change below starts from (applyLeadChangeInTx locks it again).
    await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).for("update");
    const steps = await tx
      .select({ fromStatus: leadStatusHistory.fromStatus, toStatus: leadStatusHistory.toStatus })
      .from(leadStatusHistory)
      .where(eq(leadStatusHistory.leadId, leadId))
      .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
    return applyLeadChangeInTx(
      tx,
      user,
      leadId,
      (lead) => {
        if (!lead.doNotCall) throw new InvalidInputError("This lead isn't marked do not call.");
        const { status: toStatus } = statusAfterClearingDoNotCall(lead.status, steps);
        return {
          set: { status: toStatus },
          history: { kind: "dnc_cleared", fromStatus: lead.status, toStatus, note: text, source: "manual" },
        };
      },
      { clearDoNotCall: true },
    );
  });
  const result = await publishAppliedChange(db, user, leadId, outcome);
  return result.lead;
}
