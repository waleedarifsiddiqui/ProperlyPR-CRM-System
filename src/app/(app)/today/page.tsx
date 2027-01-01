import type { Metadata } from "next";
import { Suspense } from "react";
import { ListSkeleton, PageBody } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { ContestPanel } from "@/components/goals/contest-panel";
import { PacePanel } from "@/components/goals/pace-panel";
import { TodayView } from "@/components/today/today-view";
import { isTodayOverdueView } from "@/lib/today-overdue";
import { now as clockNow } from "@/lib/clock";
import { requireUser } from "@/server/auth";
import { getTodayContests } from "@/server/contests";
import { getTodayPace } from "@/server/goals";
import { getTodayChanges } from "@/server/leads";
import { getTodayMeetings } from "@/server/meetings";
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
  // Phase 8: one "now" for every part of the page (src/lib/clock.ts; the e2e test clock freezes it), read after
  // the session has made the render dynamic.
  const now = clockNow();
  const [work, pending, tasks, meetings, changes, pace, contests] = await Promise.all([
    todayWork({ everyone, ownerId: owner, now }),
    admin ? getPendingUserCount() : null,
    getTodayTasks({ everyone, owner, now }),
    // Unit 5.6: "Your meetings" for the day.
    getTodayMeetings({ now }),
    // "Changed today" left the rep's Today; an admin sees the team's in the Everyone view.
    everyone ? getTodayChanges({ now }) : null,
    // Unit 4.5a: the rep's pace and streak, or the team goal for an admin.
    getTodayPace({ now }),
    // Unit 4.5b: contests the person is in (admins: every one), running or over in the last 7 days.
    getTodayContests({ now }),
  ]);
  // Phase 8: `?overdue=follow-ups|tasks` opens Today showing only those rows (the Overview's overdue steps link).
  const overdueView = isTodayOverdueView(params.overdue) ? params.overdue : null;
  return (
    <TodayView
      // A new scope or person starts from a fresh view (its counts and rows come from this render). The drill-down
      // isn't in the key: the view keeps it in the address itself and follows a link that changes it.
      key={`${everyone ? "everyone" : "mine"}:${owner ?? ""}`}
      initialOverdueView={overdueView}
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
