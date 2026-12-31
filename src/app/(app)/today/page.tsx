import type { Metadata } from "next";
import { Suspense } from "react";
import { ListSkeleton, PageBody } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { TodayView } from "@/components/today/today-view";
import { requireUser } from "@/server/auth";
import { getToday } from "@/server/leads";
import { getTodayMeetings } from "@/server/meetings";
import { getTodayTasks } from "@/server/task-summary";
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
  // Unit 3.1b: admins can list everyone's open tasks (?tasks=everyone); getTodayTasks checks the role again.
  // Unit 3.2b: filtered to one person (&owner=<id>), where the admin digest opens.
  const params = await searchParams;
  const everyone = params.tasks === "everyone";
  const owner = typeof params.owner === "string" ? params.owner : null;
  const [data, pending, tasks, meetings] = await Promise.all([
    getToday(),
    admin ? getPendingUserCount() : null,
    getTodayTasks({ everyone, owner }),
    // Unit 5.6 (done rule meetings.md 4): "Your meetings" for the day.
    getTodayMeetings(),
  ]);
  return (
    <TodayView
      data={data}
      scope={admin ? "team" : "mine"}
      pendingApprovals={pending}
      tasks={tasks}
      viewerId={user.id}
      meetings={meetings}
    />
  );
}

function TodaySkeleton() {
  return (
    <div aria-busy="true">
      <h1 className="text-2xl leading-tight font-bold sm:text-3xl">Today</h1>
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <ListSkeleton rows={8} />
        <ListSkeleton rows={5} />
      </div>
      <p className="sr-only">Loading today</p>
    </div>
  );
}
