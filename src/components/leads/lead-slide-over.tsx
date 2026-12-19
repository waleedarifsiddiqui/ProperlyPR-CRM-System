"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { LeadDetail } from "@/lib/lead-types";
import { webLink } from "@/lib/organization-record";
import { formatPhone } from "@/lib/phone";
import { describeDue, easternDate, formatEasternTime, formatShortDate } from "@/lib/time";
import { useFlashKey, useLeadChanges, useLeadHidden } from "@/components/workspace/live";
import { Modal } from "@/components/workspace/modal";
import { rememberRecent } from "@/components/workspace/recent";
import {
  DetailRow as Row,
  LeadNoteForm,
  LeadStatusControl,
  LeadTimeline,
  sentenceCase,
  titleCase,
} from "./lead-record-parts";

/**
 * The lead record as a sheet over the current page: organization, contact,
 * work details, inline status change, notes and the timeline. It reloads
 * itself when the lead changes anywhere (live updates). "Open full record"
 * goes to the organization page (/organizations/[id]).
 *
 * Do-not-call leads get a hatched banner and no call or email links at all
 * (done rules 2 and 5): there is nothing here that could contact them.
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
          {load.state === "ready" ? <LeadRecord lead={load.lead} onChanged={fetchLead} /> : null}
        </div>
      </div>
    </Modal>
  );
}

function LeadRecord({ lead, onChanged }: { lead: LeadDetail; onChanged: () => void }) {
  const flashKey = useFlashKey(lead.id);
  const today = easternDate();
  const websiteHref = lead.website ? webLink(lead.website) : null;

  return (
    <article aria-labelledby="lead-title" className="pb-10">
      <header key={flashKey} className={`px-4 pt-5 pb-4 sm:px-5 ${flashKey ? "animate-flash" : ""}`}>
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
      </header>

      {lead.doNotCall ? (
        <div role="note" aria-label="Do not call" className="hatch mx-4 mb-4 rounded-panel border border-stop px-4 py-3 sm:mx-5">
          <p className="font-bold text-stop">Do not call</p>
          <p className="mt-1 text-sm leading-relaxed">
            This lead asked not to be contacted. The CRM won&apos;t call, text, email or export it, whatever its
            status.
          </p>
        </div>
      ) : null}

      <section aria-label="Status" className="mx-4 rounded-panel bg-pad p-4 sm:mx-5">
        <LeadStatusControl lead={lead} onChanged={onChanged} />
      </section>

      <section aria-label="Contact" className="mt-5 px-4 sm:px-5">
        <h3 className="text-sm font-semibold text-copy">Contact</h3>
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          <Row term="Phone">
            {lead.phone ? (
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-lg font-semibold tracking-wide">{formatPhone(lead.phone)}</span>
                {lead.doNotCall ? null : (
                  <a
                    href={`tel:+1${lead.phone}`}
                    className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
                  >
                    Call
                  </a>
                )}
              </span>
            ) : (
              <span className="text-copy">No phone number</span>
            )}
          </Row>
          <Row term="Working email">
            {lead.workingEmail ? (
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="break-all">{lead.workingEmail}</span>
                {lead.doNotCall || lead.emailAllowed === "no" ? null : (
                  <a
                    href={`mailto:${lead.workingEmail}`}
                    className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
                  >
                    Email
                  </a>
                )}
              </span>
            ) : (
              <span className="text-copy">None</span>
            )}
          </Row>
          {lead.publishedEmailCandidate ? (
            <Row term="Published email">
              <span className="break-all">{lead.publishedEmailCandidate}</span>
            </Row>
          ) : null}
          <Row term="Email allowed">{{ yes: "Yes", no: "No", unknown: "Not known yet" }[lead.emailAllowed]}</Row>
        </dl>
      </section>

      <section aria-label="Work" className="mt-5 px-4 sm:px-5">
        <h3 className="text-sm font-semibold text-copy">Work</h3>
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          <Row term="Next step">{lead.nextStep ?? <span className="text-copy">None set</span>}</Row>
          <Row term="Due">
            {lead.dueDate ? (
              <span className={lead.dueDate < today && !lead.doNotCall ? "font-semibold text-stop" : ""}>
                {describeDue(lead.dueDate, today)}
                {describeDue(lead.dueDate, today) !== formatShortDate(lead.dueDate)
                  ? ` (${formatShortDate(lead.dueDate)})`
                  : ""}
              </span>
            ) : (
              <span className="text-copy">No due date</span>
            )}
          </Row>
          <Row term="Agreed time">
            {lead.agreedTime ? (
              `${formatShortDate(easternDate(new Date(lead.agreedTime)))}, ${formatEasternTime(lead.agreedTime)} ET`
            ) : (
              <span className="text-copy">None agreed</span>
            )}
          </Row>
          <Row term="Work tab">{lead.workTab ?? <span className="text-copy">None</span>}</Row>
          <Row term="Rep">{lead.assignedRepName ?? <span className="text-copy">Unassigned</span>}</Row>
        </dl>
      </section>

      <section aria-label="Notes" className="mt-5 px-4 sm:px-5">
        <LeadNoteForm lead={lead} onAdded={onChanged} />
      </section>

      <section aria-labelledby="timeline-title" className="mt-6 px-4 sm:px-5">
        <LeadTimeline entries={lead.timeline} headingId="timeline-title" />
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
