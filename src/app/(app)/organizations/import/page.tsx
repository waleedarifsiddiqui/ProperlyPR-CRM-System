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

const REP_NOTE =
  "Rows the file gives to another rep go to them and leave your lists. Organizations that already belong to another rep are left as they are, except that a do-not-call in the file still marks them.";

/**
 * CSV import (unit 1.4). Every approved user (admins and reps, user decision
 * 2026-12-19, unit 1.6); `requireUser()` here, and POST /api/imports and the
 * server functions behind it check again. A rep's import follows the leads'
 * rules (src/server/imports.ts), and the page says what that means for them.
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
  const admin = user.role === "admin";
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Import organizations" description={DESCRIPTION} />
      {admin ? null : (
        <p className="mt-2 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy" data-testid="rep-import-note" data-tour="import-who-gets">
          {REP_NOTE}
        </p>
      )}
      <div className="mt-6">
        <ImportWizard isAdmin={admin} />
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

function ImportSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Import organizations" description={DESCRIPTION} />
      <span className="mt-6 block h-40 rounded-panel bg-wash" />
      <p className="sr-only">Loading</p>
    </div>
  );
}
