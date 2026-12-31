"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { LeadDetail } from "@/lib/lead-types";
import { webLink } from "@/lib/organization-record";
import { formatPhone } from "@/lib/phone";
import { LeadCallsLoader } from "@/components/calls/lead-calls-panel";
import { LeadConversationLoader } from "@/components/leads/lead-conversation";
import { MoveToTrash } from "@/components/trash/move-to-trash";
import { useFlashKey, useLeadChanges, useLeadHidden, useTaskChanges } from "@/components/workspace/live";
import { callBackAction, LeadTasks, NewTaskButton } from "./lead-tasks";
import { LeadFollowUp } from "./lead-follow-up";
import { Modal } from "@/components/workspace/modal";
import { rememberRecent } from "@/components/workspace/recent";
import {
  DetailRow as Row,
  LeadNoteForm,
  LeadRepValue,
  LeadStatusControl,
  LeadTimeline,
  sentenceCase,
  titleCase,
} from "./lead-record-parts";
import { CallButton } from "./click-to-call";
import { EmailButton } from "@/components/email/email-button";
import { replyToEmailAction } from "@/components/email/reply-button";
import { LeadClocks } from "@/components/time/two-zone";
import { DoNotEmailValue } from "./do-not-email";
import { InstantlyCampaignValue } from "./instantly-campaign";
import { JustCallValue } from "./justcall-export";
import { LeadWork } from "./lead-work";
import { OutreachBanner } from "./outreach-banner";
import { PublishedEmailValue } from "./promote-email";

/**
 * The lead record as a sheet over the current page: organization, contact,
 * work details, inline status change, notes and the timeline. It reloads
 * itself when the lead changes anywhere (live updates). "Open full record"
 * goes to the organization page (/organizations/[id]).
 *
 * Do-not-call leads get a hatched banner and no Call button or email link at
 * all (done rules 2 and 5): there is nothing here that could contact them. So
 * do leads whose outreach is paused because their phone matches a do-not-call
 * lead (`outreachBlock`, unit 2.3c), with a link to Review. "Call" goes
 * through JustCall and the server's checks (unit 2.6, `CallButton`). A lead
 * marked do not email (unit 2.7) has no Email button, and says why. "Email"
 * opens the CRM's own compose panel (unit 2.10, `EmailButton`); there is no
 * mailto: link.
 */

type Load =
  | { state: "loading" }
  | { state: "ready"; lead: LeadDetail }
  | { state: "missing"; message: string }
  | { state: "error" };

async function loadLead(leadId: string): Promise<Load> {
  try {
    const response = await fetch(`/api/leads/${encodeURIComponent(leadId)}`, { cache: "no-store" });
    if (response.status === 404 || response.status === 401) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      return { state: "missing", message: body.error ?? "That lead no longer exists or isn't yours to see." };
    }
    if (!response.ok) return { state: "error" };
    return { state: "ready", lead: (await response.json()) as LeadDetail };
  } catch {
    return { state: "error" };
  }
}

export function LeadSlideOver({ leadId, onClose }: { leadId: string; onClose: () => void }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  // Reassigned away from this person while open: the load below runs again and
  // shows that the lead is no longer theirs, instead of an editable stale copy.
  const hidden = useLeadHidden(leadId);

  useEffect(() => {
    let current = true;
    loadLead(leadId).then((next) => {
      if (!current) return;
      setLoad((previous) =>
        // Keep showing the record if a background reload fails.
        next.state === "error" && previous.state === "ready" ? previous : next,
      );
      if (next.state === "ready") {
        rememberRecent({ kind: "lead", id: next.lead.id, label: next.lead.organizationName });
      }
    });
    return () => {
      current = false;
    };
  }, [leadId, reload, hidden]);

  const fetchLead = useCallback(() => setReload((n) => n + 1), []);

  useLeadChanges((event) => {
    if (event.lead.id === leadId) fetchLead();
  });
  // Unit 3.1a: a task on this lead was added, completed, changed or cancelled anywhere.
  useTaskChanges((event) => {
    if (event.leadId === leadId) fetchLead();
  });

  const title = load.state === "ready" ? load.lead.organizationName : "Lead";

  return (
    <Modal
      label={title}
      onClose={onClose}
      initialFocus="[data-autofocus]"
      className="fixed inset-0 m-0 ml-auto h-dvh max-h-dvh w-full max-w-none animate-sheet-in overflow-hidden bg-sheet p-0 text-carbon sm:w-[30rem] sm:rounded-l-panel sm:shadow-[-12px_0_40px_rgb(18_21_49/0.25)]"
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-ruling px-4 py-2 sm:px-5">
          <p className="text-sm text-copy">Lead</p>
          <div className="flex items-center gap-2">
            {load.state === "ready" ? (
              <Link
                href={`/organizations/${load.lead.organizationId}`}
                className="inline-flex min-h-11 items-center rounded-chip px-2 text-sm font-semibold underline-offset-2 hover:underline"
              >
                Open full record
              </Link>
            ) : null}
            <button
              type="button"
              data-autofocus
              onClick={(event) => event.currentTarget.closest("dialog")?.close()}
              className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
            >
              Close
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {load.state === "loading" ? <SlideOverSkeleton /> : null}
          {load.state === "missing" ? (
            <p className="px-5 py-8 text-base">{load.message}</p>
          ) : null}
          {load.state === "error" ? (
            <div className="px-5 py-8">
              <p className="text-base">The lead didn&apos;t load. Check your connection.</p>
              <button
                type="button"
                onClick={() => {
                  setLoad({ state: "loading" });
                  fetchLead();
                }}
                className="mt-3 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
              >
                Try again
              </button>
            </div>
          ) : null}
          {load.state === "ready" ? (
            <LeadRecord
              lead={load.lead}
              onChanged={fetchLead}
              onTrashed={onClose}
            />
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

function LeadRecord({
  lead,
  onChanged,
  onTrashed,
}: {
  lead: LeadDetail;
  onChanged: () => void;
  onTrashed: () => void;
}) {
  const flashKey = useFlashKey(lead.id);
  const websiteHref = lead.website ? webLink(lead.website) : null;
  // Unit 3.1a: the header's "New task" opens the form in the Tasks section.
  const [taskFormOpen, setTaskFormOpen] = useState(false);

  return (
    <article aria-labelledby="lead-title" className="pb-10">
      <header
        key={flashKey}
        className={`flex flex-wrap items-start justify-between gap-3 px-4 pt-5 pb-4 sm:px-5 ${flashKey ? "animate-flash" : ""}`}
      >
        <div className="min-w-0">
          <h2 id="lead-title" className="text-xl leading-tight font-bold break-words">
            {lead.organizationName}
          </h2>
          <p className="mt-1 text-base text-copy">
            {lead.personName ? (
              <>
                {lead.personName}
                {lead.contactRole ? `, ${titleCase(lead.contactRole)}` : ""}
              </>
            ) : (
              "No contact name yet"
            )}
          </p>
        </div>
        <NewTaskButton lead={lead} onClick={() => setTaskFormOpen(true)} />
      </header>

      <OutreachBanner block={lead.outreachBlock} className="mx-4 mb-4 sm:mx-5" />

      <section aria-label="Status" className="mx-4 rounded-panel bg-pad p-4 sm:mx-5">
        <LeadStatusControl lead={lead} onChanged={onChanged} />
      </section>

      <section aria-label="Contact" className="mt-5 px-4 sm:px-5">
        <h3 className="text-sm font-semibold text-copy">Contact</h3>
        {/* Unit 3.0: the lead's local time beside the viewer's, before the number. */}
        <LeadClocks lead={lead} className="mt-2" />
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          <Row term="Phone">
            {lead.phone ? (
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-lg font-semibold tracking-wide" data-contact="phone">
                  {formatPhone(lead.phone)}
                </span>
                {/* Unit 2.6: Call through JustCall; none for do-not-call or paused leads (the server refuses them too). */}
                <CallButton lead={lead} onCalled={onChanged} />
              </span>
            ) : (
              <span className="text-copy">No phone number</span>
            )}
          </Row>
          <Row term="Working email">
            {lead.workingEmail ? (
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="break-all">{lead.workingEmail}</span>
                {/* Unit 2.10: the CRM's own compose panel (from the shared mailbox, unit 2.15); none for leads that may not be emailed. */}
                <EmailButton lead={lead} />
              </span>
            ) : (
              <span className="text-copy">None</span>
            )}
          </Row>
          {lead.publishedEmailCandidate ? (
            // Unit 2.13: "Use as working email" when there is no working email and the person may edit the lead.
            <Row term="Published email">
              <PublishedEmailValue lead={lead} onChanged={onChanged} />
            </Row>
          ) : null}
          <Row term="Email allowed">{{ yes: "Yes", no: "No", unknown: "Not known yet" }[lead.emailAllowed]}</Row>
          {/* Unit 2.7: set by Instantly (unsubscribe or a "stop" reply); no email link while it is. */}
          <Row term="Do not email">
            <DoNotEmailValue lead={lead} canClear={lead.canClearDoNotEmail} onCleared={onChanged} />
          </Row>
          {/* Unit 2.4: no Export button for do-not-call or paused leads; the server refuses them anyway. */}
          <Row term="JustCall">
            <JustCallValue lead={lead} onExported={onChanged} />
          </Row>
          {/* Unit 2.8: no Add button for leads that may not be emailed; the server refuses them anyway. */}
          <Row term="Instantly">
            <InstantlyCampaignValue lead={lead} onAdded={onChanged} />
          </Row>
        </dl>
      </section>

      <section aria-label="Work" className="mt-5 px-4 sm:px-5">
        <LeadWork
          lead={lead}
          heading={<h3 className="text-sm font-semibold text-copy">Work</h3>}
          after={
            <Row term="Rep">
              <LeadRepValue lead={lead} onChanged={onChanged} />
            </Row>
          }
          onSaved={onChanged}
        />
      </section>

      {/* Unit 3.7a-2: the lead's follow-up track (done rule follow-up.md 5), above its tasks. */}
      <section aria-label="Follow-up" className="mt-5 px-4 sm:px-5">
        <LeadFollowUp lead={lead} heading={<h3 className="text-sm font-semibold text-copy">Follow-up</h3>} />
      </section>

      {/* Unit 3.1a: the lead's tasks, near Work. */}
      <section aria-label="Tasks" className="mt-5 px-4 sm:px-5">
        <LeadTasks
          lead={lead}
          heading={<h3 className="text-sm font-semibold text-copy">Tasks</h3>}
          formOpen={taskFormOpen}
          onFormOpenChange={setTaskFormOpen}
          onChanged={onChanged}
        />
      </section>

      <section aria-label="Notes" className="mt-5 px-4 sm:px-5">
        <LeadNoteForm lead={lead} onAdded={onChanged} />
      </section>

      {/* Unit 2.9: the lead's Instantly campaign conversation, with Reply; live. */}
      <div className="mt-6 px-4 empty:hidden sm:px-5">
        <LeadConversationLoader
          leadId={lead.id}
          organizationName={lead.organizationName}
          toName={lead.personName?.trim() || null}
          headingLevel={3}
        />
      </div>

      {/* Unit 2.3: JustCall's calls with this lead, AI notes and transcripts; live. */}
      <div className="mt-6 px-4 sm:px-5">
        <LeadCallsLoader leadId={lead.id} />
      </div>

      <section aria-labelledby="timeline-title" className="mt-6 px-4 sm:px-5">
        <LeadTimeline
          entries={lead.timeline}
          headingId="timeline-title"
          entryAction={(entry) => callBackAction(lead, entry, onChanged) ?? replyToEmailAction(lead, entry)}
        />
      </section>

      <section aria-label="Organization" className="mt-6 px-4 sm:px-5">
        <h3 className="text-sm font-semibold text-copy">Organization</h3>
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          {lead.industry ? <Row term="Industry">{lead.industry}</Row> : null}
          {lead.mailingAddress ? <Row term="Address">{lead.mailingAddress}</Row> : null}
          {lead.website ? (
            <Row term="Website">
              {websiteHref ? (
                <a
                  href={websiteHref}
                  target="_blank"
                  rel="noreferrer"
                  className="break-all underline underline-offset-2"
                >
                  {lead.domain ?? lead.website}
                </a>
              ) : (
                <span className="break-all">{lead.website}</span>
              )}
            </Row>
          ) : null}
          {lead.ein ? <Row term="EIN">{lead.ein}</Row> : null}
          {lead.focusArea ? <Row term="Focus area">{lead.focusArea}</Row> : null}
          {lead.reportedRevenueUsd !== null ? (
            <Row term="Reported revenue">
              {`$${lead.reportedRevenueUsd.toLocaleString("en-US")}${lead.taxPeriod ? ` (${lead.taxPeriod})` : ""}`}
            </Row>
          ) : null}
          {lead.mission ? <Row term="Mission">{sentenceCase(lead.mission)}</Row> : null}
          {lead.researchNotes ? <Row term="Research notes">{lead.researchNotes}</Row> : null}
          {lead.importedStatus ? <Row term="Status in CSV">{lead.importedStatus}</Row> : null}
        </dl>
      </section>

      {/* Unit 1.7: the same rule as editing (admins; reps on their own and unassigned leads). */}
      {lead.canEdit ? (
        <section aria-label="Trash" className="mt-6 px-4 sm:px-5">
          <MoveToTrash organizationId={lead.organizationId} name={lead.organizationName} onTrashed={onTrashed} />
        </section>
      ) : null}
    </article>
  );
}

function SlideOverSkeleton() {
  return (
    <div aria-busy="true" className="space-y-4 px-5 py-6">
      <span className="block h-7 w-3/4 rounded-chip bg-wash" />
      <span className="block h-4 w-1/2 rounded-chip bg-wash" />
      <span className="block h-20 w-full rounded-panel bg-wash" />
      <span className="block h-32 w-full rounded-panel bg-wash" />
      <p className="sr-only">Loading the lead</p>
    </div>
  );
}
