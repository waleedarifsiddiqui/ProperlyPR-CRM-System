"use client";

import { useEffect } from "react";
import { PageBody } from "@/components/shell/page";

/**
 * Phase 8 (rep-workflow-fixes.md 1, "Avoid a transient 'nothing overdue'
 * while data is loading or a query has failed"): when Today's work, tasks or
 * counts can't be loaded (on the first visit, a scope change or a background
 * refresh), Today says so and offers Try again, with no counts at all, so a
 * failure never reads as "Nothing overdue". `retry` loads the page again
 * (node_modules/next/dist/docs/app/api-reference/file-conventions/error.md).
 */
export default function TodayError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error("Today couldn't load", error);
  }, [error]);
  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;
  return (
    <PageBody wide>
      <div role="alert" data-today-error>
        <h1 className="text-2xl leading-tight font-bold sm:text-3xl">Today</h1>
        <section className="mt-4 max-w-[65ch] rounded-panel border border-stop bg-sheet px-4 py-4 sm:px-5">
          <h2 className="text-lg font-bold text-stop">Today&apos;s work didn&apos;t load</h2>
          <p className="mt-1 text-[0.9375rem] text-copy">
            Your overdue work, tasks and counts couldn&apos;t be read, so nothing is shown rather than a wrong count.
            Nothing was changed. Try again; if it keeps failing, reload the page or tell an admin
            {digest ? (
              <>
                {" "}
                (reference <span className="font-semibold text-carbon tabular-nums">{digest}</span>)
              </>
            ) : null}
            .
          </p>
          <button
            type="button"
            onClick={() => retry()}
            className="mt-3 inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
          >
            Try again
          </button>
        </section>
      </div>
    </PageBody>
  );
}
