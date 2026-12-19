import type { Metadata } from "next";
import { Suspense } from "react";
import { DoNotCallList } from "@/components/do-not-call/do-not-call-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { listDoNotCall } from "@/server/do-not-call";

const section = getSection("do-not-call");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Leads that asked not to be contacted. The CRM won't call, text, email or export them to JustCall, whatever their status. Each shows when, by whom and why it was marked.";

/**
 * Do Not Call (unit 1.7). `listDoNotCall` runs `requireUser()`: admins see
 * every do-not-call lead and may clear the flag; reps see their own and
 * unassigned ones and can't clear anything.
 */
export default function DoNotCallPage() {
  return (
    <PageBody>
      <Suspense fallback={<DoNotCallSkeleton />}>
        <DoNotCallContent />
      </Suspense>
    </PageBody>
  );
}

async function DoNotCallContent() {
  const page = await listDoNotCall();
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <DoNotCallList page={page} />
    </>
  );
}

function DoNotCallSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} description={DESCRIPTION} />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading do-not-call leads</p>
    </div>
  );
}
