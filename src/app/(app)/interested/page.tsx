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

const DESCRIPTION =
  "Warm leads: interested, asked for more information, asked for an email, or with a meeting booked, with their next step, due date and agreed time. Search, filter, sort and download them like Organizations.";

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
  // Only the statuses in INTERESTED_STATUSES (the four warm outcomes),
  // whatever the URL asks for. Visibility is the leads' rule (listLeads):
  // reps see their own and unassigned leads, admins all.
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
        workColumns
        canBulkTrash={user.role === "admin"}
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
