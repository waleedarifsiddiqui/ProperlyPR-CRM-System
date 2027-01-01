"use client";

import Link from "next/link";
import type { MeetingView } from "@/lib/meetings";
import { MeetingCard } from "./lead-meetings";

/**
 * Today's "Your meetings" (unit 5.6; docs/done/meetings.md 4): the meetings
 * the person booked, or of leads assigned to them (unit 3.19a: the meeting is
 * on the company calendar and the rep isn't on the invite, so this is where
 * they see it), that start on today's US Eastern day, each in the lead's
 * time and US Eastern with its Meet link, and any of those cancelled in Google
 * Calendar that still need an answer. Refreshes with the page.
 */
export function TodayMeetings({ meetings, scope = "mine" }: { meetings: MeetingView[]; scope?: "mine" | "everyone" }) {
  return (
    <section aria-labelledby="today-meetings-title" className="mt-6 rounded-panel bg-sheet p-4 sm:p-5" data-today-meetings data-tour="today-meetings">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="today-meetings-title" className="text-lg font-bold">
          Your meetings
        </h2>
        <Link href="/meetings" className="text-sm font-semibold underline underline-offset-2">
          All meetings
        </Link>
      </div>
      {/* Unit 8.4 (rep-workflow-fixes.md 4): this list is the viewer's own, even beside the team's work in Everyone. */}
      <p className="mt-0.5 text-sm text-copy" data-today-meetings-scope={scope}>
        {scope === "everyone"
          ? "Only your own meetings (booked by you or on your leads), not the team's: see Meetings → Everyone for theirs."
          : "Your own meetings today (booked by you or on your leads), from the company calendar."}
      </p>
      {meetings.length === 0 ? (
        <p className="mt-2 text-sm text-copy">No meetings today. Book one from a lead&apos;s record.</p>
      ) : (
        <ol aria-label="Your meetings today" className="mt-1 divide-y divide-ruling">
          {meetings.map((meeting) => (
            <li key={meeting.id}>
              <MeetingCard meeting={meeting} showLead />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
