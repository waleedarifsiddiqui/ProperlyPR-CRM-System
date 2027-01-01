"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState, useTransition } from "react";
import { bookingSlotsAction, bookMeetingAction, rescheduleMeetingAction } from "@/app/actions/meetings";
import { useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { zoneLabel } from "@/lib/lead-zone";
import {
  DEFAULT_MEETING_DURATION,
  MAX_GUESTS,
  MEETING_DURATIONS,
  parseGuests,
  sameAsEastern,
  type BookingSlots,
  type LeadMeetingsView,
  type MeetingView,
} from "@/lib/meetings";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import { EASTERN, formatDayIn, formatTimeIn, formatWeekdayIn, zoneInstant } from "@/lib/time";
import { CancelledQuestion, CancelMeetingForm, MeetingState, MeetingWhen, OutcomeForm } from "./meeting-parts";
import { PendingSlotCard } from "./pending-slot";

/**
 * The record's Meetings section (unit 5.6; docs/done/meetings.md 2–4; since
 * unit 3.19a on the company meetings calendar, docs/done/company-calendar.md
 * 1 and 3): "Book a meeting" opens the booking panel (the company calendar's
 * free slots, each in US Eastern and the lead's time; extra guests), and every
 * meeting of the lead with its Google Meet link, who booked it and what can
 * be done with it: Reschedule and Cancel for the lead's rep or an admin, the
 * outcome once it has started, and the question when it was cancelled in
 * Google Calendar. A meeting booked before 3.19a on a rep's own calendar is
 * marked "No longer synced" (rule 4). The server checks everything again.
 */

type MeetingsLead = {
  id: string;
  workingEmail: string | null;
  meetings: LeadMeetingsView;
};

const CALENDAR_TEXT: Record<Exclude<LeadMeetingsView["calendar"], "connected">, string> = {
  not_connected: "Meetings can't be booked yet: the company meetings calendar isn't connected. An admin connects it on Settings.",
  reconnect: "Meetings can't be booked right now: Google no longer lets the CRM use the company meetings calendar. An admin connects it again on Settings.",
  not_configured: "Google isn't set up on this server, so meetings can't be booked from the CRM. Ask an admin.",
};

export function LeadMeetings({ lead, heading }: { lead: MeetingsLead; heading: React.ReactNode }) {
  const view = lead.meetings;
  const [booking, setBooking] = useState(false);
  const canBook = view.bookBlock === null && view.calendar === "connected";
  return (
    <div data-lead-meetings>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {heading}
        {canBook && !booking ? (
          <button
            type="button"
            onClick={() => setBooking(true)}
            data-book-meeting
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
          >
            Book a meeting
          </button>
        ) : null}
      </div>
      {!booking && view.calendar !== "connected" ? (
        <p className="mt-1 text-sm text-copy" data-calendar-needed={view.calendar}>
          {CALENDAR_TEXT[view.calendar]}{" "}
          {view.calendar !== "not_configured" && view.viewerIsAdmin ? (
            <Link href="/settings" className="font-semibold text-carbon underline underline-offset-2">
              Go to Settings
            </Link>
          ) : null}
        </p>
      ) : null}
      {!booking && view.calendar === "connected" && view.bookBlock ? (
        <p className="mt-1 text-sm text-copy" data-book-block>
          {view.bookBlock}
        </p>
      ) : null}
      {booking ? <BookingPanel leadId={lead.id} leadEmail={lead.workingEmail} onClose={() => setBooking(false)} /> : null}
      {/* Run 3 (R04): the agreed time still waiting for its invite (pending), or whose invite was missed. */}
      {view.pending ? (
        <div className="mt-2 border-t border-ruling" data-lead-pending-slot>
          <PendingSlotCard slot={view.pending} />
        </div>
      ) : null}
      {view.meetings.length === 0 ? (
        view.pending ? null : (
        <p className="mt-2 text-sm text-copy">No meetings yet.</p>
        )
      ) : (
        <ol aria-label="Meetings" className="mt-2 divide-y divide-ruling border-y border-ruling">
          {view.meetings.map((meeting) => (
            <li key={meeting.id}>
              <MeetingCard meeting={meeting} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function MeetingCard({ meeting, showLead = false }: { meeting: MeetingView; showLead?: boolean }) {
  const [mode, setMode] = useState<"idle" | "reschedule" | "cancel" | "outcome">("idle");
  const { openLead } = useWorkspace();
  const over = meeting.status === "scheduled" && meeting.canLogOutcome;
  return (
    <article
      className="py-3"
      data-meeting={meeting.id}
      data-meeting-status={meeting.status}
      data-lead-row={showLead ? meeting.leadId : undefined}
    >
      {showLead ? (
        <p className="text-[0.9375rem] font-semibold wrap-break-word">
          {/* Run 4, R10: a lead in a list opens in the slide-over only, not the full record. */}
          <button
            type="button"
            onClick={() => openLead(meeting.leadId)}
            data-meeting-lead
            className="text-left font-semibold underline-offset-2 hover:underline"
          >
            {meeting.organizationName}
          </button>
          {meeting.personName ? <span className="font-normal text-copy">, {meeting.personName}</span> : null}
        </p>
      ) : null}
      <MeetingWhen meeting={meeting} className={meeting.status === "cancelled" ? "line-through decoration-1" : ""} />
      <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <MeetingState meeting={meeting} />
        {meeting.status === "scheduled" && meeting.meetLink ? (
          <a href={meeting.meetLink} target="_blank" rel="noreferrer" className="text-sm font-semibold break-all underline underline-offset-2" data-meet-link>
            Join Google Meet
          </a>
        ) : null}
      </p>
      <p className="mt-1 text-sm wrap-break-word text-copy" data-meeting-calendar={meeting.noLongerSynced ? "not-synced" : "company"}>
        Booked by {meeting.organizerName}.{" "}
        {meeting.noLongerSynced ? (
          <>
            <span className="font-semibold text-stop" data-meeting-not-synced>
              No longer synced:
            </span>{" "}
            it is on {meeting.calendarEmail}&apos;s Google Calendar, which the CRM no longer reads or changes.
          </>
        ) : (
          <>On the company calendar ({meeting.calendarEmail}).</>
        )}{" "}
        Guests: {[meeting.leadEmail, ...meeting.guests].join(", ")}.
      </p>
      <CancelledQuestion meeting={meeting} />
      {mode === "idle" && (meeting.canChange || over) ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {meeting.canChange ? (
            <>
              {!meeting.noLongerSynced ? (
                <button type="button" onClick={() => setMode("reschedule")} className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy">
                  Reschedule
                </button>
              ) : null}
              <button type="button" onClick={() => setMode("cancel")} className="min-h-10 rounded-chip border border-stop px-3 text-sm font-semibold text-stop hover:bg-stop-wash">
                Cancel meeting
              </button>
            </>
          ) : null}
          {over ? (
            <button type="button" onClick={() => setMode("outcome")} className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy">
              {meeting.outcome ? "Change outcome" : "Log outcome"}
            </button>
          ) : null}
        </div>
      ) : null}
      {mode === "reschedule" ? (
        <BookingPanel leadId={meeting.leadId} leadEmail={meeting.leadEmail} reschedule={meeting} onClose={() => setMode("idle")} />
      ) : null}
      {mode === "cancel" ? <CancelMeetingForm meeting={meeting} onDone={() => setMode("idle")} /> : null}
      {mode === "outcome" ? <OutcomeForm meeting={meeting} onDone={() => setMode("idle")} /> : null}
    </article>
  );
}

/** The booking panel: book (with length and guests) or move one meeting (its own length and guests). */
function BookingPanel({
  leadId,
  leadEmail,
  reschedule = null,
  onClose,
}: {
  leadId: string;
  leadEmail: string | null;
  reschedule?: MeetingView | null;
  onClose: () => void;
}) {
  const [duration, setDuration] = useState<number>(DEFAULT_MEETING_DURATION);
  const [slots, setSlots] = useState<BookingSlots | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const pickedRef = useRef<string | null>(null);
  const pick = useCallback((start: string | null) => {
    pickedRef.current = start;
    setPicked(start);
  }, []);
  const [guests, setGuests] = useState<string[]>([]);
  const [guestText, setGuestText] = useState("");
  const [guestError, setGuestError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  const [saving, startSaving] = useTransition();
  const toast = useToast();
  const id = useId();

  const load = useCallback(
    (minutes: number) => {
      startLoading(async () => {
        const result = await bookingSlotsAction(leadId, { durationMinutes: minutes, meetingId: reschedule?.id ?? null }).catch(() => ({
          ok: false as const,
          error: "The company calendar's free times couldn't be read. Check your connection and try again.",
        }));
        if (!result.ok) {
          setError(result.error);
          setSlots(null);
          return;
        }
        setError(null);
        setSlots(result.data);
        // A time already picked stays picked while it is still free (a second read may finish after the pick).
        const prev = pickedRef.current;
        const kept = prev ? result.data.days.findIndex((d) => d.slots.some((s) => s.start === prev)) : -1;
        const first = result.data.days.findIndex((d) => d.slots.length > 0);
        pick(kept !== -1 ? prev : null);
        setDay(kept !== -1 ? kept : first === -1 ? 0 : first);
      });
    },
    [leadId, reschedule, pick],
  );

  useEffect(() => {
    load(DEFAULT_MEETING_DURATION);
  }, [load]);

  const addGuests = (text: string) => {
    const parsed = parseGuests([...guests, ...text.split(/[\s,;]+/)], { leadEmail, organizerEmail: slots?.organizerEmail });
    if (!parsed.ok) {
      setGuestError(parsed.error);
      return;
    }
    setGuestError(null);
    setGuests(parsed.guests);
    setGuestText("");
  };

  const zone = slots?.zone ?? "America/New_York";
  const label = (iso: string) => (slots?.zoneKnown ? zoneLabel(zone, iso) : "ET");
  // The lead's time beside the Eastern one, when it says something Eastern doesn't (unit 3.15).
  const forLead = (iso: string) => (slots?.zoneKnown && !sameAsEastern(iso, zone) ? `${formatTimeIn(iso, zone)} ${label(iso)}` : null);
  const current = slots?.days[day] ?? null;

  const confirm = () => {
    if (!picked || !slots) return;
    // An address typed but not yet added with Add or Enter is a guest too.
    let invited = guests;
    if (!reschedule && guestText.trim()) {
      const parsed = parseGuests([...guests, ...guestText.split(/[\s,;]+/)], { leadEmail, organizerEmail: slots.organizerEmail });
      if (!parsed.ok) {
        setGuestError(parsed.error);
        return;
      }
      invited = parsed.guests;
      setGuests(parsed.guests);
      setGuestText("");
      setGuestError(null);
    }
    startSaving(async () => {
      const failed = { ok: false as const, error: reschedule ? "The meeting wasn't moved. Check your connection and try again." : "The meeting wasn't booked. Check your connection and try again." };
      const result = reschedule
        ? await rescheduleMeetingAction(reschedule.id, picked).catch(() => failed)
        : await bookMeetingAction(leadId, { start: picked, durationMinutes: duration, guests: invited }).catch(() => failed);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        // The time may have been taken meanwhile: show what is free now.
        load(reschedule ? DEFAULT_MEETING_DURATION : duration);
        return;
      }
      toast({
        message: reschedule
          ? "Meeting moved. Google Calendar told the guests."
          : `Meeting booked. Google Calendar sent the invite with a Meet link; the lead is now Meeting booked.`,
      });
      onClose();
    });
  };

  return (
    <section
      aria-label={reschedule ? "Move this meeting" : "Book a meeting"}
      className="mt-3 rounded-panel border border-ruling bg-sheet p-3 sm:p-4"
      data-booking-panel={reschedule ? "reschedule" : "book"}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-base font-bold">{reschedule ? "Move to another time" : "Book a meeting"}</h3>
          <p className="text-sm text-copy">
            Free times on the company calendar{slots ? ` (${slots.organizerEmail})` : ""}, 9 AM to 5 PM in the lead&apos;s time
            {slots && !slots.zoneKnown ? " (the lead's zone isn't known, so US Eastern)" : ""}. Each shows US Eastern time (ET)
            {slots?.zoneKnown ? ", with the lead's time under it when it differs" : ""}.
          </p>
        </div>
        <button type="button" onClick={onClose} disabled={saving} className="min-h-10 rounded-chip px-3 text-sm font-semibold hover:bg-wash">
          Close
        </button>
      </div>

      {!reschedule ? (
        <label className="mt-3 flex flex-wrap items-center gap-2 text-sm font-semibold">
          Length
          <select
            value={duration}
            onChange={(e) => {
              const minutes = Number(e.target.value);
              setDuration(minutes);
              load(minutes);
            }}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-2 text-sm font-normal"
          >
            {MEETING_DURATIONS.map((m) => (
              <option key={m} value={m}>
                {m} minutes
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 rounded-chip bg-stop-wash px-3 py-2 text-sm wrap-break-word" data-booking-error>
          {error}
        </p>
      ) : null}
      {loading && !slots ? <p className="mt-3 text-sm text-copy">Reading the company calendar…</p> : null}

      {slots ? (
        <>
          <div role="tablist" aria-label="Day" className="mt-3 flex flex-wrap gap-1.5">
            {slots.days.map((d, i) => {
              const noon = zoneInstant(zone, d.date, 12, 0).toISOString();
              return (
                <button
                  key={d.date}
                  type="button"
                  role="tab"
                  aria-selected={i === day}
                  disabled={d.slots.length === 0}
                  onClick={() => {
                    setDay(i);
                    pick(null);
                  }}
                  data-booking-day={d.date}
                  className={`min-h-11 min-w-[4.75rem] rounded-chip border px-2 py-1 text-left text-sm leading-tight disabled:opacity-40 ${
                    i === day ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet hover:border-copy"
                  }`}
                >
                  <span className="block font-semibold">
                    {formatWeekdayIn(noon, zone)} {formatDayIn(noon, zone)}
                  </span>
                  <span className={`block text-xs ${i === day ? "text-sheet" : "text-copy"}`}>
                    {d.slots.length === 0 ? "No free time" : `${d.slots.length} free`}
                  </span>
                </button>
              );
            })}
          </div>
          {current && current.slots.length > 0 ? (
            <div role="radiogroup" aria-label="Free times" className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-4">
              {current.slots.map((slot) => (
                <button
                  key={slot.start}
                  type="button"
                  role="radio"
                  aria-checked={picked === slot.start}
                  onClick={() => pick(slot.start)}
                  data-slot={slot.start}
                  className={`min-h-12 rounded-chip border px-2 py-1.5 text-left leading-tight ${
                    picked === slot.start ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-pad hover:border-copy"
                  }`}
                >
                  <span className="block text-[0.9375rem] font-semibold tabular-nums" data-zone-time="et">
                    {formatTimeIn(slot.start, EASTERN)} ET
                  </span>
                  <span className={`block text-xs tabular-nums ${picked === slot.start ? "text-sheet" : "text-copy"}`} data-zone-time="lead">
                    {forLead(slot.start) ?? "\u00a0"}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="mt-3 text-sm text-copy" data-no-slots>
              {slots.days.every((d) => d.slots.length === 0)
                ? "The company calendar has no free time in the lead's working hours over the next two weeks."
                : "No free time that day. Pick another day."}
            </p>
          )}
        </>
      ) : null}

      {!reschedule ? (
        <div className="mt-4">
          <label htmlFor={`${id}-guests`} className="text-sm font-semibold">
            Other guests (optional)
          </label>
          <p className="text-xs text-copy">
            The lead ({leadEmail ?? "no email"}) is invited, by the company calendar{slots ? ` (${slots.organizerEmail})` : ""} as organizer. You
            aren&apos;t added; the meeting shows on your Today and Meetings. Add anyone else, up to {MAX_GUESTS}.
          </p>
          {guests.length ? (
            <ul aria-label="Guests" className="mt-1.5 flex flex-wrap gap-1.5">
              {guests.map((g) => (
                <li key={g} className="inline-flex max-w-full items-center gap-1 rounded-chip bg-wash py-0.5 pr-0.5 pl-2 text-sm">
                  <span className="min-w-0 break-all">{g}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${g}`}
                    onClick={() => setGuests(guests.filter((x) => x !== g))}
                    className="min-h-8 min-w-8 rounded-chip font-bold hover:bg-ruling"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="mt-1.5 flex flex-wrap gap-2">
            <input
              id={`${id}-guests`}
              type="email"
              value={guestText}
              onChange={(e) => setGuestText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (guestText.trim()) addGuests(guestText);
                }
              }}
              placeholder="name@example.com"
              className="min-h-11 min-w-0 flex-1 basis-48 rounded-chip border border-ruling bg-sheet px-3 text-[0.9375rem]"
            />
            <button
              type="button"
              onClick={() => guestText.trim() && addGuests(guestText)}
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
            >
              Add
            </button>
            {/* Hunza is the organizer when the company calendar is his, so he is only offered as a guest otherwise. */}
            {slots && slots.organizerEmail !== SHARED_SENDER_EMAIL && !guests.includes(SHARED_SENDER_EMAIL) ? (
              <button
                type="button"
                onClick={() => addGuests(SHARED_SENDER_EMAIL)}
                data-add-hunza
                className="min-h-11 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
              >
                Add Hunza
              </button>
            ) : null}
          </div>
          {guestError ? (
            <p role="alert" className="mt-1 text-sm text-stop">
              {guestError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-ruling pt-3">
        <button
          type="button"
          onClick={confirm}
          disabled={!picked || saving}
          data-confirm-booking
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
        >
          {saving ? (reschedule ? "Moving…" : "Booking…") : reschedule ? "Move meeting" : "Book meeting"}
        </button>
        <p className="min-w-0 flex-1 basis-56 text-sm text-copy" aria-live="polite">
          {picked
            ? `${formatWeekdayIn(picked, EASTERN)} ${formatDayIn(picked, EASTERN)}, ${formatTimeIn(picked, EASTERN)} ET${forLead(picked) ? ` (${forLead(picked)} for the lead)` : ""}. Google Calendar sends the invite${reschedule ? " update" : ", with a Meet link"}.`
            : "Pick a time."}
        </p>
      </div>
    </section>
  );
}
