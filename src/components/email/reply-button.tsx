"use client";

import { useRef } from "react";
import type { LeadSummary, TimelineEntry } from "@/lib/lead-types";
import { replySubject } from "@/lib/instantly-replies";
import { useEmailComposer } from "./email-composer";

/**
 * Unit 5.4 (docs/done/email-replies.md rule 5): "Reply" under an email that
 * reached hunza.k@properlypr.com, on the lead's timeline. It opens the CRM's
 * compose panel with To (who wrote: their Reply-To, else From) and
 * "Re: subject" filled in; it is sent from the shared mailbox into the same
 * Gmail thread (src/server/email.ts, `replyTo`).
 *
 * Not offered where the Email button isn't (rule 6: a lead that may not be
 * contacted, do not email, Email allowed No, or someone who can't change the
 * lead): the email is still shown, with a line saying why there is no Reply.
 * The server refuses those anyway.
 */

type ReplyLead = Pick<LeadSummary, "id" | "organizationName" | "outreachBlock" | "emailAllowed" | "doNotEmail"> & {
  canEdit?: boolean;
};

/** The received email being answered: its id, who wrote it and its subject. */
type ReplyEmail = { id: string; fromName: string | null; fromEmail: string; subject: string };

/** For `LeadTimeline`'s `entryAction`: Reply under an `email_received` row. */
export function replyToEmailAction(lead: ReplyLead, entry: TimelineEntry): React.ReactNode {
  if (entry.kind !== "email_received" || !entry.email) return null;
  return <ReplyButton lead={lead} email={entry.email} />;
}

function blockedReason(lead: ReplyLead): string | null {
  if (lead.canEdit === false) return null;
  if (lead.doNotEmail) return "No Reply: this lead is do not email.";
  if (lead.emailAllowed === "no") return "No Reply: Email allowed is No for this lead.";
  if (lead.outreachBlock) return "No Reply: this lead may not be contacted.";
  return null;
}

/**
 * Reply to one received email (the timeline's row, and since unit 5.1 the
 * Sales inbox's open email): the same compose panel and the same server
 * checks wherever it is pressed.
 */
export function ReplyButton({ lead, email }: { lead: ReplyLead; email: ReplyEmail }) {
  const composer = useEmailComposer();
  const ref = useRef<HTMLButtonElement>(null);
  if (!composer || lead.canEdit === false) return null;
  const blocked = blockedReason(lead);
  if (blocked) {
    return (
      <p className="mt-1 text-sm text-copy" data-reply-blocked={email.id}>
        {blocked}
      </p>
    );
  }
  return (
    <button
      ref={ref}
      type="button"
      data-reply-to-email={email.id}
      onClick={() => {
        // In the slide-over (a modal dialog), close it first so the compose panel is usable.
        ref.current?.closest("dialog")?.close();
        composer.open({
          leadId: lead.id,
          organizationName: lead.organizationName,
          toName: email.fromName,
          toEmail: email.fromEmail,
          gmailReply: { receivedId: email.id, subject: replySubject(email.subject) },
        });
      }}
      className="mt-1 inline-flex min-h-10 items-center gap-2 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6.5 4 2.5 8l4 4" />
        <path d="M2.5 8h7a4 4 0 0 1 4 4v.5" />
      </svg>
      Reply
    </button>
  );
}
