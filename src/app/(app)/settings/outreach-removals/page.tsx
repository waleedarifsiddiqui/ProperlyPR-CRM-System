import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { OutreachRemovalsManager } from "@/components/settings/outreach-removals-manager";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";
import { listOutreachRemovals } from "@/server/outreach-removals";

export const metadata: Metadata = {
  title: "Leaving outreach",
  description: "Leads the CRM took out of JustCall and Instantly campaigns by itself.",
};

const DESCRIPTION =
  "When a lead becomes do not call, paused or trashed (and, for Instantly, do not email or Email allowed No), the CRM deletes its JustCall contact and takes it out of its Instantly campaigns by itself, tries three times, and puts a failure on Review. These are the latest 50.";

/**
 * Settings → Leaving outreach (unit 2.12). Admins only: a rep sees an
 * "Admins only" page, and every server function behind this page calls
 * `requireAdmin()` anyway.
 */
export default function OutreachRemovalsPage() {
  return (
    <PageBody>
      <Suspense fallback={<RemovalsSkeleton />}>
        <RemovalsContent />
      </Suspense>
    </PageBody>
  );
}

async function RemovalsContent() {
  const user = await requireUser();
  if (user.role !== "admin") return <AdminsOnly />;
  const rows = await listOutreachRemovals();
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Leaving outreach" description={DESCRIPTION} />
      <div className="mt-6" data-tour="removals-manager">
        <OutreachRemovalsManager rows={rows} />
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
      <PageHeader title="Leaving outreach" />
      <section
        aria-labelledby="admins-only"
        className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6"
      >
        <h2 id="admins-only" className="text-lg font-bold">
          Admins only
        </h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          Only admins see the CRM&apos;s removals from JustCall and Instantly. A lead&apos;s own record says whether it was
          removed.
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

function RemovalsSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Leaving outreach" description={DESCRIPTION} />
      <ListSkeleton rows={3} />
      <p className="sr-only">Loading removals</p>
    </div>
  );
}
