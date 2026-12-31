"use client";

import { startTransition, useState } from "react";
import { runJobNowAction } from "@/app/actions/jobs";
import { useToast } from "@/components/workspace/toasts";
import { JOB_TRIGGER_LABEL, jobResultSummary, type JobView } from "@/lib/jobs";
import { formatEastern } from "@/lib/tasks";

/**
 * Settings → "Scheduled jobs" (unit 5.4; admins only, the page decides and
 * the action checks again): what the CRM's in-app timer runs, each job's
 * last run (when, how it started, what it did) and its last error, and
 * "Run now". Every job in the registry (src/server/job-list.ts) shows here,
 * unit 3.2b's four notification jobs included.
 */
export function ScheduledJobsCard({ jobs }: { jobs: JobView[] }) {
  return (
    <section aria-labelledby="jobs-card" className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-scheduled-jobs>
      <h2 id="jobs-card" className="text-lg font-bold">
        Scheduled jobs
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        What the CRM does by itself on a timer. After a restart it catches up on anything that was due.
      </p>
      <ul className="mt-2 divide-y divide-ruling border-y border-ruling">
        {jobs.map((job) => (
          <JobRow key={job.name} job={job} />
        ))}
      </ul>
    </section>
  );
}

function JobRow({ job }: { job: JobView }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const summary = jobResultSummary(job.lastResult);
  const last = job.lastFinishedAt
    ? `Last run ${formatEastern(job.lastFinishedAt)}${job.lastTrigger ? `, ${JOB_TRIGGER_LABEL[job.lastTrigger]}` : ""}${
        job.lastTrigger === "manual" && job.lastRunByName ? ` (${job.lastRunByName})` : ""
      }.`
    : "Not run yet.";

  const runNow = () => {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof runJobNowAction>>;
      try {
        result = await runJobNowAction(job.name);
      } catch {
        result = { ok: false, error: "That didn't run. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      const data = result.data;
      if (!data.ran) toast({ message: "It's running already. Try again in a moment.", tone: "error" });
      else if (!data.ok) toast({ message: `It ran, but failed: ${data.error}`, tone: "error" });
      else toast({ message: `${job.label}: ${data.summary}` });
    });
  };

  return (
    <li className="py-3" data-job={job.name}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-semibold wrap-break-word">{job.label}</p>
          <p className="text-sm text-copy">{job.description}</p>
        </div>
        <button
          type="button"
          onClick={runNow}
          disabled={busy || job.running}
          data-job-run-now
          className="min-h-11 shrink-0 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        >
          {busy || job.running ? "Running…" : "Run now"}
        </button>
      </div>
      <p className="mt-1 text-sm" data-job-last-run>
        {last} {job.lastError ? null : summary}
      </p>
      {job.lastError ? (
        <p className="mt-1 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-job-error>
          <span className="font-semibold text-stop">Last error:</span> {job.lastError}
        </p>
      ) : null}
    </li>
  );
}
