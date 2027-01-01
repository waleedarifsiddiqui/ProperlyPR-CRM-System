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
import { listLeads } from "@/server/leads";
import { listTeam } from "@/server/team";

const section = getSection("interested");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Warm leads: interested, or owed an email, a callback or a meeting, with what is next, when it is due (US Eastern) and the agreed time. Search, filter, sort and download them like Organizations.";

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
  // Run 2 (R01, the shared rule): the warm leads are those with a warm status
  // (INTERESTED_STATUSES) or a warm open obligation (an email request, a
  // callback or a meeting), so a promised email reset to New stays here. The
  // status filter narrows within the warm statuses only. Visibility is the
  // leads' rule (listLeads): reps see their own and unassigned leads, admins all.
  const chosen = parsed.statuses.filter((s) => INTERESTED_STATUSES.includes(s));
  const query = { ...parsed, statuses: chosen };
  const [page, team] = await Promise.all([listLeads(query, { warm: true }), listTeam()]);
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <SmartTable
        page={page}
        query={query}
        today={easternDate()}
        basePath="/interested"
        team={team}
        canAssign={canAssignReps(user)}
        userId={user.id}
        statusOptions={INTERESTED_STATUSES}
        warmStatuses={INTERESTED_STATUSES}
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
