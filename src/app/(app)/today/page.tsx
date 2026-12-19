import type { Metadata } from "next";
import { Suspense } from "react";
import { ListSkeleton, PageBody } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { TodayView } from "@/components/today/today-view";
import { requireUser } from "@/server/auth";
import { getToday } from "@/server/leads";
import { getPendingUserCount } from "@/server/user-admin";

const section = getSection("today");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

export default function TodayPage() {
  return (
    <PageBody wide>
      <Suspense fallback={<TodaySkeleton />}>
        <TodayContent />
      </Suspense>
    </PageBody>
  );
}

async function TodayContent() {
  const user = await requireUser();
  const admin = user.role === "admin";
  const [data, pending] = await Promise.all([getToday(), admin ? getPendingUserCount() : null]);
  return <TodayView data={data} scope={admin ? "team" : "mine"} pendingApprovals={pending} />;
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
