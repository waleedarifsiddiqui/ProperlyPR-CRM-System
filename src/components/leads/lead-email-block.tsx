"use client";

import { promiseOfTrack, type EmailBlock, type EmailBlockLead } from "@/lib/email-blockers";
import type { LeadObligation } from "@/lib/obligation";
import { useEmailBlock } from "@/components/email/use-email-system";
import { useNow } from "@/components/time/use-now";

/**
 * Unit 8.3 (rep-workflow-fixes.md section 3): the lead panel's owed email or
 * invite (its current obligation), blocked or not, from the one derivation
 * (src/lib/email-blockers.ts) Today, Emails due, the tasks and Meetings use.
 * Null when the obligation isn't an email or an invite (a call, a meeting, a
 * contact stop, which the panel's stop banner explains, or nothing); the step
 * itself, in the panel's Tasks, still shows the box.
 */
export function useLeadEmailBlock(
  lead: { obligation?: LeadObligation | null } & Partial<EmailBlockLead> & { doNotCall: boolean },
): EmailBlock | null {
  const clock = useNow();
  const obligation = lead.obligation ?? null;
  const sends = obligation !== null && (obligation.kind === "email" || obligation.kind === "invite");
  return useEmailBlock(
    sends
      ? {
          lead: {
            canEdit: lead.canEdit,
            doNotCall: lead.doNotCall,
            outreachBlock: lead.outreachBlock ?? null,
            doNotEmail: lead.doNotEmail ?? false,
            emailAllowed: lead.emailAllowed ?? "yes",
            workingEmail: lead.workingEmail ?? null,
            publishedEmailCandidate: lead.publishedEmailCandidate ?? null,
          },
          promise: obligation.kind === "invite" ? "invitation" : promiseOfTrack(obligation.trackKind, obligation.trackStep),
          appointmentAt: obligation.appointmentAt,
          // Before hydration no meeting counts as started (server and browser render the same).
          now: clock === null ? new Date(0) : new Date(clock),
        }
      : null,
  );
}
