"use client";

import { MERGED_INTO_PREFIX } from "@/lib/merge";
import { askedLine } from "@/lib/call-scripts";
import { timelineCoachingLine } from "@/lib/call-scoring";
import { ScriptQuestionList } from "@/components/calls/script-question-list";
import { startTransition, useId, useRef, useState } from "react";
import { parseEmailSentNote } from "@/lib/email";
import { parseInstantlyReplyNote } from "@/lib/instantly-replies";
import { parseReceivedEmailNote, receivedEmailHeadline } from "@/lib/mailbox";
import { parsePromotedEmailNote } from "@/lib/promote-email";
import { RULES_ACTOR_LABEL } from "@/lib/lead-rotation";
import type { LeadSummary, TimelineEntry } from "@/lib/lead-types";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate, formatEasternTime, formatShortDate } from "@/lib/time";
import { taskInputFromValues, type TaskField, type TaskFormValues } from "@/lib/tasks";
import { AlsoAddTask, checkTaskValues } from "./lead-tasks";
import { OutcomeButtons } from "./outcome-buttons";
import type { ContactView } from "@/lib/contacts";
import { StatusTag } from "./status";
import { LeadMeetingState } from "@/components/meetings/meeting-state-badge";
import { useLeadActions } from "./use-lead-actions";
import { isSourceChangedNote } from "@/lib/lead-source";

/**
 * Pieces of the lead record shared by the slide-over (lead-slide-over.tsx)
 * and the organization page (/organizations/[id]): the status and its outcome
 * buttons, the note form, the timeline and a term/value row. One
 * implementation, so an outcome or a note behaves the same in both places.
 */

type StatusLead = Pick<LeadSummary, "id" | "organizationName" | "status" | "version"> & {
  canEdit: boolean;
  /** Unit 3.10: the lead's contacts (Do not call's "Who asked?", Not connected's "Who decides?"). */
  contacts?: ContactView[];
} & Partial<Pick<LeadSummary, "doNotCall" | "mailingAddress" | "phone" | "workingEmail" | "publishedEmailCandidate" | "agreedTime" | "meetingSlot">>;

/** What "Also add a task" needs of the lead (unit 3.1a). */
type TaskRowLead = Partial<Pick<LeadSummary, "doNotCall" | "mailingAddress" | "phone">> & { canAddTask?: boolean };

function taskRowLead(lead: TaskRowLead) {
  return { mailingAddress: lead.mailingAddress ?? null, phone: lead.phone ?? null, canAddTask: lead.canAddTask };
}

/**
 * The lead's status and its outcome buttons. Run 4, R08 (done rule
 * second-walkthrough-runs.md; replaces follow-up.md 1b's dropdown and
 * "Change status with a note"): the current status as a tag, then one row of
 * outcome buttons (`OutcomeButtons`): one click logs the outcome, the note is
 * optional in the same control, Callback requested asks for the time, Meeting
 * booked for the date, time and email, Email requested for the email when
 * there is none, Do not call to confirm, and the rest are under "More". The
 * server path is the same as before (rule 1a: every person's status change
 * logs the outcome and drives the follow-up).
 *
 * Once a click is saved, the tag shows the saved status, and keeps it until
 * the reloaded record (same or newer version) arrives; a refused change
 * leaves the tag as it was.
 */
export function LeadStatusControl({ lead, onChanged }: { lead: StatusLead; onChanged?: () => void }) {
  // The saved status from the action's reply, kept until the reloaded record
  // (same or newer version) arrives, so the tag never flips back meanwhile.
  const [saved, setSaved] = useState<{ status: LeadStatus; version: number } | null>(null);
  const confirmed = saved && saved.version > lead.version ? saved.status : lead.status;
  const version = saved && saved.version > lead.version ? saved.version : lead.version;

  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-semibold">Status</span>
        <StatusTag status={confirmed} className="font-semibold" />
        {/* Unit 8.4 (rep-workflow-fixes.md 4): the meeting's state beside Meeting booked. */}
        <LeadMeetingState lead={{ status: confirmed, agreedTime: lead.agreedTime ?? null, meetingSlot: lead.meetingSlot }} />
      </p>
      <div className="mt-2">
        <OutcomeButtons
          lead={{ ...lead, status: confirmed, version }}
          onLogged={(_to, updated) => {
            setSaved({ status: updated.status, version: updated.version });
            onChanged?.();
          }}
        />
      </div>
    </>
  );
}

/** "Add a note" for the lead's timeline. */
export function LeadNoteForm({
  lead,
  onAdded,
}: {
  lead: Pick<LeadSummary, "id" | "organizationName" | "status"> & { canEdit: boolean } & TaskRowLead;
  onAdded?: () => void;
}) {
  const { addNote } = useLeadActions();
  const id = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  // Unit 3.1a (done rule tasks.md 3): "Also add a task", saved with the note in one request.
  const [task, setTask] = useState<TaskFormValues | null>(null);
  const [problem, setProblem] = useState<{ message: string; field: TaskField | null } | null>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = noteRef.current?.value.trim() ?? "";
    if (!text) {
      noteRef.current?.focus();
      return;
    }
    if (task) {
      const taskProblem = checkTaskValues(task, { doNotCall: Boolean(lead.doNotCall) });
      if (taskProblem) {
        setProblem(taskProblem);
        return;
      }
    }
    setProblem(null);
    setBusy(true);
    const saved = await addNote(lead, text, task ? taskInputFromValues(task) : undefined);
    setBusy(false);
    if (saved) {
      if (noteRef.current) noteRef.current.value = "";
      setTask(null);
      onAdded?.();
    }
  }

  return (
    <form onSubmit={onSubmit} data-note-form noValidate>
      <label htmlFor={id} className="text-sm font-semibold text-copy">
        Add a note
      </label>
      <textarea
        id={id}
        ref={noteRef}
        rows={3}
        maxLength={2000}
        disabled={!lead.canEdit}
        placeholder="What happened on the call?"
        className="mt-2 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy disabled:opacity-60"
      />
      {problem ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-stop">
          {problem.message}
        </p>
      ) : null}
      {lead.canEdit ? (
        <div className="mt-2">
          <AlsoAddTask
            lead={taskRowLead(lead)}
            value={task}
            onChange={(next) => {
              setTask(next);
              if (!next) setProblem(null);
            }}
            errorField={problem?.field ?? null}
            doNotCall={Boolean(lead.doNotCall)}
          />
        </div>
      ) : null}
      <button
        type="submit"
        disabled={busy || !lead.canEdit}
        className="mt-2 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
      >
        {busy ? "Adding note" : task ? "Add note and task" : "Add note"}
      </button>
    </form>
  );
}

/**
 * The lead's timeline, newest first: status changes, notes, rep changes,
 * edits, Trash and restore, do-not-call being cleared (with the reason),
 * exports to JustCall (unit 2.4), calls started through JustCall (unit 2.6),
 * Instantly's email events and do not email being cleared (unit 2.7), and
 * emails sent from the CRM (unit 2.10; from the shared mailbox since 2.15),
 * and emails that reached the shared mailbox (unit 5.4, with Reply through
 * `entryAction`).
 */
export function LeadTimeline({
  entries,
  headingId,
  entryAction,
  extraItems = [],
}: {
  entries: TimelineEntry[];
  headingId: string;
  /** Unit 3.1a: something to offer under an entry ("Call back" on a JustCall row). */
  entryAction?: (entry: TimelineEntry) => React.ReactNode;
  /** Unit 3.5: rows kept elsewhere (comments, lead-comments.tsx), each an `<li>`, placed in order by `at`. */
  extraItems?: { id: string; at: string; node: React.ReactNode }[];
}) {
  const rows = [
    ...entries.map((entry) => ({
      id: entry.id,
      at: entry.at,
      node: <TimelineItem key={entry.id} entry={entry} action={entryAction?.(entry)} />,
    })),
    ...extraItems,
  ].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <>
      <h3 id={headingId} className="text-sm font-semibold text-copy">
        Timeline
      </h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-copy">Nothing has happened yet.</p>
      ) : (
        <ol aria-label="Timeline" className="mt-3 space-y-0">
          {rows.map((row) => row.node)}
        </ol>
      )}
    </>
  );
}

/**
 * Unit 3.1a: a task row's headline. The note's first line names the task
 * ("Call back (due Dec 24, 2026 at 11:00 AM ET)"; rows written before unit
 * 3.15 say PKT, and are shown as written); any further lines are
 * shown as the note.
 */
function taskHeadline(entry: TimelineEntry, who: string): { what: string; note: string | null } | null {
  const verbs: Partial<Record<TimelineEntry["kind"], string>> = {
    task_created: "Task added",
    task_completed: "Task completed",
    task_edited: "Task edited",
    task_deleted: "Task deleted",
  };
  const [first, ...rest] = (entry.note ?? "A task").split("\n");
  const note = rest.join("\n").trim() || null;
  if (entry.kind === "task_cancelled") return { what: `${first} (${who})`, note };
  const verb = verbs[entry.kind];
  if (!verb) return null;
  if (entry.kind === "task_edited" && first.startsWith("Reopened: ")) {
    return { what: `Task reopened by ${who}: ${first.slice("Reopened: ".length)}`, note };
  }
  return { what: `${verb} by ${who}: ${first}`, note };
}

function TimelineItem({ entry, action }: { entry: TimelineEntry; action?: React.ReactNode }) {
  const who =
    entry.actorName ??
    (entry.source === "import"
      ? "Import"
      : entry.source === "justcall"
        ? "JustCall"
        : entry.source === "n8n"
          ? "N8N"
          : entry.source === "instantly"
            ? "Instantly"
            : entry.source === "crm"
              ? "CRM (automatic)"
              : entry.source === "calendar"
                ? "Google Calendar"
                : entry.source === "rules"
                  ? RULES_ACTOR_LABEL
                  : "The CRM");
  let what: React.ReactNode;
  let note = entry.note;
  const task = taskHeadline(entry, who);
  if (task) {
    what = task.what;
    note = task.note;
  } else if (entry.kind === "dialer_campaign_added") {
    // Unit 2.16: "Added to Sales Dialer campaign “Spring calls” by Sehar"; any further lines are the note.
    const [first, ...rest] = (entry.note ?? "Added to a Sales Dialer campaign").split("\n");
    what = `${first} by ${who}`;
    note = rest.join("\n").trim() || null;
  } else if (entry.kind === "track_started" || entry.kind === "track_step" || entry.kind === "track_ended") {
    // Unit 3.7a-1: "CRM (automatic): No answer follow-up started. Day 1 is Dec 31, 2026. First step: …".
    what = `${who}: ${entry.note ?? "Follow-up updated."}`;
    note = null;
  } else if (entry.kind === "status_change" && entry.fromStatus === entry.toStatus) {
    // Unit 3.7a-1: an outcome logged again with the status it already had ("No answer" on the Day 3 call).
    what = (
      <>
        {who} logged <StatusTag status={entry.toStatus} className="font-semibold" /> again
      </>
    );
  } else if (entry.kind === "meeting") {
    // Unit 5.6: "Google Calendar: The meeting on … was cancelled in Google Calendar."; further lines are the note.
    const [first, ...rest] = (entry.note ?? "Meeting updated").split("\n");
    what = `${who}: ${first}`;
    note = rest.join("\n").trim() || null;
  } else if (entry.kind === "outreach_removed" || entry.kind === "dialer_campaign_removed") {
    // Unit 2.12: "CRM (automatic): Removed from JustCall: marked do not call."; any further lines are the note.
    const [first, ...rest] = (entry.note ?? "Removed from outreach").split("\n");
    what = `${who}: ${first}`;
    note = rest.join("\n").trim() || null;
  } else if (entry.kind === "instantly_event") {
    // Unit 2.7: the event's own line is the headline ("Instantly: Replied: …"); the rest is the note.
    const [first, ...rest] = (entry.note ?? "Email event").split("\n");
    what = `${who}: ${first}`;
    note = rest.join("\n").trim() || null;
  } else if (entry.kind === "instantly_campaign_add") {
    // Unit 2.8: "Added to Instantly campaign “Spring outreach” by Sehar"; any further lines are the note.
    const [first, ...rest] = (entry.note ?? "Added to an Instantly campaign").split("\n");
    what = `${first} by ${who}`;
    note = rest.join("\n").trim() || null;
  } else if (entry.kind === "email_sent") {
    // Unit 2.10: "Email sent by Sehar: “Subject”", then "From sehar@… to maria@…".
    const { subject, rest } = parseEmailSentNote(entry.note);
    what = `Email sent by ${who}: “${subject}”`;
    note = rest;
  } else if (entry.kind === "email_received") {
    // Unit 5.4: "Reply from Jane Doe <jane@example.org>: 'Subject'", then the email itself (below).
    const parsed = parseReceivedEmailNote(entry.note);
    what = entry.email
      ? receivedEmailHeadline(entry.email.fromName, entry.email.fromEmail, entry.email.subject)
      : `Reply from ${who}: '${parsed.subject}'`;
    // Only "Attached from Review by …" is left of the note; the sender is in the headline.
    note = (parsed.rest ?? "").split("\n").filter((line) => line && !line.startsWith("From ")).join("\n") || null;
  } else if (entry.kind === "instantly_reply_sent") {
    // Unit 2.9: "Replied via Instantly (mailbox) by Sehar: “Re: …”", then the addresses and the campaign.
    const { subject, mailbox, rest } = parseInstantlyReplyNote(entry.note);
    what = `Replied via Instantly${mailbox ? ` (${mailbox})` : ""} by ${who}: “${subject}”`;
    note = rest;
  } else if (entry.kind === "workflow_rule") {
    // Unit 6.1 (done rule platform.md 2): "Rule “Hot leads” added tag Hot", naming the rule.
    what = entry.note ?? `${who} ran a workflow rule`;
    note = null;
  } else if (entry.kind === "file_added" || entry.kind === "file_removed") {
    // Unit 3.6 (done rule files.md 5): "Sehar added proposal.pdf", "Ali removed proposal.pdf".
    what = `${who} ${entry.kind === "file_added" ? "added" : "removed"} ${entry.note ?? "a file"}`;
    note = null;
  } else if (entry.kind === "dne_cleared") {
    what = `${who} cleared do not email`;
  } else if (entry.kind === "note") {
    what = `${who} added a note`;
  } else if (entry.kind === "assignment") {
    what = `${who}: ${entry.note ?? "changed the rep"}`;
  } else if (entry.kind === "edit" && parsePromotedEmailNote(entry.note)) {
    // Unit 2.13: "Use as working email".
    what = `Working email set from the published candidate by ${who}: ${parsePromotedEmailNote(entry.note)}`;
  } else if (entry.kind === "edit" && isSourceChangedNote(entry.note)) {
    // Unit 4.3b (lead-source.md 4): an admin's correction, "Source changed from CSV import to Referral by Waleed".
    what = `${entry.note} by ${who}`;
  } else if (entry.kind === "edit") {
    what = `${who}: ${entry.note ?? "edited the details"}`;
  } else if (entry.kind === "trashed" && entry.note?.startsWith(MERGED_INTO_PREFIX)) {
    // Unit 3.4b: moved to Trash by a merge ("Merged into <name>, by <admin>.").
    what = `${who}: ${entry.note}`;
    note = null;
  } else if (entry.kind === "trashed") {
    what = `${who} moved it to Trash`;
  } else if (entry.kind === "restored") {
    what = `${who} restored it from Trash`;
  } else if (entry.kind === "justcall_export") {
    what = `Exported to JustCall by ${who}`;
  } else if (entry.kind === "justcall_call") {
    what = `Call started by ${who} through JustCall`;
  } else if (entry.kind === "dnc_cleared") {
    what =
      entry.fromStatus && entry.fromStatus !== entry.toStatus ? (
        <>
          {who} cleared do not call and moved it to <StatusTag status={entry.toStatus} className="font-semibold" />
        </>
      ) : (
        `${who} cleared do not call`
      );
  } else if (entry.fromStatus === null) {
    what = (
      <>
        {who} added it as <StatusTag status={entry.toStatus} className="font-semibold" />
      </>
    );
  } else {
    what = (
      <>
        {who} moved it from {statusLabel(entry.fromStatus)} to{" "}
        <StatusTag status={entry.toStatus} className="font-semibold" />
      </>
    );
  }
  const at = new Date(entry.at);
  return (
    <li className="relative border-l-2 border-ruling pb-4 pl-4 last:pb-0">
      <span aria-hidden="true" className="absolute top-1.5 -left-[5px] size-2 rounded-full bg-copy" />
      <p className="text-[0.9375rem] leading-snug break-words">{what}</p>
      {note && entry.kind !== "assignment" && entry.kind !== "edit" ? (
        <p className="mt-1 rounded-chip bg-pad px-3 py-2 text-[0.9375rem] leading-relaxed break-words whitespace-pre-line">
          {note}
        </p>
      ) : null}
      {entry.kind === "email_received" && entry.email ? <ReceivedEmailBody email={entry.email} /> : null}
      {/* Unit 3.11: the call script's ticks for this call, until JustCall reports the call (then they are on the call). */}
      {entry.kind === "justcall_call" && entry.scriptSheets?.length
        ? entry.scriptSheets.map((sheet) => (
            <details key={sheet.sheetId} className="group mt-1 rounded-chip bg-pad px-3" data-timeline-script={sheet.sheetId}>
              <summary className="flex min-h-10 cursor-pointer flex-wrap items-center gap-x-2 py-1.5 text-sm">
                <span className="font-semibold">{askedLine(sheet)}</span>
                <span className="min-w-0 text-copy wrap-break-word">
                  {sheet.scriptName} · {sheet.stepLabel}
                </span>
              </summary>
              <ScriptQuestionList questions={sheet.questions} />
            </details>
          ))
        : null}
      {/* Unit 4.6: the started call's coaching in short (the call's rep and admins only); full notes on the call under Calls. */}
      {entry.kind === "justcall_call" && entry.coaching ? (
        <p className="mt-1 rounded-chip bg-pad px-3 py-1.5 text-sm break-words" data-timeline-coaching>
          {timelineCoachingLine(entry.coaching)}. <span className="text-copy">The full notes are on the call under Calls.</span>
        </p>
      ) : null}
      <p className="mt-1 text-xs text-copy">
        <time dateTime={entry.at}>
          {formatShortDate(easternDate(at))}, {formatEasternTime(at)} ET
        </time>
      </p>
      {action}
    </li>
  );
}

/** Past this many characters a received email starts folded, with "Show the whole email". */
const EMAIL_FOLD_AT = 700;

/**
 * Unit 5.4 (docs/done/email-replies.md rule 4): the received email's own
 * words, in full (quoted earlier mail already taken out by the server), and
 * its attachments by name (they aren't kept in the CRM). A long email starts
 * folded.
 */
function ReceivedEmailBody({ email }: { email: NonNullable<TimelineEntry["email"]> }) {
  const [open, setOpen] = useState(false);
  const text = email.text.trim();
  const long = text.length > EMAIL_FOLD_AT;
  const shown = long && !open ? `${text.slice(0, EMAIL_FOLD_AT).trimEnd()}…` : text;
  return (
    <div className="mt-1 rounded-chip bg-pad px-3 py-2" data-received-email={email.id}>
      {text ? (
        <p className="text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-line" data-received-email-text>
          {shown}
        </p>
      ) : (
        <p className="text-sm text-copy">The email had no text.</p>
      )}
      {long ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="mt-1 min-h-10 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
        >
          {open ? "Show less" : "Show the whole email"}
        </button>
      ) : null}
      {email.attachmentNames.length ? (
        <p className="mt-1 text-sm text-copy wrap-break-word" data-received-email-attachments>
          Attachments (not kept in the CRM; open them in Gmail): {email.attachmentNames.join(", ")}
        </p>
      ) : null}
    </div>
  );
}

/** One term and its value in a ruled list. */
export function DetailRow({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 py-2.5 text-[0.9375rem]">
      <dt className="text-copy">{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

/**
 * The Rep row's value: the rep's name, or "Unassigned" with "Assign to me"
 * (unit 1.6) when the viewer may take the lead. Claiming needs no "Can assign
 * reps" permission; the server refuses it if someone took the lead first.
 *
 * Unit 2.11 (done rule phase2-followups.md 1): an admin also gets "Unassign"
 * next to the rep's name, the table's "Nobody (unassign)" for one lead, with
 * Undo in the toast. Reps never get it; the server refuses them anyway.
 */
export function LeadRepValue({
  lead,
  onChanged,
}: {
  lead: Pick<LeadSummary, "id" | "organizationName" | "status" | "assignedRepId" | "assignedRepName"> & {
    canClaim?: boolean;
    canUnassign?: boolean;
  };
  onChanged?: () => void;
}) {
  const { claim, unassign } = useLeadActions();
  const [busy, setBusy] = useState(false);
  if (lead.assignedRepId !== null) {
    const name = lead.assignedRepName ?? "A teammate";
    if (!lead.canUnassign) return <>{name}</>;
    return (
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words" data-rep-name>
          {name}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            startTransition(async () => {
              const updated = await unassign(lead);
              setBusy(false);
              if (updated) onChanged?.();
            });
          }}
          className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        >
          {busy ? "Unassigning…" : "Unassign"}
        </button>
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-copy">Unassigned</span>
      {lead.canClaim ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            startTransition(async () => {
              const updated = await claim(lead);
              setBusy(false);
              if (updated) onChanged?.();
            });
          }}
          className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        >
          {busy ? "Assigning…" : "Assign to me"}
        </button>
      ) : null}
    </span>
  );
}

/** "EXECUTIVE DIRECTOR" → "Executive director" (CSV data is often all capitals). */
export function titleCase(text: string): string {
  return text === text.toUpperCase() ? sentenceCase(text) : text;
}

export function sentenceCase(text: string): string {
  if (text !== text.toUpperCase()) return text;
  const lower = text.toLowerCase();
  return lower.replace(/(^\s*|[.!?]\s+)([a-z])/g, (_, gap: string, ch: string) => gap + ch.toUpperCase());
}
