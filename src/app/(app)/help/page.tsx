import type { Metadata } from "next";
import { Suspense } from "react";
import { GuideIndex } from "@/components/help/guide-index";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { listGuideFor } from "@/server/guide";

export const metadata: Metadata = {
  title: "Help",
  description: "How to do each task in the CRM, step by step.",
};

const DESCRIPTION =
  "How to do each job in the CRM, one task per page: the steps, what the CRM does next by itself, and what to do when something goes wrong. Every time in the guide is US Eastern.";

/**
 * Help (unit 3.12, `docs/done/help.md`). The pages come from `docs/guide/`
 * (src/server/guide.ts). Reps get the For reps section only; admins get both.
 * That choice is made on the server from the session: the list and the search
 * index passed to the browser hold only the pages this person may read.
 */
export default function HelpPage() {
  return (
    <PageBody>
      <PageHeader title="Help" description={DESCRIPTION} />
      <Suspense fallback={<ListSkeleton rows={8} />}>
        <HelpContent />
      </Suspense>
    </PageBody>
  );
}

async function HelpContent() {
  const { sections, index } = await listGuideFor();
  return <GuideIndex sections={sections} index={index} />;
}
