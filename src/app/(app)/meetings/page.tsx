import type { Metadata } from "next";
import { Suspense } from "react";
import { MeetingsList, MeetingsTabs, OrganizerFilter, type MeetingsTab } from "@/components/meetings/meetings-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { isUuid } from "@/lib/lead-query";
import { requireUser } from "@/server/auth";
import { listMeetings, listPendingSlots } from "@/server/meetings";
import { listTeam } from "@/server/team";

const section = getSection("meetings");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

/**
 * Meetings (unit 5.6; done rule docs/done/meetings.md 4): upcoming and past
 * meetings booked from the CRM, since unit 3.19a all on the company meetings
 * calendar (docs/done/company-calendar.md 1), with the outcome logged
 * afterwards. Reps see the meetings they booked and those of their leads;
 * admins see everyone's, or the ones one person booked. `listMeetings` runs `requireUser()` and the
 * lead visibility rule; the page refreshes on live lead changes.
 */
export default function MeetingsPage({ searchParams }: PageProps<"/meetings">) {
  return (
    <PageBody wide>
      <Suspense fallback={<MeetingsSkeleton />}>
        <MeetingsContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function MeetingsContent({ searchParams }: Pick<PageProps<"/meetings">, "searchParams">) {
  const user = await requireUser();
  const admin = user.role === "admin";
  const params = await searchParams;
  const tab: MeetingsTab = params.tab === "past" ? "past" : "upcoming";
  const organizer = admin && typeof params.organizer === "string" && isUuid(params.organizer) ? params.organizer : null;
  // Run 3 (R04): agreed slots still waiting for their invite (pending) show on Upcoming above the confirmed meetings.
  const [meetings, team, pending] = await Promise.all([
    listMeetings({ tab, organizer }),
    admin ? listTeam() : Promise.resolve([]),
    tab === "upcoming" ? listPendingSlots({ organizer }) : Promise.resolve([]),
  ]);
  return (
    <>
      <PageHeader
        title={section.label}
        description={
          admin
            ? "Meetings booked from the CRM on the company meetings calendar (Hunza is the host), and agreed times still waiting for their invite, in US Eastern time (ET) with the lead's own time. Log how each went once it is over."
            : "Meetings you booked and meetings with your leads, on the company meetings calendar (Hunza is the host), and agreed times still waiting for their invite, in US Eastern time (ET) with the lead's own time. Log how each went once it is over."
        }
      />
      <div className="flex flex-wrap items-end gap-x-4" data-tour="meetings-tabs">
        <MeetingsTabs tab={tab} organizer={organizer} />
        {admin ? <OrganizerFilter tab={tab} organizer={organizer} team={team} /> : null}
      </div>
      <MeetingsList meetings={meetings} pending={pending} tab={tab} admin={admin} />
    </>
  );
}

function MeetingsSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading meetings</p>
    </div>
  );
}
