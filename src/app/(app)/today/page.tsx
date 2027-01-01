import type { Metadata } from "next";
import { Suspense } from "react";
import { ListSkeleton, PageBody } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { ContestPanel } from "@/components/goals/contest-panel";
import { PacePanel } from "@/components/goals/pace-panel";
import { TodayView } from "@/components/today/today-view";
import { MeetingCalendarProvider } from "@/components/meetings/meeting-calendar-context";

import { requireUser } from "@/server/auth";
import { getTodayContests } from "@/server/contests";
import { getTodayPace } from "@/server/goals";
import { getTodayChanges } from "@/server/leads";
import { getCompanyCalendarState, getTodayMeetings } from "@/server/meetings";
import { getTodayTasks } from "@/server/task-summary";
import { todayWork } from "@/server/today-work";
import { getPendingUserCount } from "@/server/user-admin";

const section = getSection("today");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

type SearchParams = Promise<{ [key: string]: string | string[] | undefined }>;

export default function TodayPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <PageBody wide>
      <Suspense fallback={<TodaySkeleton />}>
        <TodayContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function TodayContent({ searchParams }: { searchParams: SearchParams }) {
  const user = await requireUser();
  const admin = user.role === "admin";
  // Run 4 R09: the person's own work (todayWork). Admins can switch to everyone's (?tasks=everyone, the
  // same parameter as unit 3.1b's tasks switch), filtered to one person (&owner=<id>, unit 3.2b's digest
  // link). For a rep both are ignored: a rep's Everyone view is unavailable (todayWork checks the role).
  const params = await searchParams;
  const everyone = admin && params.tasks === "everyone";
  const owner = typeof params.owner === "string" ? params.owner : null;
  const [work, pending, tasks, meetings, changes, pace, contests, calendar] = await Promise.all([
    todayWork({ everyone, ownerId: owner }),
    admin ? getPendingUserCount() : null,
    getTodayTasks({ everyone, owner }),
    // Unit 5.6: "Your meetings" for the day.
    getTodayMeetings(),
    // "Changed today" left the rep's Today; an admin sees the team's in the Everyone view.
    everyone ? getTodayChanges() : null,
    // Unit 4.5a: the rep's pace and streak, or the team goal for an admin.
    getTodayPace(),
    // Unit 4.5b: contests the person is in (admins: every one), running or over in the last 7 days.
    getTodayContests(),
    // Unit 8.4: the company calendar's connection, for a pending meeting's blockers on Today's rows.
    getCompanyCalendarState(),
  ]);
  return (
    <MeetingCalendarProvider calendar={calendar} viewerIsAdmin={admin}>
    <TodayView
      work={work}
      pendingApprovals={pending}
      tasks={tasks}
      viewerId={user.id}
      meetings={meetings}
      changes={changes}
      pace={
        <>
          <PacePanel view={pace} />
          <ContestPanel view={contests} />
        </>
      }
    />
    </MeetingCalendarProvider>
  );
}

function TodaySkeleton() {
  return (
    <div aria-busy="true">
      <h1 className="text-2xl leading-tight font-bold sm:text-3xl">Today</h1>
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={8} />
      <p className="sr-only">Loading today</p>
    </div>
  );
}
