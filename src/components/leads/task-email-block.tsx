"use client";

import { promiseOfTemplate, type EmailBlock, type EmailBlockLead } from "@/lib/email-blockers";
import type { LeadObligation } from "@/lib/obligation";
import type { TaskView } from "@/lib/tasks";
import { useEmailBlock } from "@/components/email/use-email-system";
import { useNow } from "@/components/time/use-now";

/**
 * Unit 8.3 (rep-workflow-fixes.md section 3): a follow-up step that sends an
 * email or the meeting's invite, blocked or not, from the one derivation
 * (src/lib/email-blockers.ts) Today, Emails due, the lead panel and Meetings
 * use. Null for any other task (a call step, a task someone added).
 */
export function useTaskEmailBlock(
  task: Pick<TaskView, "step"> | undefined,
  lead: Pick<EmailBlockLead, "doNotCall" | "outreachBlock" | "doNotEmail" | "emailAllowed" | "workingEmail"> &
    Partial<Pick<EmailBlockLead, "publishedEmailCandidate" | "canEdit">> & {
      obligation?: LeadObligation | null;
      agreedTime?: string | null;
    },
): EmailBlock | null {
  const clock = useNow();
  const key = task?.step?.templateKey ?? null;
  const promise = promiseOfTemplate(key);
  return useEmailBlock(
    key
      ? {
          lead,
          promise,
          // The invite's meeting: the obligation's appointment (record, slide-over), else the agreed time (Today's tasks).
          appointmentAt: promise === "invitation" ? (lead.obligation?.appointmentAt ?? lead.agreedTime ?? null) : null,
          // Before hydration no meeting counts as started (server and browser render the same).
          now: clock === null ? new Date(0) : new Date(clock),
        }
      : null,
  );
}
