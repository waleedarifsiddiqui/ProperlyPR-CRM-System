import type { Metadata } from "next";
import { Suspense } from "react";
import { OrganizationRecordView, RecordNotFound } from "@/components/organizations/organization-record";
import { PageBody } from "@/components/shell/page";
import { NotFoundError } from "@/server/errors";
import { getOrganizationRecord } from "@/server/organizations";

export const metadata: Metadata = {
  title: "Organization",
  description: "One organization's full record: details, contact, status, review items and timeline.",
};

/**
 * The organization record (unit 1.5). `getOrganizationRecord` runs
 * `requireUser()` and the visibility rules; an organization the person may not
 * see gets the same "no longer exists or isn't yours to see" as the lead
 * slide-over. The id is runtime data, so the content streams in a Suspense
 * boundary (Cache Components).
 */
export default function OrganizationPage({ params }: PageProps<"/organizations/[id]">) {
  return (
    <PageBody wide>
      <Suspense fallback={<RecordSkeleton />}>
        <RecordContent params={params} />
      </Suspense>
    </PageBody>
  );
}

async function RecordContent({ params }: Pick<PageProps<"/organizations/[id]">, "params">) {
  const { id } = await params;
  let record;
  try {
    record = await getOrganizationRecord(id);
  } catch (error) {
    if (error instanceof NotFoundError) {
      // A client component: if this tab just saw the record given to another
      // rep, it keeps saying "no longer yours to see" after this refresh.
      return <RecordNotFound organizationId={id} message={error.message} />;
    }
    throw error;
  }
  return <OrganizationRecordView record={record} />;
}

function RecordSkeleton() {
  return (
    <div aria-busy="true">
      <span className="block h-4 w-32 rounded-chip bg-wash" />
      <span className="mt-3 block h-9 w-80 max-w-full rounded-chip bg-wash" />
      <span className="mt-2 block h-4 w-56 max-w-full rounded-chip bg-wash" />
      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <span className="block h-72 rounded-panel bg-wash" />
        <span className="block h-72 rounded-panel bg-wash" />
      </div>
      <p className="sr-only">Loading the organization</p>
    </div>
  );
}
