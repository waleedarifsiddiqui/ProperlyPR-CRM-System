"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { batchLabel } from "@/lib/import-types";
import type { LeadDetail } from "@/lib/lead-types";
import { webLink, type OrganizationRecord } from "@/lib/organization-record";
import { formatPhone } from "@/lib/phone";
import { describeDue, easternDate, formatEasternMoment, formatEasternTime, formatShortDate } from "@/lib/time";
import { DetailRow as Row, LeadNoteForm, LeadStatusControl, LeadTimeline, sentenceCase, titleCase } from "@/components/leads/lead-record-parts";
import { OrganizationReviewItems } from "@/components/review/review-list";
import {
  useFlashKey,
  useLeadHidden,
  useLiveLeads,
  useOrganizationLost,
  useRememberOrganizationLost,
} from "@/components/workspace/live";
import { OrganizationEditForm } from "./organization-edit-form";

/**
 * The organization record (/organizations/[id], unit 1.5): every field from
 * the CSV, the lead's status (the same control as the slide-over), its work
 * details, open review items, where it was imported from (admins), notes and
 * the timeline. Admins and the lead's assigned rep can edit the details.
 *
 * Live: the lead is read through the live store, so a status or rep change
 * made anywhere shows here at once, and the page's server data refreshes a
 * moment later (LiveProvider). If the lead is given to another rep while a
 * rep has it open, the page says it is no longer theirs instead of showing a
 * stale, editable copy.
 *
 * Do-not-call (done rules 2 and 5): a hatched banner, and the phone and email
 * are plain text, with no tel: or mailto: links.
 */
export function OrganizationRecordView({ record }: { record: OrganizationRecord }) {
  if (record.state === "trash") return <InTrash name={record.name} deletedAt={record.deletedAt} />;
  return <ReadyRecord record={record} />;
}

function ReadyRecord({ record }: { record: Extract<OrganizationRecord, { state: "ready" }> }) {
  const serverLeads = useMemo(() => (record.lead ? [record.lead] : []), [record.lead]);
  const [liveSummary] = useLiveLeads(serverLeads);
  const hidden = useLeadHidden(record.lead?.id ?? "");
  const flashKey = useFlashKey(record.lead?.id ?? "");
  const [editing, setEditing] = useState(false);
  const lost = Boolean(record.lead && (hidden || !liveSummary));
  useRememberOrganizationLost(record.organization.id, lost);

  if (lost) return <NoLongerYours />;

  const lead: LeadDetail | null = record.lead && liveSummary ? { ...record.lead, ...liveSummary } : record.lead;
  const org = record.organization;
  const name = lead?.organizationName ?? org.name;
  const today = easternDate();

  return (
    <article aria-labelledby="organization-title" data-organization-record={org.id}>
      <Link
        href="/organizations"
        className="inline-flex min-h-10 items-center text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
      >
        All organizations
      </Link>
      <header
        key={flashKey}
        className={`mt-1 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between ${flashKey ? "animate-flash rounded-panel" : ""}`}
      >
        <div className="min-w-0">
          <h1 id="organization-title" className="text-2xl leading-tight font-bold break-words sm:text-3xl">
            {name}
          </h1>
          <p className="mt-1 text-base text-copy">
            {lead?.personName ? (
              <>
                {lead.personName}
                {lead.contactRole ? `, ${titleCase(lead.contactRole)}` : ""}
              </>
            ) : (
              "No contact name yet"
            )}
          </p>
        </div>
        {record.canEdit && !editing ? (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="min-h-11 shrink-0 self-start rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy"
          >
            Edit details
          </button>
        ) : null}
      </header>

      {lead?.doNotCall ? (
        <div role="note" aria-label="Do not call" className="hatch mt-4 rounded-panel border border-stop px-4 py-3">
          <p className="font-bold text-stop">Do not call</p>
          <p className="mt-1 text-sm leading-relaxed">
            This lead asked not to be contacted. The CRM won&apos;t call, text, email or export it, whatever its status.
          </p>
        </div>
      ) : null}

      <div className="mt-5 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] lg:gap-8">
        <div className="min-w-0 space-y-6">
          <section aria-label="Status and work" className="rounded-panel bg-sheet p-4">
            {lead ? (
              <>
                <div className="rounded-panel bg-pad p-4">
                  <LeadStatusControl lead={lead} />
                </div>
                <dl className="mt-3 divide-y divide-ruling">
                  <Row term="Do not call">
                    {lead.doNotCall ? (
                      <span className="font-semibold text-stop">Yes, never contact them</span>
                    ) : (
                      "No"
                    )}
                  </Row>
                  <Row term="Rep">{lead.assignedRepName ?? <span className="text-copy">Unassigned</span>}</Row>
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
                  <Row term="Status in CSV">
                    {lead.importedStatus ?? <span className="text-copy">Not imported from a file</span>}
                  </Row>
                </dl>
              </>
            ) : (
              <p className="text-[0.9375rem]">
                This organization has no lead yet, so there is no status, contact or timeline.
              </p>
            )}
          </section>

          {editing ? (
            <section aria-label="Edit details" className="rounded-panel bg-sheet p-4">
              <OrganizationEditForm organization={org} lead={lead} onDone={() => setEditing(false)} />
            </section>
          ) : (
            <Details record={record} lead={lead} />
          )}
        </div>

        <div className="min-w-0 space-y-6">
          {record.reviewItems.length ? (
            <section aria-labelledby="review-title">
              <h2 id="review-title" className="text-lg font-bold">
                Needs review
              </h2>
              <OrganizationReviewItems items={record.reviewItems} />
            </section>
          ) : null}

          {record.importBatch ? (
            <section aria-label="Import" className="text-[0.9375rem]">
              <h2 className="text-sm font-semibold text-copy">Came from</h2>
              <p className="mt-1">
                <Link
                  href={`/organizations?batch=${record.importBatch.id}`}
                  className="font-semibold underline underline-offset-2"
                >
                  {batchLabel(record.importBatch)}
                </Link>
                <span className="text-copy">, {record.importBatch.fileName}</span>
              </p>
            </section>
          ) : null}

          {lead ? (
            <>
              <section aria-label="Notes" className="rounded-panel bg-sheet p-4">
                <LeadNoteForm lead={lead} />
              </section>
              <section aria-labelledby="record-timeline-title">
                <LeadTimeline entries={lead.timeline} headingId="record-timeline-title" />
              </section>
            </>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function Details({ record, lead }: { record: Extract<OrganizationRecord, { state: "ready" }>; lead: LeadDetail | null }) {
  const org = record.organization;
  const websiteHref = org.website ? webLink(org.website) : null;
  const none = <span className="text-copy">None</span>;
  const hasNonprofit = Boolean(org.ein || org.focusArea || org.reportedRevenueUsd !== null || org.taxPeriod);

  return (
    <>
      {lead ? (
        <section aria-labelledby="contact-title">
          <h2 id="contact-title" className="text-sm font-semibold text-copy">
            Contact
          </h2>
          <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
            <Row term="Phone">
              {lead.phone ? (
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-lg font-semibold tracking-wide" data-contact="phone">
                    {formatPhone(lead.phone)}
                  </span>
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
                  <span className="break-all" data-contact="email">
                    {lead.workingEmail}
                  </span>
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
                none
              )}
            </Row>
            <Row term="Published email">
              {lead.publishedEmailCandidate ? <span className="break-all">{lead.publishedEmailCandidate}</span> : none}
            </Row>
            <Row term="Email allowed">{{ yes: "Yes", no: "No", unknown: "Not known yet" }[lead.emailAllowed]}</Row>
            <Row term="Permission evidence">{lead.permissionEvidence ?? none}</Row>
          </dl>
        </section>
      ) : null}

      <section aria-labelledby="organization-details-title">
        <h2 id="organization-details-title" className="text-sm font-semibold text-copy">
          Organization
        </h2>
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          <Row term="Industry">{org.industry ?? none}</Row>
          <Row term="Website">
            {org.website ? (
              websiteHref ? (
                <a href={websiteHref} target="_blank" rel="noreferrer" className="break-all underline underline-offset-2">
                  {org.website}
                </a>
              ) : (
                <span className="break-all">{org.website}</span>
              )
            ) : (
              none
            )}
          </Row>
          <Row term="Domain">{org.domain ? <span className="break-all">{org.domain}</span> : none}</Row>
          <Row term="Mailing address">{org.mailingAddress ?? none}</Row>
          <Row term="Mission">{org.mission ? <span className="whitespace-pre-line">{sentenceCase(org.mission)}</span> : none}</Row>
        </dl>
      </section>

      <section aria-labelledby="nonprofit-title">
        <h2 id="nonprofit-title" className="text-sm font-semibold text-copy">
          Nonprofit details (optional)
        </h2>
        {hasNonprofit ? (
          <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
            {org.ein ? <Row term="EIN">{formatEin(org.ein)}</Row> : null}
            {org.focusArea ? <Row term="Focus area">{org.focusArea}</Row> : null}
            {org.reportedRevenueUsd !== null ? (
              <Row term="Reported revenue">{`$${org.reportedRevenueUsd.toLocaleString("en-US")}`}</Row>
            ) : null}
            {org.taxPeriod ? <Row term="Tax period">{org.taxPeriod}</Row> : null}
          </dl>
        ) : (
          <p className="mt-2 text-sm text-copy">
            None recorded. EIN, focus area, revenue and tax period are for nonprofits and can stay empty.
          </p>
        )}
      </section>

      <section aria-labelledby="research-title">
        <h2 id="research-title" className="text-sm font-semibold text-copy">
          Research
        </h2>
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          <Row term="Notes">{org.researchNotes ? <span className="whitespace-pre-line">{org.researchNotes}</span> : none}</Row>
          <Row term="Source">{org.researchSource ? <span className="break-all">{org.researchSource}</span> : none}</Row>
          <Row term="Added">{formatEasternMoment(org.createdAt)}</Row>
        </dl>
      </section>
    </>
  );
}

/** "237057664" → "23-7057664", how EINs are usually written. */
function formatEin(ein: string): string {
  return /^\d{9}$/.test(ein) ? `${ein.slice(0, 2)}-${ein.slice(2)}` : ein;
}

function InTrash({ name, deletedAt }: { name: string; deletedAt: string }) {
  return (
    <Notice title={name}>
      This organization is in Trash (deleted {formatEasternMoment(deletedAt)}), so it can&apos;t be changed and isn&apos;t
      on any list. Trash will offer a way to restore it.
    </Notice>
  );
}

function NoLongerYours() {
  return (
    <Notice title="No longer yours to see">
      This organization was given to another rep, so it has left your list.
    </Notice>
  );
}

/**
 * What the page shows when the server can't load the record for this person.
 * If this tab had the record open and watched it be given to another rep, it
 * keeps saying so (the page refresh after the change lands here); otherwise
 * it is the plain "not found", which says nothing about whether it exists.
 */
export function RecordNotFound({ organizationId, message }: { organizationId: string; message: string }) {
  const lost = useOrganizationLost(organizationId);
  if (lost) return <NoLongerYours />;
  return <Notice title="Organization not found">{message}</Notice>;
}

/** A full-page message: not found, no longer yours, in Trash. */
export function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <Link
        href="/organizations"
        className="inline-flex min-h-10 items-center text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
      >
        All organizations
      </Link>
      <div role="status" className="mt-2 rounded-panel border border-dashed border-ruling bg-sheet px-5 py-8">
        <h1 className="text-xl font-bold break-words">{title}</h1>
        <p className="mt-2 max-w-[65ch] text-base leading-relaxed">{children}</p>
      </div>
    </div>
  );
}
