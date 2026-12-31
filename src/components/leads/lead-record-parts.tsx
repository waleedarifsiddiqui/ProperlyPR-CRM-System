"use client";

import { startTransition, useEffect, useId, useOptimistic, useRef, useState } from "react";
import { parseEmailSentNote } from "@/lib/email";
import { parseInstantlyReplyNote } from "@/lib/instantly-replies";
import { parseReceivedEmailNote, receivedEmailHeadline } from "@/lib/mailbox";
import { parsePromotedEmailNote } from "@/lib/promote-email";
import { followUpHint, REPEATABLE_OUTCOMES } from "@/lib/follow-up";
import type { LeadSummary, TimelineEntry } from "@/lib/lead-types";
import { PIPELINE_ORDER, STATUS_META, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate, formatEasternTime, formatShortDate } from "@/lib/time";
import { taskInputFromValues, type TaskField, type TaskFormValues, type TaskInput } from "@/lib/tasks";
import { AgreedPreview } from "@/components/time/agreed-preview";
import { useLeadZone } from "@/components/time/two-zone";
import { AlsoAddTask, checkTaskValues } from "./lead-tasks";
import { StatusLamp, StatusTag } from "./status";
import { useLeadActions } from "./use-lead-actions";

/**
 * Pieces of the lead record shared by the slide-over (lead-slide-over.tsx)
 * and the organization page (/organizations/[id]): the inline status control,
 * the note form, the timeline and a term/value row. One implementation, so a
 * status change or a note behaves the same in both places.
 */

/**
 * The site's outlined buttons (unit 2.13: "add buttons here like the rest of
 * the site"): the same classes as "Mark resolved", "Check Instantly" and the
 * Settings screens' secondary buttons, and the red outline of Review's "Mark
 * do not call" and Settings' Disconnect / Remove.
 */
const SECONDARY_BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const DANGER_BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";

type StatusLead = Pick<LeadSummary, "id" | "organizationName" | "status" | "version"> & {
  canEdit: boolean;
  /** Admins, and reps on their own and unassigned leads: may mark it do not call (unit 1.6). */
  canEditWork?: boolean;
} & Partial<Pick<LeadSummary, "doNotCall" | "mailingAddress" | "phone">> & {
    /** Unit 3.1a: may add a task ("Also add a task" under "Change status with a note"). */
    canAddTask?: boolean;
  };

/** What "Also add a task" needs of the lead (unit 3.1a). */
type TaskRowLead = Partial<Pick<LeadSummary, "doNotCall" | "mailingAddress" | "phone">> & { canAddTask?: boolean };

function taskRowLead(lead: TaskRowLead) {
  return { mailingAddress: lead.mailingAddress ?? null, phone: lead.phone ?? null, canAddTask: lead.canAddTask };
}

/** The statuses logged with a time: Callback requested (unit 3.7a-1) and Meeting booked, the meeting's (unit 3.7c). */
function asksForAgreedTime(status: LeadStatus | ""): boolean {
  return status === "callback_requested" || status === "meeting_booked";
}

/**
 * The status select. Unit 3.7e (done rule follow-up.md 1b): picking a status
 * changes nothing by itself; it opens "Change status with a note" with that
 * status chosen, and Save there changes it (note optional), writes the
 * timeline row and logs the outcome for the follow-up (rule 1a). Cancel puts
 * the box away and the select still shows the lead's status (it is a
 * controlled select that only follows a saved change). While saving, the
 * select shows the new status and rolls back if the change is refused.
 *
 * Below it (unit 1.6): "Change status with a note", which saves the new status
 * and a note as one timeline entry, and "Mark do not call", which asks first
 * and then sets the status and the sticky flag. Both are outlined buttons
 * like the rest of the site (unit 2.13), "Mark do not call" in red; they wrap
 * onto two lines on a narrow phone.
 */
export function LeadStatusControl({ lead, onChanged }: { lead: StatusLead; onChanged?: () => void }) {
  const { changeStatus, markDoNotCall } = useLeadActions();
  const id = useId();
  // The saved status from the action's reply, kept until the reloaded record
  // (same or newer version) arrives, so the select never flips back meanwhile.
  const [saved, setSaved] = useState<{ status: LeadStatus; version: number } | null>(null);
  const confirmed = saved && saved.version > lead.version ? saved.status : lead.status;
  const [status, setOptimisticStatus] = useOptimistic(confirmed);
  const [panel, setPanel] = useState<"none" | "note" | "dnc">("none");
  // The status the note form opens with: the one picked in the select (unit 3.7e), none from the button.
  const [preset, setPreset] = useState<LeadStatus | "">("");
  // Unit 3.7e: the select is disabled while the box it opened is up, so focus goes back to it when the box closes.
  const selectRef = useRef<HTMLSelectElement>(null);
  const refocusSelect = useRef(false);
  useEffect(() => {
    if (panel !== "none" || !refocusSelect.current) return;
    refocusSelect.current = false;
    selectRef.current?.focus();
  }, [panel]);

  /** Runs a status change with the optimistic select; resolves to whether it saved. */
  function run(to: LeadStatus, save: () => Promise<LeadSummary | null>): Promise<boolean> {
    return new Promise((resolve) => {
      startTransition(async () => {
        setOptimisticStatus(to);
        const updated = await save();
        if (updated) {
          startTransition(() => setSaved({ status: updated.status, version: updated.version }));
          onChanged?.();
        }
        resolve(Boolean(updated));
      });
    });
  }

  const current = { ...lead, status: confirmed };
  const canMarkDnc = Boolean(lead.canEditWork) && status !== "do_not_call";

  return (
    <>
      <label htmlFor={id} className="text-sm font-semibold">
        Status
      </label>
      <div className="mt-2 flex items-center gap-2">
        <StatusLamp status={status} className="size-3" />
        <select
          ref={selectRef}
          id={id}
          value={status}
          disabled={!lead.canEdit || panel !== "none"}
          onChange={(event) => {
            // Unit 3.7e (done rule follow-up.md 1b): the pick opens the note box with it chosen; nothing
            // is saved until Save there. Callback requested still asks for the agreed time there (rule 8),
            // Meeting booked for the meeting time (unit 3.7c, rule 10).
            const to = event.target.value as LeadStatus;
            // A pick made before the page hydrated can reach here after React has put the select back to
            // the saved status: that is no pick, so no box (the rep picks again).
            if (to === status) return;
            setPreset(to);
            refocusSelect.current = true;
            setPanel("note");
          }}
          className="min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base font-semibold disabled:opacity-60"
        >
          {PIPELINE_ORDER.map((s) => (
            <option key={s} value={s}>
              {STATUS_META[s].label}
            </option>
          ))}
        </select>
      </div>
      {!lead.canEdit ? (
        <p className="mt-2 text-sm text-copy">This lead belongs to another rep. Only they or an admin can change it.</p>
      ) : panel === "none" ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setPreset("");
              refocusSelect.current = false;
              setPanel("note");
            }}
            data-status-action="note"
            className={SECONDARY_BUTTON}
          >
            Change status with a note
          </button>
          {canMarkDnc ? (
            <button type="button" onClick={() => setPanel("dnc")} data-status-action="dnc" className={DANGER_BUTTON}>
              Mark do not call
            </button>
          ) : null}
        </div>
      ) : panel === "note" ? (
        <StatusWithNoteForm
          current={confirmed}
          preset={preset}
          lead={lead}
          onCancel={() => setPanel("none")}
          onSave={async (to, note, task, agreedTime) => {
            const ok = await run(to, () => changeStatus(current, to, { note, task, agreedTime }));
            if (ok) setPanel("none");
          }}
        />
      ) : (
        <DoNotCallConfirm
          name={lead.organizationName}
          onCancel={() => setPanel("none")}
          onConfirm={async (note) => {
            const ok = await run("do_not_call", () => markDoNotCall(current, note));
            if (ok) setPanel("none");
          }}
        />
      )}
    </>
  );
}

/**
 * The new status and a note, saved together: the timeline shows the note as
 * part of the status change, not as a separate note. Unit 3.7e (done rules
 * follow-up.md 1a and 1b): the note is optional; saving logs the outcome for
 * the follow-up either way, including an outcome logged again ("(again)").
 */
function StatusWithNoteForm({
  current,
  preset = "",
  lead,
  onSave,
  onCancel,
}: {
  current: LeadStatus;
  /** The status to start with: the one picked in the Status select (unit 3.7e), which gets the focus. */
  preset?: LeadStatus | "";
  lead: TaskRowLead;
  onSave: (to: LeadStatus, note: string, task?: TaskInput, agreedTime?: string) => Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  const [to, setTo] = useState<LeadStatus | "">(preset);
  // Opened from the Status select (now disabled behind it), the box takes the focus on its own status.
  const statusRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (preset) statusRef.current?.focus();
  }, [preset]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Unit 3.1a: "Also add a task", saved with the change in one request.
  const [task, setTask] = useState<TaskFormValues | null>(null);
  const [taskField, setTaskField] = useState<TaskField | null>(null);
  // Unit 3.7a-1: Callback requested carries the agreed time (Eastern, like the work fields' Agreed time);
  // unit 3.7c: Meeting booked carries the meeting time the same way.
  const [agreed, setAgreed] = useState("");
  const zone = useLeadZone({ mailingAddress: lead.mailingAddress ?? null, phone: lead.phone ?? null });
  const asksForTime = asksForAgreedTime(to);
  const isMeeting = to === "meeting_booked";
  // An outcome that matters to the follow-up may be logged again with the status it has ("No answer (again)").
  const choices = PIPELINE_ORDER.filter((s) => s !== current || REPEATABLE_OUTCOMES.has(s));
  const hint = to ? followUpHint(to) : null;

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!to) {
      setProblem("Choose the new status.");
      return;
    }
    if (asksForTime && !agreed.trim()) {
      setProblem(isMeeting ? "Enter the meeting time (US Eastern)." : "Enter the time you agreed to call back (US Eastern).");
      return;
    }
    if (task) {
      // Marking it do not call takes no Call back, Send info or Follow up task (the server refuses it too).
      const taskProblem = checkTaskValues(task, { doNotCall: Boolean(lead.doNotCall) || to === "do_not_call" });
      if (taskProblem) {
        setProblem(taskProblem.message);
        setTaskField(taskProblem.field);
        return;
      }
    }
    setProblem(null);
    setTaskField(null);
    setBusy(true);
    await onSave(to, note, task ? taskInputFromValues(task) : undefined, asksForTime ? agreed : undefined);
    setBusy(false);
  }

  return (
    <form onSubmit={onSubmit} aria-label="Change status with a note" className="mt-3 space-y-3" noValidate>
      {problem ? (
        <p role="alert" className="text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div>
        <label htmlFor={`${id}-status`} className="text-sm font-semibold">
          New status
        </label>
        <select
          ref={statusRef}
          id={`${id}-status`}
          value={to}
          onChange={(event) => setTo(event.target.value as LeadStatus | "")}
          className="mt-1 min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base"
        >
          <option value="">Choose a status</option>
          {choices.map((s) => (
            <option key={s} value={s}>
              {s === current ? `${STATUS_META[s].label} (again)` : STATUS_META[s].label}
            </option>
          ))}
        </select>
        {hint ? (
          <p className="mt-1 text-xs text-copy" data-follow-up-hint>
            {hint}
          </p>
        ) : null}
      </div>
      {asksForTime ? (
        <div>
          <label htmlFor={`${id}-agreed`} className="text-sm font-semibold">
            {isMeeting ? "Meeting time (ET)" : "Agreed time (ET)"}
          </label>
          <input
            id={`${id}-agreed`}
            type="datetime-local"
            step={60}
            value={agreed}
            onChange={(event) => setAgreed(event.target.value)}
            aria-describedby={`${id}-agreed-hint ${id}-agreed-preview`}
            className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
          <p id={`${id}-agreed-hint`} className="mt-1 text-xs text-copy">
            {isMeeting
              ? "When the meeting is; it's saved as the lead's agreed time. Enter it in US Eastern time (ET), wherever you are."
              : "When they asked us to call back. Enter it in US Eastern time (ET), wherever you are."}
          </p>
          <AgreedPreview id={`${id}-agreed-preview`} value={agreed} zone={zone} />
        </div>
      ) : null}
      <div>
        <label htmlFor={`${id}-note`} className="text-sm font-semibold">
          Note with the change (optional)
        </label>
        <textarea
          id={`${id}-note`}
          rows={3}
          maxLength={2000}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="What happened on the call?"
          className="mt-1 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy"
        />
      </div>
      <AlsoAddTask
        lead={taskRowLead(lead)}
        value={task}
        onChange={setTask}
        errorField={taskField}
        doNotCall={Boolean(lead.doNotCall)}
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? "Saving" : saveLabel(Boolean(note.trim()), Boolean(task))}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The box's Save button says what it saves: the status, and the note and the task when there are. */
function saveLabel(withNote: boolean, withTask: boolean): string {
  if (withNote && withTask) return "Save status, note and task";
  if (withNote) return "Save status and note";
  if (withTask) return "Save status and task";
  return "Save status";
}

/**
 * The confirmation before "Mark do not call": what it does, that it can't be
 * undone from here, and an optional reason saved with the change.
 */
function DoNotCallConfirm({
  name,
  onConfirm,
  onCancel,
}: {
  name: string;
  onConfirm: (note: string) => Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div role="group" aria-labelledby={`${id}-title`} className="mt-3 rounded-panel border border-stop bg-sheet p-3">
      <p id={`${id}-title`} className="font-bold break-words text-stop">
        Mark {name} do not call?
      </p>
      <p className="mt-1 text-sm leading-relaxed">
        The status becomes Do not call and the lead is flagged for good: the CRM won&apos;t call, text, email or export it to
        JustCall, even if its status changes later. Undo puts the status back but keeps the flag.
      </p>
      <label htmlFor={`${id}-note`} className="mt-3 block text-sm font-semibold">
        Reason (optional)
      </label>
      <textarea
        id={`${id}-note`}
        rows={2}
        maxLength={2000}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="e.g. Asked us not to call again"
        className="mt-1 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy"
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onConfirm(note);
            setBusy(false);
          }}
          className="min-h-11 rounded-chip bg-stop px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? "Marking" : "Mark do not call"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </div>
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
}: {
  entries: TimelineEntry[];
  headingId: string;
  /** Unit 3.1a: something to offer under an entry ("Call back" on a JustCall row). */
  entryAction?: (entry: TimelineEntry) => React.ReactNode;
}) {
  return (
    <>
      <h3 id={headingId} className="text-sm font-semibold text-copy">
        Timeline
      </h3>
      {entries.length === 0 ? (
        <p className="mt-2 text-sm text-copy">Nothing has happened yet.</p>
      ) : (
        <ol aria-label="Timeline" className="mt-3 space-y-0">
          {entries.map((entry) => (
            <TimelineItem key={entry.id} entry={entry} action={entryAction?.(entry)} />
          ))}
        </ol>
      )}
    </>
  );
}

/**
 * Unit 3.1a: a task row's headline. The note's first line names the task
 * ("Call back (due Dec 24, 2026 at 11:00 AM PKT)"); any further lines are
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
  } else if (entry.kind === "dne_cleared") {
    what = `${who} cleared do not email`;
  } else if (entry.kind === "note") {
    what = `${who} added a note`;
  } else if (entry.kind === "assignment") {
    what = `${who}: ${entry.note ?? "changed the rep"}`;
  } else if (entry.kind === "edit" && parsePromotedEmailNote(entry.note)) {
    // Unit 2.13: "Use as working email".
    what = `Working email set from the published candidate by ${who}: ${parsePromotedEmailNote(entry.note)}`;
  } else if (entry.kind === "edit") {
    what = `${who}: ${entry.note ?? "edited the details"}`;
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
