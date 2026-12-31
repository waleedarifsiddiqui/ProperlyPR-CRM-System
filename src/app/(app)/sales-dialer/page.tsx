import type { Metadata } from "next";
import { Suspense } from "react";
import { BackToCampaigns, DialerCampaignListView, DialerCampaignView } from "@/components/sales-dialer/dialer-campaigns";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseDialerCampaignParam } from "@/lib/sales-dialer-page";
import { getDialerCampaign, listDialerCampaigns } from "@/server/sales-dialer-page";

const section = getSection("sales-dialer");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

function description(admin: boolean): string {
  return admin
    ? "The JustCall Sales Dialer campaigns leads were added to, from the CRM's own records: how many leads are in each now, how many the CRM took out and why, and when a lead was last added. Open a campaign for its leads. Dialing happens in JustCall."
    : "The JustCall Sales Dialer campaigns your leads were added to, from the CRM's own records: how many of your leads are in each now, how many the CRM took out and why, and when one was last added. Open a campaign for its leads. Dialing happens in JustCall.";
}

/**
 * Sales Dialer (unit 2.18; done rules docs/done/sales-dialer-page.md 1–4).
 * The campaign list, or one campaign's leads with `?campaign=<JustCall id>`.
 * The server functions (src/server/sales-dialer-page.ts) run `requireUser()`:
 * admins see every campaign and lead, reps only their own leads and the
 * campaigns holding them. Nothing is read from JustCall and nothing is
 * changed here; LiveProvider refreshes the page's server data when a lead
 * changes elsewhere, so an add or a removal shows without a reload.
 */
export default function SalesDialerPage({ searchParams }: PageProps<"/sales-dialer">) {
  return (
    <PageBody wide>
      <Suspense fallback={<DialerSkeleton />}>
        <DialerContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function DialerContent({ searchParams }: Pick<PageProps<"/sales-dialer">, "searchParams">) {
  const params = await searchParams;
  const campaignId = parseDialerCampaignParam(params.campaign);

  if (params.campaign !== undefined) {
    const detail = campaignId ? await getDialerCampaign(campaignId) : null;
    if (!detail) {
      return (
        <>
          <BackToCampaigns />
          <PageHeader title="Campaign not found" />
          <div className="mt-6 rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
            <p className="text-base font-semibold">This Sales Dialer campaign isn&apos;t on your list</p>
            <p className="mx-auto mt-1 max-w-[55ch] text-sm text-copy">
              The CRM has no record of a lead you can see in it. Go back to all campaigns and pick one there.
            </p>
          </div>
        </>
      );
    }
    return (
      <>
        <BackToCampaigns />
        <PageHeader
          title={detail.campaign.name}
          description="A JustCall Sales Dialer campaign, from the CRM's own records. Open a lead to work it; Add to Sales Dialer and removals stay on the lead."
        />
        <DialerCampaignView detail={detail} />
      </>
    );
  }

  const list = await listDialerCampaigns();
  return (
    <>
      <PageHeader title={section.label} description={description(list.forAdmin)} />
      <DialerCampaignListView list={list} />
    </>
  );
}

function DialerSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading Sales Dialer campaigns</p>
    </div>
  );
}
