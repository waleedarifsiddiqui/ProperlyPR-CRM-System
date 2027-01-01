import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { auditLog, leads } from "@/db/schema";
import { isSlotCalendar, type SlotCalendar } from "@/lib/meeting-state";
import { audit, type AuditActor } from "./audit";
import type { Tx } from "./leads";

/**
 * Unit 8.4 (docs/done/rep-workflow-fixes.md section 4): the server half of
 * the meeting's state (the words and the derivation are src/lib/meeting-state.ts).
 *
 * `slotCalendarSql` is the calendar's evidence for a lead's agreed slot, read
 * with every lead summary (src/server/lead-summary.ts), the Meetings page's
 * pending slots and Emails due, so every screen labels a meeting the same way:
 * - `confirmed` only when a scheduled `meetings` row is at exactly the agreed
 *   start (the row is written from Google's own answer for that lead and slot);
 * - `cancelled` when the meeting at that start was cancelled;
 * - `stale` when the agreed time is older than the lead's latest Meeting booked
 *   follow-up (a time left from before, as `pendingSlot` in meeting-views.ts reads it);
 * - `uncertain` when the latest calendar-write note for that lead and start
 *   says a create request got no clear answer (`recordCalendarUncertain`)
 *   and nothing has reconciled it since (`recordCalendarReconciled`, or the
 *   meeting row itself);
 * - `none` otherwise. Null for a lead that isn't Meeting booked with a time.
 *
 * The notes are audit rows (`meeting.calendar_uncertain`,
 * `meeting.calendar_reconciled`, target the lead, `details.startsMs` the slot
 * in epoch milliseconds): append-only, visible to admins on Audit, and no
 * migration. The audit log's target index serves the lookup.
 */

const startsMsSql = sql`(extract(epoch from ${leads.agreedTime}) * 1000)::bigint`;

/**
 * An uncertain-write note for the lead's agreed slot that no reconciliation note has settled yet
 * (`details.settles` lists the ids of the notes a reconciliation settled; no reliance on timestamps, which a
 * frozen test clock or one transaction can make equal).
 */
const unsettledNote = sql`exists (select 1 from audit_log ms_u
  where ms_u.target_type = 'lead' and ms_u.target_id = ${leads.id}::text
    and ms_u.action = 'meeting.calendar_uncertain'
    and (ms_u.details->>'startsMs')::bigint = ${startsMsSql}
    and not exists (select 1 from audit_log ms_r
      where ms_r.target_type = 'lead' and ms_r.target_id = ms_u.target_id
        and ms_r.action = 'meeting.calendar_reconciled'
        and (ms_r.details->'settles') ? (ms_u.id::text)))`;

export const slotCalendarSql = sql<SlotCalendar | null>`(case when ${leads.status} = 'meeting_booked' and ${leads.agreedTime} is not null then
  case
    when exists (select 1 from meetings ms_m where ms_m.lead_id = ${leads.id} and ms_m.status = 'scheduled' and ms_m.starts_at = ${leads.agreedTime}) then 'confirmed'
    when exists (select 1 from meetings ms_c where ms_c.lead_id = ${leads.id} and ms_c.status = 'cancelled' and ms_c.starts_at = ${leads.agreedTime}) then 'cancelled'
    when ${leads.agreedTime} <= coalesce((select max(ms_t.created_at) from lead_tracks ms_t where ms_t.lead_id = ${leads.id} and ms_t.kind = 'meeting'), '-infinity'::timestamptz) then 'stale'
    when ${unsettledNote} then 'uncertain'
    else 'none'
  end
end)`.mapWith((value: unknown) => (isSlotCalendar(value) ? value : null));

type Writer = Database | Tx;

/** What the note says about the write. */
export interface CalendarWriteNote {
  leadId: string;
  startsAt: Date;
  /** The event id the CRM asked Google to create (deterministic per lead and slot). */
  eventId: string;
  organizerEmail: string;
  /** The error Google's answer (or its absence) came as: "timeout", "network", "server". */
  error?: string;
  /** For a reconciliation: what Google said. */
  result?: "found" | "absent";
}

/** A create request for this slot got no clear answer, and the read-back failed too: the slot needs verification. */
export async function recordCalendarUncertain(db: Writer, actor: AuditActor, note: CalendarWriteNote): Promise<void> {
  await audit(db, {
    actor,
    action: "meeting.calendar_uncertain",
    target: { type: "lead", id: note.leadId, label: "Calendar invite: result unknown" },
    details: { startsMs: note.startsAt.getTime(), startsAt: note.startsAt.toISOString(), eventId: note.eventId, organizerEmail: note.organizerEmail, error: note.error ?? null },
  });
}

/** Google answered for the slot (the event is there, or it definitely isn't): every open uncertainty note for it is settled. */
export async function recordCalendarReconciled(db: Writer, actor: AuditActor, note: CalendarWriteNote): Promise<void> {
  const settles = await unsettledNoteIds(db, note.leadId, note.startsAt);
  if (settles.length === 0) return;
  await audit(db, {
    actor,
    action: "meeting.calendar_reconciled",
    target: { type: "lead", id: note.leadId, label: "Calendar invite: checked with Google Calendar" },
    details: {
      startsMs: note.startsAt.getTime(),
      startsAt: note.startsAt.toISOString(),
      eventId: note.eventId,
      organizerEmail: note.organizerEmail,
      result: note.result ?? null,
      settles,
    },
  });
}

/** The ids of the uncertainty notes for this lead and start that no reconciliation has settled. */
async function unsettledNoteIds(db: Writer, leadId: string, startsAt: Date): Promise<string[]> {
  const rows = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.targetType, "lead"),
        eq(auditLog.targetId, leadId),
        eq(auditLog.action, "meeting.calendar_uncertain"),
        sql`(${auditLog.details}->>'startsMs')::bigint = ${startsAt.getTime()}`,
        sql`not exists (select 1 from audit_log r where r.target_type = 'lead' and r.target_id = ${leadId}
          and r.action = 'meeting.calendar_reconciled' and (r.details->'settles') ? (${auditLog.id}::text))`,
      ),
    );
  return rows.map((r) => r.id);
}

/** Whether a create request for this lead and start is still unsettled (the slot needs verification). */
export async function isCalendarUncertain(db: Writer, leadId: string, startsAt: Date): Promise<boolean> {
  return (await unsettledNoteIds(db, leadId, startsAt)).length > 0;
}
