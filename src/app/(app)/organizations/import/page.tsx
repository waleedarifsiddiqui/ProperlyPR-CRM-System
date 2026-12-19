import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { ImportWizard } from "@/components/imports/import-wizard";
import { PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";

export const metadata: Metadata = {
  title: "Import organizations",
  description: "Import organizations and their leads from a CSV file.",
};

const DESCRIPTION =
  "Add organizations from a CSV with the columns of the organizations sheet. You'll see what the file will do before anything is saved. Every imported lead starts as New, and importing never calls, texts or emails anyone.";

/**
 * CSV import (unit 1.4). Admins only: a rep sees an "Admins only" page, and
 * POST /api/imports and the server functions behind it check again.
 */
export default function ImportPage() {
  return (
    <PageBody>
      <Suspense fallback={<ImportSkeleton />}>
        <ImportContent />
      </Suspense>
    </PageBody>
  );
}

async function ImportContent() {
  const user = await requireUser();
  if (user.role !== "admin") return <AdminsOnly />;
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Import organizations" description={DESCRIPTION} />
      <div className="mt-6">
        <ImportWizard />
      </div>
    </>
  );
}

function Breadcrumb() {
  return (
    <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy">
      <Link href="/organizations" className="underline-offset-2 hover:text-carbon hover:underline">
        Organizations
      </Link>
    </nav>
  );
}

function AdminsOnly() {
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Import organizations" />
      <section
        aria-labelledby="admins-only"
        className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6"
      >
        <h2 id="admins-only" className="text-lg font-bold">
          Admins only
        </h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          Only admins can import organizations. If you have a file that should be in the CRM, send it to one of the
          admins.
        </p>
        <Link
          href="/organizations"
          className="mt-4 inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
        >
          Back to Organizations
        </Link>
      </section>
    </>
  );
}

function ImportSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Import organizations" description={DESCRIPTION} />
      <span className="mt-6 block h-40 rounded-panel bg-wash" />
      <p className="sr-only">Loading</p>
    </div>
  );
}
