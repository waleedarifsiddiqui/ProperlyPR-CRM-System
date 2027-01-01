import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AuditList } from "@/components/audit/audit-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseAuditQuery } from "@/lib/audit";
import { listAudit } from "@/server/audit-log";
import { requireUser } from "@/server/auth";

const section = getSection("audit");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Every change made through the CRM, newest first: who made it, what changed, on which record, the values before and after, and when (US Eastern). Kept forever. Each lead's own timeline is still on its record.";

/**
 * The audit log (unit 6.3; done rule docs/done/platform.md 7). Admins only:
 * anyone else gets the not-found page (there is no sidebar entry for them
 * either), and `listAudit` runs `requireAdmin()` itself. Filters and the
 * cursor live in the URL.
 */
export default function AuditPage({ searchParams }: PageProps<"/audit">) {
  return (
    <PageBody wide>
      <Suspense fallback={<AuditSkeleton />}>
        <AuditContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function AuditContent({ searchParams }: Pick<PageProps<"/audit">, "searchParams">) {
  const user = await requireUser();
  if (user.role !== "admin") notFound();
  const query = parseAuditQuery(await searchParams);
  const page = await listAudit(query);
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <AuditList page={page} query={query} />
    </>
  );
}

function AuditSkeleton() {
  return (
    <div aria-busy="true">
      <span className="block h-9 w-48 max-w-full rounded-chip bg-wash" />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={10} />
      <p className="sr-only">Loading the audit log</p>
    </div>
  );
}
