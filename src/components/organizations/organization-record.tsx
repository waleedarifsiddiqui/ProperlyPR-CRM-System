"use client";

import { LeadTags } from "@/components/tags/lead-tags";
import Link from "next/link";
import { useMemo, useState } from "react";
import type { LeadCalls } from "@/lib/calls";
import { batchLabel } from "@/lib/import-types";
import type { LeadDetail } from "@/lib/lead-types";
import { webLink, type OrganizationRecord } from "@/lib/organization-record";
import { formatPhone } from "@/lib/phone";
import { formatEasternMoment } from "@/lib/time";
import {
  DetailRow as Row,
  LeadNoteForm,
  LeadRepValue,
  LeadStatusControl,
  LeadTimeline,
  sentenceCase,
  titleCase,
} from "@/components/leads/lead-record-parts";
import { CallButton } from "@/components/leads/click-to-call";
import { LeadContacts } from "@/components/leads/lead-contacts";
import { CallScriptDisclosure } from "@/components/leads/call-script-disclosure";
import { EmailButton } from "@/components/email/email-button";
import { replyToEmailAction } from "@/components/email/reply-button";
import { LeadClocks } from "@/components/time/two-zone";
import { DoNotEmailValue } from "@/components/leads/do-not-email";
import { InstantlyCampaignValue } from "@/components/leads/instantly-campaign";
import { JustCallValue } from "@/components/leads/justcall-export";
import { LeadWork } from "@/components/leads/lead-work";
import { DealFields } from "@/components/leads/deal-fields";
import { callBackAction, LeadTasks, NewTaskButton } from "@/components/leads/lead-tasks";
import { LeadFiles } from "@/components/leads/lead-files";
import { LeadFollowUp } from "@/components/leads/lead-follow-up";
import { LeadMeetings } from "@/components/meetings/lead-meetings";
import { OutreachBanner, StoppedAction } from "@/components/leads/outreach-banner";
import { PublishedEmailValue } from "@/components/leads/promote-email";
import { LeadCallsPanel } from "@/components/calls/lead-calls-panel";
import { LeadConversationLoader } from "@/components/leads/lead-conversation";
import { OrganizationReviewItems } from "@/components/review/review-list";
import { MoveToTrash } from "@/components/trash/move-to-trash";
import { CommentScroller, commentTimelineItems, LeadCommentComposer, MentionAccessBanner } from "@/components/leads/lead-comments";
import { useTrashActions } from "@/components/trash/use-trash-actions";
import {
  useFlashKey,
  useLeadHidden,
  useLeadTrashed,
  useLiveLeads,
  useOrganizationLost,
  useRememberOrganizationLost,
} from "@/components/workspace/live";
import { OrganizationEditForm } from "./organization-edit-form";
import { LeadSourceValue } from "@/components/leads/lead-source-value";

/**
 * The organization record (/organizations/[id], unit 1.5): every field from
 * the CSV, the lead's status (the same control as the slide-over), its work
 * details, open review items, where it was imported from (admins, and the rep
 * who imported it), notes and the timeline. Admins, and reps on their own and unassigned leads, can edit the
 * details; anyone can take an unassigned lead with "Assign to me".
 *
 * Live: the lead is read through the live store, so a status or rep change
 * made anywhere shows here at once, and the page's server data refreshes a
 * moment later (LiveProvider). If the lead is given to another rep while a
 * rep has it open, the page says it is no longer theirs instead of showing a
 * stale, editable copy.
 *
 * Do-not-call (done rules 2 and 5): a hatched banner, and the phone and email
 * are plain text, with no Call or Email button. The same while
 * outreach is paused because the phone matches a do-not-call lead (unit
 * 2.3c), with a link to Review. "Call" goes through JustCall and the server's
 * checks (unit 2.6, `CallButton`); the number stays as plain text beside it.
 * A lead marked do not email (unit 2.7, Instantly) has no Email button and
 * says why; calls are not affected. "Email" opens the CRM's own compose
 * panel and sends from the shared mailbox (units 2.10 and 2.15, `EmailButton`); there is
 * no mailto: link anywhere.
 */
export function OrganizationRecordView({ record, calls = null }: { record: OrganizationRecord; calls?: LeadCalls | null }) {
  if (record.state === "trash") {
    return (
      <InTrash
        id={record.id}
        name={record.name}
        deletedAt={record.deletedAt}
        deletedByName={record.deletedByName}
        canRestore={record.canRestore}
      />
    );
  }
  return <ReadyRecord record={record} calls={calls} />;
}

function ReadyRecord({
  record,
  calls,
}: {
  record: Extract<OrganizationRecord, { state: "ready" }>;
  calls: LeadCalls | null;
}) {
  const serverLeads = useMemo(() => (record.lead ? [record.lead] : []), [record.lead]);
  const [liveSummary] = useLiveLeads(serverLeads);
  const hidden = useLeadHidden(record.lead?.id ?? "");
  const trashed = useLeadTrashed(record.lead?.id ?? "");
  const flashKey = useFlashKey(record.lead?.id ?? "");
  // Run 2 (R01): "email" when Add email opened it, so the cursor goes to the working email.
  const [editing, setEditing] = useState<boolean | "email">(false);
  const [taskFormOpen, setTaskFormOpen] = useState(false);
  const lost = Boolean(record.lead && !trashed && (hidden || !liveSummary));
  useRememberOrganizationLost(record.organization.id, lost);

  // Moved to Trash here or on another screen: say so until the page's
  // refresh brings the Trash view (with Restore for those who may).
  if (trashed) {
    return (
      <Notice title={record.organization.name}>
        This organization was just moved to Trash, so it has left every list. It can be restored from{" "}
        <Link href="/trash" className="font-semibold underline underline-offset-2">
          Trash
        </Link>
        .
      </Notice>
    );
  }
  if (lost) return <NoLongerYours />;

  const lead: LeadDetail | null = record.lead && liveSummary ? { ...record.lead, ...liveSummary } : record.lead;
  const org = record.organization;
  const name = lead?.organizationName ?? org.name;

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
        data-tour="record-header"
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
        <div className="flex shrink-0 flex-wrap items-center gap-2 self-start">
          {/* Unit 3.1a: opens the form in the Tasks section. */}
          {lead ? <NewTaskButton lead={lead} onClick={() => setTaskFormOpen(true)} /> : null}
          {record.canEdit && !editing ? (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="min-h-11 shrink-0 self-start rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy"
            >
              Edit details
            </button>
          ) : null}
        </div>
      </header>

      {/* Unit 3.5 (comments.md rule 4): a rep who sees this lead only through a mention reads it, read-only. */}
      <MentionAccessBanner access={lead?.mentionAccess ?? null} className="mt-4" />

      {/* R06: the one "Contact stopped" state: why, by whom and when, and who can clear it. */}
      {lead ? <OutreachBanner lead={lead} className="mt-4" /> : null}

      <div className="mt-5 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] lg:gap-8">
        <div className="min-w-0 space-y-6">
          <section aria-label="Status and work" className="rounded-panel bg-sheet p-4">
            {lead ? (
              <>
                <div className="rounded-panel bg-pad p-4" data-tour="record-outcome">
                  <LeadStatusControl lead={lead} />
                  {/* Unit 3.11 (call-scripts.md 2): the call script with its tick boxes, for calls the dock can't see. */}
                  {lead.canEdit && !lead.mentionAccess ? <CallScriptDisclosure leadId={lead.id} className="mt-3" /> : null}
                </div>
                <div className="mt-3" data-tour="record-work">
                  <LeadWork
                    lead={lead}
                    heading={<h2 className="text-sm font-semibold text-copy">Work</h2>}
                    before={
                      // R06: no separate "Do not call" row; the Contact stopped state above is the one place.
                      <Row term="Rep">
                        <LeadRepValue lead={lead} />
                      </Row>
                    }
                    after={
                      <>
                        {/* Unit 4.3b (lead-source.md 3): where the lead came from; an admin corrects it in Edit details. */}
                        <Row term="Source">
                          <LeadSourceValue lead={lead} />
                        </Row>
                        <Row term="Status in CSV">
                          {lead.importedStatus ?? <span className="text-copy">Not imported from a file</span>}
                        </Row>
                        {/* Run 2 (lead-states.md 4): the imported work tab, read-only; the lead's state replaced it. */}
                        <Row term="Work tab (imported)">{lead.workTab ?? <span className="text-copy">None</span>}</Row>
                      </>
                    }
                    onAddEmail={record.canEdit ? () => setEditing("email") : undefined}
                  />
                </div>
                {/* Unit 3.4b (duplicates.md 6): the lead's tags; anyone who may edit the lead adds or removes them. */}
                <section aria-label="Tags" className="mt-5">
                  <LeadTags lead={lead} canEdit={lead.canEdit} heading={<h2 className="text-sm font-semibold text-copy">Tags</h2>} />
                </section>
                {/* Unit 4.1: the deal's value, expected close date, probability (from the status) and weighted value. */}
                <section aria-label="Deal" className="mt-5">
                  <DealFields lead={lead} heading={<h2 className="text-sm font-semibold text-copy">Deal</h2>} />
                </section>
                {/* Unit 3.7a-2: the lead's follow-up track (done rule follow-up.md 5), above its tasks. */}
                <section aria-label="Follow-up" className="mt-5" data-tour="record-follow-up">
                  <LeadFollowUp lead={lead} heading={<h2 className="text-sm font-semibold text-copy">Follow-up</h2>} />
                </section>
                {/* Unit 5.6: the lead's meetings and "Book a meeting" (done rules meetings.md 2–4). */}
                <section aria-label="Meetings" className="mt-5">
                  <LeadMeetings lead={lead} heading={<h2 className="text-sm font-semibold text-copy">Meetings</h2>} />
                </section>
                {/* Unit 3.1a: the lead's tasks, near Work. */}
                <section aria-label="Tasks" className="mt-5">
                  <LeadTasks
                    lead={lead}
                    heading={<h2 className="text-sm font-semibold text-copy">Tasks</h2>}
                    formOpen={taskFormOpen}
                    onFormOpenChange={setTaskFormOpen}
                  />
                </section>
              </>
            ) : (
              <p className="text-[0.9375rem]">
                This organization has no lead yet, so there is no status, contact or timeline.
              </p>
            )}
          </section>

          {editing ? (
            <section aria-label="Edit details" className="rounded-panel bg-sheet p-4">
              <OrganizationEditForm
                organization={org}
                lead={lead}
                focusField={editing === "email" ? "workingEmail" : undefined}
                onDone={() => setEditing(false)}
              />
            </section>
          ) : (
            <Details record={record} lead={lead} />
          )}

          {record.canEdit && !editing ? (
            <section aria-label="Trash" className="border-t border-ruling pt-4">
              <MoveToTrash organizationId={org.id} name={name} />
            </section>
          ) : null}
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
            // Unit 2.9: the lead's Instantly campaign conversation, with Reply; live.
            <LeadConversationLoader
              leadId={lead.id}
              organizationName={lead.organizationName}
              toName={lead.personName?.trim() || null}
              readOnly={Boolean(lead.mentionAccess)}
            />
          ) : null}

          {lead && calls ? (
            // Unit 2.3: JustCall's calls with this lead, refreshed with the page on live events.
            <LeadCallsPanel data={{ ...calls, doNotCall: lead.doNotCall }} outcomeLead={lead} />
          ) : null}

          {/* Unit 3.6: the lead's files (done rules files.md 2–4); live. */}
          {lead ? (
            <div className="rounded-panel bg-sheet p-4 empty:hidden">
              <LeadFiles leadId={lead.id} />
            </div>
          ) : null}

          {lead ? (
            <>
              {/* Unit 3.5: no notes for a rep who sees the lead only through a mention (the server refuses them too). */}
              {lead.mentionAccess ? null : (
                <section aria-label="Notes" className="rounded-panel bg-sheet p-4" data-tour="record-notes">
                  <LeadNoteForm lead={lead} />
                </section>
              )}
              {/* Unit 3.5 (comments.md rules 1 and 2): comments with @mentions, for anyone who can see the lead. */}
              <section aria-label="Comments" className="rounded-panel bg-sheet p-4">
                <LeadCommentComposer leadId={lead.id} choices={lead.mentionChoices} />
              </section>
              <section aria-labelledby="record-timeline-title" data-tour="record-timeline">
                <LeadTimeline
                  entries={lead.timeline}
                  headingId="record-timeline-title"
                  entryAction={(entry) => callBackAction(lead, entry) ?? replyToEmailAction(lead, entry)}
                  extraItems={commentTimelineItems(lead.comments, { choices: lead.mentionChoices })}
                />
                <CommentScroller commentIds={lead.comments.map((c) => c.id)} />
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
        <section aria-labelledby="contact-title" data-tour="record-contact">
          {/* Unit 3.15: the lead's local time beside US Eastern, before the number. */}
          <LeadClocks lead={lead} className="mb-2" />
          {/* Unit 3.10 (several-contacts.md 1-3): every contact, with its own Call and Email; the primary's
              phone and email are the lead's working phone and email (the rows below). */}
          <LeadContacts
            lead={lead}
            heading={
              <h2 id="contact-title" className="text-sm font-semibold text-copy">
                Contacts
              </h2>
            }
          />
          <dl className="mt-4 divide-y divide-ruling border-y border-ruling">
            <Row term="Phone">
              {lead.phone ? (
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-lg font-semibold tracking-wide" data-contact="phone">
                    {formatPhone(lead.phone)}
                  </span>
                  {/* Unit 2.6: Call through JustCall; none for do-not-call or paused leads (the server refuses them too). */}
                  {/* Unit 3.5: none for a rep who sees the lead only through a mention (the server refuses them too). */}
                  {/* Unit 3.10: with several contacts that have a phone, Call asks which one. */}
                  {lead.mentionAccess ? null : <CallButton lead={lead} contacts={lead.contacts} />}
                  <StoppedAction lead={lead} channel="call" />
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
                  {/* Unit 2.10: the CRM's own compose panel (from the shared mailbox, unit 2.15); none for leads that may not be emailed. */}
                  <EmailButton lead={lead} />
                  <StoppedAction lead={lead} channel="email" />
                </span>
              ) : (
                // Run 3 (sales-small-fixes.md 2): "Add email" where Email would be. A published address is
                // confirmed from its own row below ("Use as working email"), so this one asks for a typed address.
                <span className="flex flex-wrap items-center justify-between gap-2">
                  {none}
                  <EmailButton lead={{ ...lead, publishedEmailCandidate: null }} />
                </span>
              )}
            </Row>
            {/* Unit 2.13: "Use as working email" when there is no working email and the person may edit the lead. */}
            <Row term="Published email">
              <PublishedEmailValue lead={lead} />
            </Row>
            <Row term="Email allowed">{{ yes: "Yes", no: "No", unknown: "Not known yet" }[lead.emailAllowed]}</Row>
            {/* Unit 2.7: set by Instantly (unsubscribe or a "stop" reply); no email link while it is. */}
            <Row term="Do not email">
              <DoNotEmailValue lead={lead} canClear={lead.canClearDoNotEmail} />
            </Row>
            <Row term="Permission evidence">{lead.permissionEvidence ?? none}</Row>
            {/* Unit 2.4: no Export button for do-not-call or paused leads; the server refuses them anyway. */}
            <Row term="JustCall">
              <JustCallValue lead={lead} />
            </Row>
            {/* Unit 2.8: no Add button for leads that may not be emailed; the server refuses them anyway. */}
            <Row term="Instantly">
              <InstantlyCampaignValue lead={lead} />
            </Row>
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

function InTrash({
  id,
  name,
  deletedAt,
  deletedByName,
  canRestore,
}: {
  id: string;
  name: string;
  deletedAt: string;
  deletedByName: string | null;
  canRestore: boolean;
}) {
  const { restoreOne } = useTrashActions();
  const [busy, setBusy] = useState(false);
  return (
    <Notice title={name}>
      This organization is in Trash (moved there {formatEasternMoment(deletedAt)}
      {deletedByName ? ` by ${deletedByName}` : ""}), so it can&apos;t be changed and isn&apos;t on any list.{" "}
      {canRestore
        ? "Restoring it brings it back with its status, do-not-call flag and timeline."
        : "Only the person who moved it there, or an admin, can restore it."}
      <span className="mt-4 flex flex-wrap items-center gap-3">
        {canRestore ? (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await restoreOne(id, name);
              setBusy(false);
            }}
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
          >
            {busy ? "Restoring" : "Restore"}
          </button>
        ) : null}
        <Link href="/trash" className="inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-2">
          Go to Trash
        </Link>
      </span>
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
