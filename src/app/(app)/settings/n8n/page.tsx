import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { N8nKeysManager } from "@/components/settings/n8n-keys-manager";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";
import { getN8nOverview } from "@/server/n8n-keys";

export const metadata: Metadata = {
  title: "N8N",
  description: "Keys that let N8N workflows add research to the CRM.",
};

const DESCRIPTION =
  "Each N8N workflow that pushes research into the CRM has its own key. N8N can add notes, add organizations and fill empty fields; it can never change a status, assign reps, touch do-not-call, delete anything or contact anyone.";

/**
 * Settings → N8N (unit 2.5). Admins only: a rep sees an "Admins only" page,
 * and every server function behind this page calls `requireAdmin()` anyway.
 */
export default function N8nSettingsPage() {
  return (
    <PageBody>
      <Suspense fallback={<N8nSkeleton />}>
        <N8nContent />
      </Suspense>
    </PageBody>
  );
}

async function N8nContent() {
  const user = await requireUser();
  if (user.role !== "admin") return <AdminsOnly />;
  const overview = await getN8nOverview();
  return (
    <>
      <Breadcrumb />
      <PageHeader title="N8N" description={DESCRIPTION} />
      <div className="mt-6" data-tour="n8n-manager">
        <N8nKeysManager overview={overview} />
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
      <PageHeader title="N8N" />
      <section
        aria-labelledby="admins-only"
        className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6"
      >
        <h2 id="admins-only" className="text-lg font-bold">
          Admins only
        </h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          Only admins can create and revoke the keys N8N workflows use. Ask one of the admins if a workflow needs a
          key.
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

function N8nSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="N8N" description={DESCRIPTION} />
      <ListSkeleton rows={3} />
      <p className="sr-only">Loading N8N keys</p>
    </div>
  );
}
