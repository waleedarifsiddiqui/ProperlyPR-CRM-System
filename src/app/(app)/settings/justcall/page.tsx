import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { CampaignImport } from "@/components/settings/campaign-import";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";
import { getDialerCampaignChoices } from "@/server/sales-dialer";

export const metadata: Metadata = {
  title: "JustCall",
  description: "Bring a JustCall Sales Dialer campaign's contacts into the CRM.",
};

const DESCRIPTION =
  "JustCall's Sales Dialer campaigns, as the CRM sees them. Contacts loaded into a campaign in JustCall directly aren't in the CRM until they are imported here, so their calls land on Review.";

/**
 * Settings → JustCall (unit 2.17). Admins only: a rep sees an "Admins only"
 * page, and the import itself calls `requireAdmin()` anyway. The campaigns
 * are 2.16's list (JustCall's active Sales Dialer campaigns, cached for a
 * minute; admins see every one).
 */
export default function JustCallSettingsPage() {
  return (
    <PageBody>
      <Suspense fallback={<JustCallSkeleton />}>
        <JustCallContent />
      </Suspense>
    </PageBody>
  );
}

async function JustCallContent() {
  const user = await requireUser();
  if (user.role !== "admin") return <AdminsOnly />;
  const choices = await getDialerCampaignChoices();
  return (
    <>
      <Breadcrumb />
      <PageHeader title="JustCall" description={DESCRIPTION} />
      <div className="mt-6" data-tour="justcall-import">
        <CampaignImport choices={choices} />
      </div>
    </>
  );
}

function Breadcrumb() {
  return (
    <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy" data-tour="settings-breadcrumb">
      <Link href="/settings" className="underline-offset-2 hover:text-carbon hover:underline">
        Settings
      </Link>
    </nav>
  );
}

function AdminsOnly() {
  return (
    <>
      <Breadcrumb />
      <PageHeader title="JustCall" />
      <section
        aria-labelledby="admins-only"
        className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6"
      >
        <h2 id="admins-only" className="text-lg font-bold">
          Admins only
        </h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          Only admins import Sales Dialer campaigns. Calls to numbers the CRM doesn&apos;t have are on Review for you and an
          admin to sort out.
        </p>
        <Link
          href="/today"
          className="mt-4 inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
        >
          Back to Today
        </Link>
      </section>
    </>
  );
}

function JustCallSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="JustCall" description={DESCRIPTION} />
      <ListSkeleton rows={2} />
      <p className="sr-only">Loading JustCall&apos;s campaigns</p>
    </div>
  );
}
