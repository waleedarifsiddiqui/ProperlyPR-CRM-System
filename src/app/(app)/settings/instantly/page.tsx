import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { InstantlyManager } from "@/components/settings/instantly-manager";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";
import { getCampaignAssignments } from "@/server/instantly-campaigns";
import { getInstantlyOverview } from "@/server/instantly-settings";

export const metadata: Metadata = {
  title: "Instantly",
  description: "Instantly.ai's email events on the CRM's timeline.",
};

const DESCRIPTION =
  "Instantly tells the CRM about every campaign email: sent, opened, clicked, replied, bounced and unsubscribed. Each lands on the lead's timeline; replies and Instantly's interest labels move the status forward, never back; an unsubscribe marks the lead do not email. Assign each campaign to the reps who may add leads to it.";

/**
 * Settings → Instantly (units 2.7 and 2.8). Admins only: a rep sees an
 * "Admins only" page, and every server function behind this page calls
 * `requireAdmin()` anyway.
 */
export default function InstantlySettingsPage() {
  return (
    <PageBody>
      <Suspense fallback={<InstantlySkeleton />}>
        <InstantlyContent />
      </Suspense>
    </PageBody>
  );
}

async function InstantlyContent() {
  const user = await requireUser();
  if (user.role !== "admin") return <AdminsOnly />;
  const [overview, campaigns] = await Promise.all([getInstantlyOverview(), getCampaignAssignments()]);
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Instantly" description={DESCRIPTION} />
      <div className="mt-6" data-tour="instantly-manager">
        <InstantlyManager overview={overview} campaigns={campaigns} />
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
      <PageHeader title="Instantly" />
      <section
        aria-labelledby="admins-only"
        className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6"
      >
        <h2 id="admins-only" className="text-lg font-bold">
          Admins only
        </h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          Only admins can connect Instantly to the CRM. Instantly&apos;s events still show on your leads&apos;
          timelines.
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

function InstantlySkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Instantly" description={DESCRIPTION} />
      <ListSkeleton rows={3} />
      <p className="sr-only">Loading Instantly</p>
    </div>
  );
}
