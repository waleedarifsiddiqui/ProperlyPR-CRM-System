"use client";

import { LeadTags } from "@/components/tags/lead-tags";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReviewItemView } from "@/lib/import-types";
import type { LeadDetail } from "@/lib/lead-types";
import { webLink, type OrganizationDetails } from "@/lib/organization-record";
import { OrganizationEditForm } from "@/components/organizations/organization-edit-form";
import { OrganizationReviewItems } from "@/components/review/review-list";
import { formatPhone } from "@/lib/phone";
import { LeadCallsLoader } from "@/components/calls/lead-calls-panel";
import { LeadConversationLoader } from "@/components/leads/lead-conversation";
import { LeadMeetings } from "@/components/meetings/lead-meetings";
import { MoveToTrash } from "@/components/trash/move-to-trash";
import { useFlashKey, useLeadChanges, useLeadHidden, useTaskChanges } from "@/components/workspace/live";
import { callBackAction, LeadTasks, NewTaskButton } from "./lead-tasks";
import { LeadFiles } from "./lead-files";
import { LeadFollowUp } from "./lead-follow-up";
import { useLeadFocusTarget } from "@/components/workspace/lead-focus";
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
import { LeadContacts } from "./lead-contacts";
import { CallScriptDisclosure } from "./call-script-disclosure";
import { EmailButton } from "@/components/email/email-button";
import { replyToEmailAction } from "@/components/email/reply-button";
import { LeadClocks } from "@/components/time/two-zone";
import { DoNotEmailValue } from "./do-not-email";
import { InstantlyCampaignValue } from "./instantly-campaign";
import { JustCallValue } from "./justcall-export";
import { LeadWork } from "./lead-work";
import { DealFields } from "./deal-fields";
import { StateTag } from "./obligation-parts";
import { obligationOf } from "@/lib/obligation";
import { OutreachBanner, StoppedAction } from "./outreach-banner";
import { PublishedEmailValue } from "./promote-email";
import { commentTimelineItems, LeadCommentComposer, MentionAccessBanner } from "./lead-comments";
import { LeadSourceValue } from "./lead-source-value";
import { PanelTourOutlet } from "@/components/tours/lead-panel-tour";

/**
 * The lead record as a sheet over the current page: everything the full
 * record has (slide-over.md rule 1: status and outcomes, call, email, tasks,
 * follow-up, meetings and Book a meeting, notes, timeline, do not call,
 * Edit details, the organization's "Needs review" items, Trash), on a phone
 * (the whole screen) and a desktop. It reloads itself when the lead changes
 * anywhere (live updates).
 *
 * Run 4, R10 (done rule second-walkthrough-runs.md R10): a lead opened from a
 * list opens here only (rows no longer link to the full record, and the panel
 * has no "Open full record"; the full record URL still works for direct
 * links). Previous and Next follow the list's current filter, search and sort
 * without closing the panel (`place`, from the workspace's lead sequence).
 * The organization, contact, phone, Call, Email and the outcome buttons (R08)
 * are pinned to the top of the panel, so they are on screen without
 * scrolling on every lead. Call and Email no longer close the panel: it stays
 * open behind the dock (`keepOpenBehind`).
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

/** GET /api/leads/:id: the record, with its organization's open review items (Run 4, slide-over.md rule 1). */
type PanelLead = LeadDetail & { reviewItems?: ReviewItemView[] };

type Load =
  | { state: "loading" }
  | { state: "ready"; lead: PanelLead }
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
    return { state: "ready", lead: (await response.json()) as PanelLead };
  } catch {
    return { state: "error" };
  }
}

const NAV_BUTTON =
  "inline-flex min-h-11 items-center gap-1 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash disabled:opacity-40 disabled:hover:bg-transparent";

export function LeadSlideOver({
  leadId,
  onClose,
  place = null,
  onPrevious = null,
  onNext = null,
}: {
  leadId: string;
  onClose: () => void;
  /** R10: where this lead sits in the list on screen (0-based), or null when it isn't in one. */
  place?: { index: number; total: number } | null;
  onPrevious?: (() => void) | null;
  onNext?: (() => void) | null;
}) {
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
      keepOpen
      initialFocus="[data-autofocus]"
      className="fixed inset-0 z-30 m-0 ml-auto h-dvh max-h-dvh w-full max-w-none animate-sheet-in overflow-hidden bg-sheet p-0 text-carbon sm:w-[30rem] sm:rounded-l-panel sm:shadow-[-12px_0_40px_rgb(18_21_49/0.25)]"
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-ruling px-3 py-2 sm:px-5" data-tour="panel-nav">
          <p className="min-w-0 text-sm text-copy" data-lead-place={place ? place.index + 1 : undefined}>
            {place ? `Lead ${place.index + 1} of ${place.total}` : "Lead"}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {place ? (
              <>
                <button
                  type="button"
                  onClick={onPrevious ?? undefined}
                  disabled={!onPrevious}
                  aria-label="Previous lead"
                  data-lead-previous
                  className={NAV_BUTTON}
                >
                  <Chevron dir="left" />
                  <span className="max-[380px]:sr-only">Previous</span>
                </button>
                <button
                  type="button"
                  onClick={onNext ?? undefined}
                  disabled={!onNext}
                  aria-label="Next lead"
                  data-lead-next
                  className={NAV_BUTTON}
                >
                  <span className="max-[380px]:sr-only">Next</span>
                  <Chevron dir="right" />
                </button>
              </>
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
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-slide-over-scroll>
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
              // A new lead (Previous / Next) starts fresh: no edit form or task form carried over from the last one.
              key={load.lead.id}
              lead={load.lead}
              onChanged={fetchLead}
              onTrashed={onClose}
            />
          ) : null}
        </div>
      </div>
      {/* Unit 3.35c (first-run-tours.md rule 11): the panel's own tour shows in here, over the panel. */}
      <PanelTourOutlet />
    </Modal>
  );
}

/** The organization's fields as the edit form reads them; the lead record carries all of them. */
function organizationOf(lead: LeadDetail): OrganizationDetails {
  return {
    id: lead.organizationId,
    name: lead.organizationName,
    industry: lead.industry,
    ein: lead.ein,
    website: lead.website,
    domain: lead.domain,
    mailingAddress: lead.mailingAddress,
    focusArea: lead.focusArea,
    mission: lead.mission,
    reportedRevenueUsd: lead.reportedRevenueUsd,
    taxPeriod: lead.taxPeriod,
    researchNotes: lead.researchNotes,
    researchSource: lead.researchSource,
    assignedRepId: lead.assignedRepId,
    assignedRepName: lead.assignedRepName,
    // Not read by the form; the record doesn't carry the organization's creation time.
    createdAt: "",
  };
}

function Chevron({ dir }: { dir: "left" | "right" }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {dir === "left" ? <path d="m10 3.5-4.5 4.5 4.5 4.5" /> : <path d="m6 3.5 4.5 4.5-4.5 4.5" />}
    </svg>
  );
}

function LeadRecord({
  lead,
  onChanged,
  onTrashed,
}: {
  lead: PanelLead;
  onChanged: () => void;
  onTrashed: () => void;
}) {
  const flashKey = useFlashKey(lead.id);
  const websiteHref = lead.website ? webLink(lead.website) : null;
  // Unit 3.1a: the header's "New task" opens the form in the Tasks section.
  const [taskFormOpen, setTaskFormOpen] = useState(false);
  // Run 4 (slide-over.md rule 1): the full record's "Edit details", here too.
  // Run 2 (R01): "email" when Add email opened it, so the cursor goes to the working email.
  const [editing, setEditing] = useState<boolean | "email">(false);
  // Unit 3.26 (lead-focus.ts): the bell's "They answered" lands on the outcome buttons, a toast's "Open step" on Follow-up.
  const outcomesRef = useRef<HTMLElement>(null);
  const followUpRef = useRef<HTMLElement>(null);
  useLeadFocusTarget(lead.id, "outcomes", outcomesRef);
  useLeadFocusTarget(lead.id, "follow-up", followUpRef);
  // Unit 3.10: the Contacts list (the header's "+N contacts" opens it).
  const contactsRef = useRef<HTMLElement>(null);
  const [contactsOpen, setContactsOpen] = useState(false);

  return (
    <article aria-labelledby="lead-title" className="pb-10">
      {/* R10: pinned to the top of the panel: who, the number with Call, Email, and the outcome buttons (R08). */}
      <header
        key={flashKey}
        data-lead-pinned
        className={`sticky top-0 z-10 max-h-[75dvh] overflow-y-auto border-b border-ruling bg-sheet px-4 pt-4 pb-3 sm:px-5 ${flashKey ? "animate-flash" : ""}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2" data-tour="panel-header">
          <div className="min-w-0">
            <h2 id="lead-title" className="text-xl leading-tight font-bold wrap-break-word">
              {lead.organizationName}
            </h2>
            <p className="mt-0.5 text-base text-copy">
              {lead.personName ? (
                <>
                  {lead.personName}
                  {lead.contactRole ? `, ${titleCase(lead.contactRole)}` : ""}
                </>
              ) : (
                "No contact name yet"
              )}
              {/* Unit 3.10: the primary, and how many more contacts (opens the Contacts list below). */}
              {lead.contacts.length > 1 ? (
                <>
                  {" "}
                  <button
                    type="button"
                    onClick={() => {
                      setContactsOpen(true);
                      contactsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
                    }}
                    className="inline-flex min-h-8 items-center font-semibold text-carbon underline underline-offset-2"
                    data-contacts-count
                  >
                    +{lead.contacts.length - 1} contact{lead.contacts.length === 2 ? "" : "s"}
                  </button>
                </>
              ) : null}
            </p>
            {/* Run 2 (lead-states.md 2): the lead's one state, from the shared rule. */}
            <StateTag state={obligationOf(lead).state} className="mt-1" />
            {/* Unit 4.3b (lead-source.md 3): where the lead came from, read-only here. */}
            <p className="mt-1 text-sm text-copy">
              <span className="font-semibold">Source:</span> <LeadSourceValue lead={lead} className="text-copy" />
            </p>
          </div>
          <NewTaskButton lead={lead} onClick={() => setTaskFormOpen(true)} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2" data-lead-reach data-tour="panel-reach">
          {lead.phone ? (
            <span className="text-lg font-semibold tracking-wide tabular-nums" data-contact="phone">
              {formatPhone(lead.phone)}
            </span>
          ) : (
            <span className="text-sm text-copy">No phone number</span>
          )}
          {/* Unit 2.6: Call through JustCall; none for do-not-call or paused leads (the server refuses them too). */}
          {/* Unit 3.5: none for a rep who sees the lead only through a mention (the server refuses them too). */}
          {/* Unit 3.10: with several contacts that have a phone, Call asks which one (the primary first). */}
          {lead.phone && !lead.mentionAccess ? <CallButton lead={lead} contacts={lead.contacts} onCalled={onChanged} /> : null}
          {/* R06: a stopped channel says so where its action would be. */}
          {lead.phone ? <StoppedAction lead={lead} channel="call" /> : null}
          {/* Unit 2.10: the CRM's own compose panel; none for leads that may not be emailed. */}
          {lead.workingEmail ? (
            <>
              <EmailButton lead={lead} />
              <StoppedAction lead={lead} channel="email" />
            </>
          ) : (
            <>
              <span className="text-sm text-copy">No working email</span>
              {/* Run 3 (sales-small-fixes.md 2): "Add email" where Email would be; a published address is confirmed from its own row. */}
              <EmailButton lead={{ ...lead, publishedEmailCandidate: null }} />
            </>
          )}
        </div>
        {/* R06: the one "Contact stopped" state: why, by whom and when, and who can clear it. */}
        <OutreachBanner lead={lead} className="mt-3" />
        <section ref={outcomesRef} aria-label="Status" className="mt-3">
          <div data-tour="panel-status">
            <LeadStatusControl lead={lead} onChanged={onChanged} />
          </div>
          {/* Unit 3.11 (call-scripts.md 2): the call script with its tick boxes, for calls the dock can't see. */}
          {lead.canEdit && !lead.mentionAccess ? (
            <div className="mt-3 empty:hidden" data-tour="panel-script">
              <CallScriptDisclosure leadId={lead.id} />
            </div>
          ) : null}
        </section>
      </header>

      {/* Unit 3.5 (comments.md rule 4): a rep who sees this lead only through a mention reads it, read-only. */}
      {lead.mentionAccess ? (
        <div className="mt-4 px-4 sm:px-5">
          <MentionAccessBanner access={lead.mentionAccess} />
        </div>
      ) : null}

      {lead.reviewItems?.length ? (
        <section aria-labelledby="panel-review-title" className="mt-5 px-4 sm:px-5" data-panel-review>
          <h3 id="panel-review-title" className="text-sm font-semibold text-copy">
            Needs review
          </h3>
          <OrganizationReviewItems key={lead.version} items={lead.reviewItems} />
        </section>
      ) : null}

      {editing ? (
        <section aria-label="Edit details" className="mt-5 px-4 sm:px-5" data-panel-edit>
          <OrganizationEditForm
            organization={organizationOf(lead)}
            lead={lead}
            focusField={editing === "email" ? "workingEmail" : undefined}
            onDone={() => {
              setEditing(false);
              onChanged();
            }}
          />
        </section>
      ) : null}

      {/* Unit 3.10 (several-contacts.md 1-3): the primary contact, "+N contacts" opening the whole list. */}
      <section
        ref={contactsRef}
        aria-label="Contacts"
        className={`mt-5 scroll-mt-4 px-4 sm:px-5 ${editing ? "hidden" : ""}`}
        data-tour="panel-contacts"
      >
        <LeadContacts
          lead={lead}
          collapsed
          expanded={contactsOpen}
          onExpandedChange={setContactsOpen}
          onChanged={onChanged}
          heading={<h3 className="text-sm font-semibold text-copy">Contacts</h3>}
        />
      </section>

      <section aria-label="Contact" className={`mt-5 px-4 sm:px-5 ${editing ? "hidden" : ""}`} data-tour="panel-outreach">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-copy">Outreach</h3>
          {/* The same rule as the full record (admins; reps on their own and unassigned leads); the server checks it too. */}
          {lead.canEdit ? (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
              data-panel-edit-open
            >
              Edit details
            </button>
          ) : null}
        </div>
        {/* Unit 3.0: the lead's local time beside the viewer's. */}
        <LeadClocks lead={lead} className="mt-2" />
        <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
          <Row term="Working email">
            {lead.workingEmail ? <span className="break-all">{lead.workingEmail}</span> : <span className="text-copy">None</span>}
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

      {/* Unit 3.4b (duplicates.md 6): the lead's tags; anyone who may edit the lead adds or removes them. */}
      <section aria-label="Tags" className="mt-5 px-4 sm:px-5">
        <LeadTags lead={lead} canEdit={lead.canEdit} onChanged={onChanged} heading={<h3 className="text-sm font-semibold text-copy">Tags</h3>} />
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
          onAddEmail={lead.canEdit ? () => setEditing("email") : undefined}
        />
      </section>

      {/* Unit 4.1: the deal's value, expected close date, probability (from the status) and weighted value. */}
      <section aria-label="Deal" className="mt-5 px-4 sm:px-5">
        <DealFields lead={lead} heading={<h3 className="text-sm font-semibold text-copy">Deal</h3>} onSaved={onChanged} />
      </section>

      {/* Unit 3.7a-2: the lead's follow-up track (done rule follow-up.md 5), above its tasks. */}
      <section ref={followUpRef} tabIndex={-1} aria-label="Follow-up" className="mt-5 px-4 outline-none sm:px-5" data-panel-follow-up>
        <LeadFollowUp lead={lead} heading={<h3 className="text-sm font-semibold text-copy">Follow-up</h3>} />
      </section>

      {/* Unit 5.6, here too since Run 4 (slide-over.md rule 1): the lead's meetings and "Book a meeting". */}
      <section aria-label="Meetings" className="mt-5 px-4 sm:px-5">
        <LeadMeetings lead={lead} heading={<h3 className="text-sm font-semibold text-copy">Meetings</h3>} />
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

      {/* Unit 3.6: the lead's files (done rules files.md 2–4); live. Read-only for a rep who sees the lead only
          through a mention (unit 3.5); hidden when the section renders nothing (the lead can't be read). */}
      <div className="mt-5 px-4 empty:hidden sm:px-5">
        <LeadFiles leadId={lead.id} headingLevel={3} onChanged={onChanged} />
      </div>

      {/* Unit 3.5: no notes for a rep who sees the lead only through a mention (the server refuses them too). */}
      {lead.mentionAccess ? null : (
        <section aria-label="Notes" className="mt-5 px-4 sm:px-5">
          <LeadNoteForm lead={lead} onAdded={onChanged} />
        </section>
      )}

      {/* Unit 3.5 (comments.md rules 1 and 2): comments with @mentions, for anyone who can see the lead. */}
      <section aria-label="Comments" className="mt-5 px-4 sm:px-5">
        <LeadCommentComposer leadId={lead.id} choices={lead.mentionChoices} onSaved={onChanged} />
      </section>

      {/* Unit 2.9: the lead's Instantly campaign conversation, with Reply; live. */}
      <div className="mt-6 px-4 empty:hidden sm:px-5">
        <LeadConversationLoader
          leadId={lead.id}
          organizationName={lead.organizationName}
          toName={lead.personName?.trim() || null}
          headingLevel={3}
          readOnly={Boolean(lead.mentionAccess)}
        />
      </div>

      {/* Unit 2.3: JustCall's calls with this lead, AI notes and transcripts; live. */}
      <div className="mt-6 px-4 sm:px-5">
        <LeadCallsLoader leadId={lead.id} outcomeLead={lead} onLogged={onChanged} />
      </div>

      <section aria-labelledby="timeline-title" className="mt-6 px-4 sm:px-5">
        <LeadTimeline
          entries={lead.timeline}
          headingId="timeline-title"
          entryAction={(entry) => callBackAction(lead, entry, onChanged) ?? replyToEmailAction(lead, entry)}
          extraItems={commentTimelineItems(lead.comments, { choices: lead.mentionChoices, onChanged })}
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
          {/* Run 2 (lead-states.md 4): the imported work tab, read-only; the lead's state replaced it. */}
          {lead.workTab ? <Row term="Work tab (imported)">{lead.workTab}</Row> : null}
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
