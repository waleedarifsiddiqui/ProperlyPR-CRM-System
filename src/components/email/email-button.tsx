"use client";

import { useRef } from "react";
import type { LeadSummary } from "@/lib/lead-types";
import { keepOpenBehind } from "@/components/workspace/modal";
import { useEmailComposer } from "./email-composer";
import { AddEmailButton, PrepareInviteButton } from "./email-repair";

/**
 * "Email" on the organization record and the lead slide-over (unit 2.10). It
 * replaces the `mailto:` links of earlier units (docs/done/email.md rule 1):
 * it opens the CRM's own compose panel (src/components/email/email-composer.tsx)
 * and nothing outside the CRM.
 *
 * Not shown for a lead that may not be contacted (do not call, paused), one
 * marked do not email or whose Email allowed is No, or one the viewer can't
 * change. That is for people: the server refuses all of those anyway
 * (src/server/email.ts). Run 3 (done rule sales-small-fixes.md 2): a lead
 * with no working email gets "Add email" (or "Confirm this address" when a
 * published address is waiting) in its place; the meeting's invite step gets
 * Prepare invite (R05), never an email.
 *
 * Pressed in the slide-over (a modal dialog, which would make the docked
 * panel unusable), the slide-over stays open behind the compose panel but is
 * no longer modal (Run 4, walkthrough friction 5: `keepOpenBehind`), as Call
 * does for the JustCall dock.
 */

type EmailLead = Pick<LeadSummary, "id" | "organizationName" | "personName" | "workingEmail" | "outreachBlock" | "emailAllowed" | "doNotEmail"> &
  Partial<Pick<LeadSummary, "publishedEmailCandidate">> & {
    canEdit?: boolean;
  };

export function EmailButton({
  lead,
  step,
  aiDraftReady = false,
  label,
  className = "",
  contact = null,
}: {
  lead: EmailLead;
  /**
   * Unit 3.10 (done rule several-contacts.md 3): a contact's own Email (the
   * Contacts list): the compose panel opens to that contact. Left out, the
   * primary (the lead's working email); the panel's To picker offers the rest.
   */
  contact?: { id: string; name: string | null; email: string | null } | null;
  /**
   * Unit 3.7a-2 (done rule follow-up.md 7): a follow-up step that sends an
   * email. The button opens the compose panel filled in from the step's AI
   * draft or its template; sending marks the step done. Unit 3.26 (done rule
   * sales-small-fixes.md 6): it reads "Write email" wherever it is (Today,
   * the bell, Emails due, the record), whichever text it opens with.
   */
  step?: {
    taskId: string;
    title: string;
    /**
     * Run 3 (R04, R05): the meeting's invite step. It is done by the calendar
     * invite, not an email: the button is Prepare invite (`meetingAt`, the
     * agreed time; `now`, the row's clock for "the meeting has started").
     */
    invite?: boolean;
    meetingAt?: string | null;
    now?: Date;
  } | null;
  /**
   * Unit 3.26: the step's AI draft is ready; an "AI draft ready" chip shows
   * beside the button.
   */
  aiDraftReady?: boolean;
  label?: string;
  className?: string;
}) {
  const composer = useEmailComposer();
  const ref = useRef<HTMLButtonElement>(null);
  const email = contact ? contact.email?.trim() : lead.workingEmail?.trim();
  // A contact stop, do not email, Email allowed No or another rep's lead: no email and no repair from here.
  if (!composer || lead.outreachBlock || lead.emailAllowed === "no" || lead.doNotEmail || lead.canEdit === false) return null;
  // Run 3 (R04, R05): the invitation's one action is the calendar invite.
  if (step?.invite) return <PrepareInviteButton lead={lead} meetingAt={step.meetingAt ?? null} now={step.now} className={className} />;
  // Run 3 (sales-small-fixes.md 2): "Add email" wherever the Email button is hidden for lack of an address.
  if (!email) return contact ? null : <AddEmailButton lead={lead} className={className} />;

  const button = (
    <button
      ref={ref}
      type="button"
      // A contact's own Email is marked by the contact, so the lead's Email stays the one `data-email-compose` names.
      aria-label={contact ? `Email ${contact.name?.trim() || contact.email?.trim() || "this contact"}` : undefined}
      data-email-compose={contact ? undefined : lead.id}
      data-email-compose-contact={contact?.id}
      data-email-compose-step={step?.taskId}
      onClick={() => {
        // Run 4 (walkthrough friction 5): the slide-over stays open behind the compose panel.
        keepOpenBehind(ref.current);
        composer.open({
          leadId: lead.id,
          organizationName: lead.organizationName,
          toName: (contact ? contact.name : lead.personName)?.trim() || null,
          toEmail: email,
          ...(step ? { step: { taskId: step.taskId, title: step.title } } : {}),
          ...(contact ? { contactId: contact.id } : {}),
        });
      }}
      className={`inline-flex min-h-10 items-center gap-2 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash ${className}`}
    >
      <EnvelopeIcon />
      {label ?? (step ? "Write email" : "Email")}
    </button>
  );
  if (!step || !aiDraftReady) return button;
  return (
    <>
      {button}
      <AiDraftReadyChip />
    </>
  );
}

/** Unit 3.26 (done rule sales-small-fixes.md 6): beside a step's "Write email" when its AI draft is ready. */
export function AiDraftReadyChip() {
  return (
    <span
      className="inline-flex min-h-6 items-center rounded-chip border border-ruling bg-pad px-2 text-xs font-semibold whitespace-nowrap text-carbon"
      data-ai-draft-ready
    >
      AI draft ready
    </span>
  );
}

export function EnvelopeIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
      <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
      <path d="m2.5 4.5 5.5 4.3 5.5-4.3" />
    </svg>
  );
}
