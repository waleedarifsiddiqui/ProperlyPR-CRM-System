"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import type { TeamMember } from "@/lib/lead-types";
import type { MeetingView, PendingSlotView } from "@/lib/meetings";
import { easternDate, formatEasternDay } from "@/lib/time";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import { MeetingCard } from "./lead-meetings";
import { PendingSlotCard } from "./pending-slot";

/**
 * The Meetings page's list (unit 5.6; docs/done/meetings.md 4): two tabs,
 * Upcoming and Past, in the URL (`?tab=past`); admins can narrow it to the
 * meetings one person booked (`?organizer=<id>`; since unit 3.19a every
 * meeting is on the company calendar, and `organizer` is who booked it).
 * Meetings are grouped by their US Eastern day
 * (as Today is); each shows US Eastern and the lead's time, the Meet link, and what
 * can be done with it (Reschedule, Cancel, Log outcome, the question for a
 * meeting cancelled in Google Calendar).
 */

export type MeetingsTab = "upcoming" | "past";

function href(tab: MeetingsTab, organizer: string | null): string {
  const params = new URLSearchParams();
  if (tab === "past") params.set("tab", "past");
  if (organizer) params.set("organizer", organizer);
  const q = params.toString();
  return `/meetings${q ? `?${q}` : ""}`;
}

export function MeetingsTabs({ tab, organizer }: { tab: MeetingsTab; organizer: string | null }) {
  const base = "inline-flex min-h-10 items-center rounded-chip px-3 text-sm font-semibold";
  return (
    <nav aria-label="Meetings" className="mt-5 inline-flex max-w-full flex-wrap gap-1 rounded-chip border border-ruling bg-sheet p-0.5">
      {(["upcoming", "past"] as const).map((t) => (
        <Link
          key={t}
          href={href(t, organizer)}
          aria-current={tab === t ? "page" : undefined}
          data-meetings-tab={t}
          className={`${base} ${tab === t ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
        >
          {t === "upcoming" ? "Upcoming" : "Past"}
        </Link>
      ))}
    </nav>
  );
}

/** Admins: whose meetings. */
export function OrganizerFilter({ tab, organizer, team }: { tab: MeetingsTab; organizer: string | null; team: TeamMember[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <label className="mt-5 inline-flex max-w-full flex-wrap items-center gap-2 text-sm font-semibold" data-tour="meetings-organizer">
      Booked by
      <select
        value={organizer ?? ""}
        disabled={pending}
        onChange={(e) => start(() => router.push(href(tab, e.target.value || null)))}
        className="min-h-10 max-w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-sm font-normal"
        data-organizer-filter
      >
        <option value="">Everyone</option>
        {team.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function MeetingsList({
  meetings,
  pending = [],
  tab,
  admin,
}: {
  meetings: MeetingView[];
  /** Run 3 (R04): agreed slots waiting for their invite, and missed invitations (Upcoming only). */
  pending?: PendingSlotView[];
  tab: MeetingsTab;
  admin: boolean;
}) {
  // Run 4, R10: the meetings' leads in the order shown (questions first), each once, for the slide-over's Previous and Next.
  const shown = tab === "upcoming" ? [...meetings.filter((m) => m.cancelQuestionOpen), ...meetings.filter((m) => !m.cancelQuestionOpen)] : meetings;
  useRegisterLeadSequence([...new Set([...pending.map((p) => p.leadId), ...shown.map((m) => m.leadId)])]);
  const pendingSection = pending.length ? (
    <section aria-labelledby="meetings-pending" className="rounded-panel bg-sheet px-4 py-2 sm:px-5" data-meetings-pending>
      <h2 id="meetings-pending" className="pt-2 text-base font-bold">
        Agreed, waiting for the invite ({pending.length})
      </h2>
      <p className="text-sm text-copy">
        Meeting times agreed with a lead that aren&apos;t on the company calendar yet. Each is pending until its invite is sent; a time
        that passed without one is a missed invitation to verify or reschedule.
      </p>
      <ol className="divide-y divide-ruling">
        {pending.map((p) => (
          <li key={p.leadId}>
            <PendingSlotCard slot={p} showLead />
          </li>
        ))}
      </ol>
    </section>
  ) : null;
  if (meetings.length === 0) {
    if (pendingSection) {
      return (
        <div className="mt-5 space-y-5" data-meetings-list={tab} data-tour="meetings-list">
          {pendingSection}
          <p className="max-w-[65ch] text-[0.9375rem] text-copy" data-meetings-empty>
            No confirmed meetings coming up.
          </p>
        </div>
      );
    }
    return (
      <div className="mt-5 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6" data-meetings-empty data-tour="meetings-list">
        <p className="text-base font-semibold">{tab === "upcoming" ? "No meetings coming up" : "No past meetings yet"}</p>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          {tab === "upcoming"
            ? `Book a meeting from a lead's record with “Book a meeting”: it goes on the company calendar${admin ? "" : ", and shows here for you"}.`
            : "Meetings show here once their time has passed or they are cancelled."}
        </p>
      </div>
    );
  }
  const questions = tab === "upcoming" ? meetings.filter((m) => m.cancelQuestionOpen) : [];
  const rest = tab === "upcoming" ? meetings.filter((m) => !m.cancelQuestionOpen) : meetings;
  const groups: { day: string; items: MeetingView[] }[] = [];
  for (const m of rest) {
    const day = easternDate(new Date(m.startsAt));
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.items.push(m);
    else groups.push({ day, items: [m] });
  }
  return (
    <div className="mt-5 space-y-5" data-meetings-list={tab} data-tour="meetings-list">
      {pendingSection}
      {questions.length ? (
        <section aria-labelledby="meetings-questions" className="rounded-panel bg-sheet px-4 py-2 sm:px-5">
          <h2 id="meetings-questions" className="pt-2 text-base font-bold">
            Cancelled in Google Calendar: say what to log
          </h2>
          <ol className="divide-y divide-ruling">
            {questions.map((m) => (
              <li key={m.id}>
                <MeetingCard meeting={m} showLead />
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {groups.map((g) => (
        <section key={g.day} aria-label={formatEasternDay(`${g.day}T17:00:00Z`)} className="rounded-panel bg-sheet px-4 py-2 sm:px-5">
          <h2 className="pt-2 text-base font-bold">
            {formatEasternDay(`${g.day}T17:00:00Z`)} <span className="text-sm font-normal text-copy">(US Eastern day)</span>
          </h2>
          <ol className="divide-y divide-ruling">
            {g.items.map((m) => (
              <li key={m.id}>
                {/* The card itself says who booked it (unit 3.19a), for everyone. */}
                <MeetingCard meeting={m} showLead />
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
