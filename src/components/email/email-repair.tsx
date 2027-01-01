"use client";

import { startTransition, useId, useState } from "react";
import { sendMeetingInviteAction } from "@/app/actions/meetings";
import { addWorkingEmailAction, promoteEmailCandidateAction } from "@/app/actions/organizations";
import type { LeadSummary } from "@/lib/lead-types";
import { DEFAULT_MEETING_DURATION, MEETING_DURATIONS } from "@/lib/meetings";
import { formatEasternMoment } from "@/lib/time";
import { useLocalChanges } from "@/components/workspace/live";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * Run 3: the repairs a blocked email or invitation needs, in one place, so
 * every screen offers the same ones (done rules sales-small-fixes.md 2,
 * second-walkthrough-runs.md R04 and R05).
 *
 * - `AddEmailButton`: "Add email" wherever the Email button is hidden for
 *   lack of an address (`EmailButton` shows it instead). With a published
 *   address it reads "Confirm this address" and opens pre-filled with it: the
 *   published address is used only when the rep confirms it (it goes through
 *   "Use as working email", `promoteEmailCandidateAction`); a typed address
 *   is saved with `addWorkingEmailAction`. Both run Edit's checks on the
 *   server (an unsubscribed address is refused).
 * - `PrepareInviteButton`: the meeting invitation's one action. It opens the
 *   invite (the agreed time in US Eastern, the lead's address, the company
 *   calendar with Hunza as host, the length) and "Send invite" asks the
 *   server (`sendMeetingInviteAction`), which rechecks the contact stop, the
 *   address and the start time (at or after the start nothing is sent).
 *   With no working email it is "Add email" first; once the meeting has
 *   started it says so and offers nothing to send.
 *
 * Both are dialogs (`Modal`), so they work the same in a list row, the bell,
 * the slide-over and on a phone.
 */

export type RepairLead = Pick<LeadSummary, "id" | "organizationName" | "workingEmail"> &
  Partial<Pick<LeadSummary, "publishedEmailCandidate" | "emailAllowed">> & { canEdit?: boolean };

const DIALOG_CLASS = "m-auto w-[min(30rem,calc(100vw-2rem))] max-w-none rounded-panel bg-sheet p-0 text-carbon";
const PRIMARY =
  "inline-flex min-h-11 items-center justify-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-60";
const SECONDARY =
  "inline-flex min-h-11 items-center justify-center rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60";
const OPEN_BUTTON = "inline-flex min-h-10 items-center gap-2 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash";

/** "Add email" / "Confirm this address": opens the address form. */
export function AddEmailButton({ lead, className = "" }: { lead: RepairLead; className?: string }) {
  const [open, setOpen] = useState(false);
  if (lead.canEdit === false || lead.workingEmail?.trim()) return null;
  const candidate = lead.publishedEmailCandidate?.trim() || null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-add-email={lead.id}
        data-add-email-kind={candidate ? "confirm" : "add"}
        className={`${OPEN_BUTTON} ${className}`}
      >
        {candidate ? "Confirm this address" : "Add email"}
      </button>
      {open ? <AddEmailDialog lead={lead} candidate={candidate} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function AddEmailDialog({ lead, candidate, onClose }: { lead: RepairLead; candidate: string | null; onClose: () => void }) {
  const id = useId();
  const toast = useToast();
  const local = useLocalChanges();
  const [value, setValue] = useState(candidate ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const confirming = Boolean(candidate) && value.trim().toLowerCase() === candidate!.toLowerCase();

  function save(form: HTMLFormElement) {
    const email = value.trim();
    if (!email) {
      setProblem("Type the email address.");
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      local.begin(lead.id);
      let result: Awaited<ReturnType<typeof addWorkingEmailAction>>;
      try {
        // The published address only when the rep confirms it as it is; any other address is the rep's own.
        result = confirming ? await promoteEmailCandidateAction(lead.id, candidate!) : await addWorkingEmailAction(lead.id, email);
      } catch {
        result = { ok: false, error: "The working email wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      local.apply(result.data.lead);
      toast({ message: `${result.data.email} is now ${lead.organizationName}'s working email.`, tone: "done" });
      closeDialogOf(form);
    });
  }

  return (
    <Modal label={candidate ? "Confirm this address" : "Add email"} onClose={onClose} className={DIALOG_CLASS} initialFocus={`#${CSS.escape(`${id}-email`)}`}>
      <form
        className="p-5"
        data-add-email-form
        onSubmit={(event) => {
          event.preventDefault();
          save(event.currentTarget);
        }}
      >
        <h2 className="text-lg font-bold wrap-break-word">{candidate ? "Confirm this address" : "Add email"}</h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy wrap-break-word">
          {candidate
            ? `${lead.organizationName} has a published address that nobody has confirmed. Check it with them; it is used only once you confirm it. Or type the address they gave you.`
            : lead.emailAllowed === "no"
              ? `${lead.organizationName} has no working email. Add the address they gave you: it becomes the working email.`
              : `${lead.organizationName} has no working email. Add the address they gave you: it becomes the working email, and the email or invite can go.`}
        </p>
        {/* Unit 8.3 (rep-workflow-fixes.md 3): adding an address never grants permission. */}
        {lead.emailAllowed === "no" ? (
          <p className="mt-1 text-[0.9375rem] leading-relaxed font-semibold wrap-break-word text-stop" data-add-email-permission>
            Email allowed stays No: nothing is sent to this address until the lead&apos;s rep or an admin changes it, and only if the contact
            agreed.
          </p>
        ) : null}
        <label htmlFor={`${id}-email`} className="mt-4 block text-sm font-semibold">
          Email address
        </label>
        <input
          id={`${id}-email`}
          type="email"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
          placeholder="name@example.org"
          className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy"
          data-add-email-input
        />
        {candidate ? (
          <p className="mt-1 text-xs text-copy" data-add-email-source>
            {confirming ? "The published address, as published." : `Not the published address (${candidate}).`}
          </p>
        ) : null}
        {problem ? (
          <p role="alert" className="mt-2 text-sm font-semibold wrap-break-word text-stop">
            {problem}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className={PRIMARY} data-add-email-save>
            {busy ? "Saving…" : confirming ? "Confirm and use it" : "Save email"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Prepare invite (R05): the invitation promise's one action. `meetingAt`:
 * the agreed meeting time (ISO); `now`, the clock the row shows by.
 */
export function PrepareInviteButton({
  lead,
  meetingAt,
  now,
  className = "",
}: {
  lead: RepairLead;
  meetingAt: string | null;
  now?: Date;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (lead.canEdit === false) return null;
  // R04: at or after the start the stale invite can't go (the server refuses it too); the row offers Verify or Reschedule.
  if (meetingAt && now && new Date(meetingAt).getTime() <= now.getTime()) {
    return (
      <p className="text-sm font-semibold text-stop" data-invite-started>
        The meeting has started: no invite can go now. Verify how it went, or reschedule.
      </p>
    );
  }
  if (!lead.workingEmail?.trim()) return <AddEmailButton lead={lead} className={className} />;
  // Meeting booked was logged without a time (the board's Move to, a JustCall disposition): nothing to invite to yet.
  if (!meetingAt) {
    return (
      <p className="text-sm font-semibold wrap-break-word" data-invite-no-time>
        No meeting time saved yet: set the lead&apos;s Agreed time (ET) to the meeting time, or log Meeting booked with the date and time; then the invite can go.
      </p>
    );
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} data-prepare-invite={lead.id} className={`${OPEN_BUTTON} ${className}`}>
        Prepare invite
      </button>
      {open ? <InviteDialog lead={lead} meetingAt={meetingAt} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function InviteDialog({ lead, meetingAt, onClose }: { lead: RepairLead; meetingAt: string | null; onClose: () => void }) {
  const id = useId();
  const toast = useToast();
  const [duration, setDuration] = useState<number>(DEFAULT_MEETING_DURATION);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function send(form: HTMLFormElement) {
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof sendMeetingInviteAction>>;
      try {
        result = await sendMeetingInviteAction(lead.id, { durationMinutes: duration });
      } catch {
        result = { ok: false, error: "The invite wasn't sent. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      const when = formatEasternMoment(result.data.meeting.startsAt);
      toast({
        message: result.data.already
          ? `The meeting on ${when} is on the company calendar already; the invite step is done.`
          : `Invite sent from the company calendar to ${result.data.meeting.leadEmail} for ${when}.`,
        tone: "done",
      });
      closeDialogOf(form);
    });
  }

  return (
    <Modal label="Prepare invite" onClose={onClose} className={DIALOG_CLASS} initialFocus={`#${CSS.escape(`${id}-send`)}`}>
      <form
        className="p-5"
        data-invite-form
        onSubmit={(event) => {
          event.preventDefault();
          send(event.currentTarget);
        }}
      >
        <h2 className="text-lg font-bold wrap-break-word">Invite {lead.organizationName}</h2>
        <dl className="mt-3 space-y-2 text-[0.9375rem]">
          <div>
            <dt className="text-sm text-copy">Meeting (the time agreed)</dt>
            <dd className="font-semibold" data-invite-when>
              {meetingAt ? formatEasternMoment(meetingAt) : "No agreed time saved"}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-copy">Invite goes to</dt>
            <dd className="font-semibold break-all">{lead.workingEmail}</dd>
          </div>
          <div>
            <dt className="text-sm text-copy">Calendar</dt>
            <dd>The company meetings calendar: Hunza is the host. Google Calendar sends the invite with a Google Meet link.</dd>
          </div>
        </dl>
        <label htmlFor={`${id}-duration`} className="mt-3 block text-sm font-semibold">
          Length
        </label>
        <select
          id={`${id}-duration`}
          value={duration}
          onChange={(e) => setDuration(Number(e.target.value))}
          className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
        >
          {MEETING_DURATIONS.map((m) => (
            <option key={m} value={m}>
              {m} minutes
            </option>
          ))}
        </select>
        {problem ? (
          <p role="alert" className="mt-2 text-sm font-semibold wrap-break-word text-stop" data-invite-problem>
            {problem}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
            Cancel
          </button>
          <button id={`${id}-send`} type="submit" disabled={busy || !meetingAt} className={PRIMARY} data-invite-send>
            {busy ? "Sending…" : "Send invite"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
