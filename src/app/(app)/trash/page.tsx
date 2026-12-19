import type { Metadata } from "next";
import { Suspense } from "react";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { TrashList } from "@/components/trash/trash-list";
import { listTrash } from "@/server/trash";

const section = getSection("trash");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Organizations moved to Trash, newest first. They are off every list, Today, Review and downloads until restored. Restoring brings back the status, the do-not-call flag and the timeline. Nothing is deleted for good.";

/**
 * Trash (unit 1.7). `listTrash` runs `requireUser()`: admins see every
 * deleted organization and restore any of them; a rep sees deleted
 * organizations that were theirs or unassigned and restores what they moved
 * to Trash themselves.
 */
export default function TrashPage() {
  return (
    <PageBody>
      <Suspense fallback={<TrashSkeleton />}>
        <TrashContent />
      </Suspense>
    </PageBody>
  );
}

async function TrashContent() {
  const page = await listTrash();
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <TrashList page={page} />
    </>
  );
}

function TrashSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} description={DESCRIPTION} />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading Trash</p>
    </div>
  );
}
