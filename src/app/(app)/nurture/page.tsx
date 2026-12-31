import type { Metadata } from "next";
import { Suspense } from "react";
import { NurtureLeads } from "@/components/nurture/nurture-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseNurtureQuery } from "@/lib/nurture";
import { requireUser } from "@/server/auth";
import { listNurture } from "@/server/nurture";
import { listTeam } from "@/server/team";

const section = getSection("nurture");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

function description(admin: boolean): string {
  return admin
    ? "Every lead in Nurture, soonest check-in first, with its last contact and how many check-ins are done. Open a lead to do its check-in or change its status. Times are Pakistan time (PKT)."
    : "Your leads and unassigned leads in Nurture, soonest check-in first, with their last contact and how many check-ins are done. Open a lead to do its check-in or change its status. Times are Pakistan time (PKT).";
}

/**
 * Nurture (unit 3.7d; done rules docs/done/nurture.md 1–4). The leads whose
 * status is Nurture, read by `listNurture` (src/server/nurture.ts), which runs
 * `requireUser()` and applies each person's visibility. Read-only: rows open
 * the lead, where check-ins are done and statuses changed. The owner filter
 * (admins) lives in the URL (`parseNurtureQuery`). The page's data refreshes
 * on every remote lead or task change (LiveProvider), so a lead moved into or
 * out of Nurture, or a check-in done elsewhere, shows without a reload.
 */
export default function NurturePage({ searchParams }: PageProps<"/nurture">) {
  return (
    <PageBody wide>
      <Suspense fallback={<NurtureSkeleton />}>
        <NurtureContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function NurtureContent({ searchParams }: Pick<PageProps<"/nurture">, "searchParams">) {
  const user = await requireUser();
  const admin = user.role === "admin";
  const query = parseNurtureQuery(await searchParams);
  const [data, team] = await Promise.all([listNurture(query), admin ? listTeam() : []]);
  return (
    <>
      <PageHeader title={section.label} description={description(admin)} />
      <NurtureLeads data={data} team={team} />
    </>
  );
}

function NurtureSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={8} />
      <p className="sr-only">Loading leads in Nurture</p>
    </div>
  );
}
