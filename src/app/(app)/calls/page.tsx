import type { Metadata } from "next";
import { Suspense } from "react";
import { CallsList } from "@/components/calls/calls-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseCallQuery } from "@/lib/calls";
import { listCallDispositions, listCalls } from "@/server/calls";
import { listTeam } from "@/server/team";

const section = getSection("calls");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Every call JustCall reports, newest first: who called whom, when (US Eastern), how long, the disposition, and whether JustCall has the recording, AI notes and a transcript. Open an organization for the notes and transcript.";

/**
 * Calls (unit 2.3). `listCalls` runs `requireUser()`: admins see every call;
 * reps see the calls they made or took and the calls on their own and
 * unassigned organizations (src/server/calls.ts). Filters live in the URL.
 */
export default function CallsPage({ searchParams }: PageProps<"/calls">) {
  return (
    <PageBody wide>
      <Suspense fallback={<CallsSkeleton />}>
        <CallsContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function CallsContent({ searchParams }: Pick<PageProps<"/calls">, "searchParams">) {
  const query = parseCallQuery(await searchParams);
  const [page, team, dispositions] = await Promise.all([listCalls(query), listTeam(), listCallDispositions()]);
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <CallsList page={page} query={query} team={team} dispositions={dispositions} />
    </>
  );
}

function CallsSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} description={DESCRIPTION} />
      <div className="mt-5 flex flex-wrap gap-2">
        {[18, 5, 5, 7, 6].map((w, i) => (
          <span key={i} className="block h-10 rounded-chip bg-wash" style={{ width: `${w}rem` }} />
        ))}
      </div>
      <ListSkeleton rows={10} />
      <p className="sr-only">Loading calls</p>
    </div>
  );
}
