import type { Metadata } from "next";
import { Suspense } from "react";
import { SmartTable } from "@/components/leads/smart-table";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseLeadQuery } from "@/lib/lead-query";
import { INTERESTED_STATUSES } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import { requireUser } from "@/server/auth";
import { canAssignReps } from "@/server/lead-access";
import { listLeads, listWorkTabs } from "@/server/leads";
import { listTeam } from "@/server/team";

const section = getSection("interested");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION = "Leads that are interested or have a meeting booked, with their next step and due date.";

export default function InterestedLeadsPage({ searchParams }: PageProps<"/interested">) {
  return (
    <PageBody wide>
      <Suspense fallback={<InterestedSkeleton />}>
        <InterestedContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function InterestedContent({ searchParams }: Pick<PageProps<"/interested">, "searchParams">) {
  const user = await requireUser();
  const parsed = parseLeadQuery(await searchParams);
  // Only Interested and Meeting booked, whatever the URL asks for.
  const chosen = parsed.statuses.filter((s) => INTERESTED_STATUSES.includes(s));
  const query = { ...parsed, statuses: chosen };
  const [page, workTabs, team] = await Promise.all([
    listLeads({ ...query, statuses: chosen.length ? chosen : [...INTERESTED_STATUSES] }),
    listWorkTabs(),
    listTeam(),
  ]);
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <SmartTable
        page={page}
        query={query}
        today={easternDate()}
        basePath="/interested"
        workTabs={workTabs}
        team={team}
        canAssign={canAssignReps(user)}
        userId={user.id}
        statusOptions={INTERESTED_STATUSES}
        lockedStatuses={INTERESTED_STATUSES}
      />
    </>
  );
}

function InterestedSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} description={DESCRIPTION} />
      <ListSkeleton rows={8} />
      <p className="sr-only">Loading interested leads</p>
    </div>
  );
}
