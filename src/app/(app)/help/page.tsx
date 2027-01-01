import type { Metadata } from "next";
import { Suspense } from "react";
import { GuideIndex } from "@/components/help/guide-index";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { formatEasternMoment } from "@/lib/time";
import { listGuideFor } from "@/server/guide";
import { getLiveSheetLink } from "@/server/sheets-connect";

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
 *
 * Unit 6.5 (done rule google-sheets.md 3): the header carries the live
 * reporting Sheet's link for everyone, read from the database (the guide's
 * pages are static markdown).
 */
export default function HelpPage() {
  return (
    <PageBody>
      <PageHeader title="Help" description={DESCRIPTION}>
        <Suspense fallback={null}>
          <LiveSheetLine />
        </Suspense>
      </PageHeader>
      <Suspense fallback={<ListSkeleton rows={8} />}>
        <HelpContent />
      </Suspense>
    </PageBody>
  );
}

async function LiveSheetLine() {
  const link = await getLiveSheetLink();
  if (!link) return null;
  return (
    <p className="mt-2 max-w-[65ch] text-sm leading-relaxed wrap-break-word" data-help-live-sheet>
      <span className="font-semibold">The team&apos;s numbers, live: </span>
      <a href={link.url} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2">
        Open the live reporting Sheet
      </a>
      <span className="text-copy">
        {" "}
        (Pipeline, Sales Analytics, Forecast, Goals &amp; leaderboard; refreshed every 15 minutes
        {link.lastRefreshAt ? `, last ${formatEasternMoment(link.lastRefreshAt)}` : ""}).
      </span>
    </p>
  );
}

async function HelpContent() {
  const { sections, index } = await listGuideFor();
  return <GuideIndex sections={sections} index={index} />;
}
