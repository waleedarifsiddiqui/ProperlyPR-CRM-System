"use client";

import { promiseOfTrack, type EmailBlock } from "@/lib/email-blockers";
import type { TodayWorkRow } from "@/lib/today-work";
import { useEmailBlock } from "@/components/email/use-email-system";

/**
 * Unit 8.3 (rep-workflow-fixes.md section 3): a Today row's email or invite,
 * blocked or not, from the one derivation (src/lib/email-blockers.ts) that
 * Emails due, the lead panel, the tasks and Meetings also use. Null for a row
 * that owes no email (a call, an agreed time, a first call).
 *
 * The promise is the row's own step: the invitation when the row is an
 * invite, else the track and step of the lead's obligation (the row is that
 * obligation). Today lists only the viewer's work (or, for an admin, anyone's),
 * so the lead is theirs to change.
 */
export function useTodayEmailBlock(row: TodayWorkRow, now: Date): EmailBlock | null {
  const owesEmail = row.kind === "email" || row.emailStep !== null;
  const obligation = row.lead.obligation;
  const own = obligation && obligation.taskId === row.taskId ? obligation : null;
  return useEmailBlock(
    owesEmail
      ? {
          lead: row.lead,
          promise: row.invite ? "invitation" : promiseOfTrack(own?.trackKind, own?.trackStep),
          appointmentAt: row.appointmentAt,
          now,
        }
      : null,
  );
}
