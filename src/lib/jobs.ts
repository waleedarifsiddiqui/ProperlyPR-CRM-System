/**
 * The in-app timer's jobs as Settings shows them (unit 5.4; src/server/jobs.ts).
 * Pure and safe in the browser.
 */

/** What started a run: the timer's tick, the first tick after a server start (catch-up), or an admin's "Run now". */
export type JobTrigger = "timer" | "startup" | "manual";

export interface JobView {
  name: string;
  label: string;
  description: string;
  /** A run holds the job now. */
  running: boolean;
  /** ISO instants, or null. */
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastSuccessAt: string | null;
  /** The last run's error, or null when it worked. */
  lastError: string | null;
  /** The last successful run's summary. */
  lastResult: Record<string, unknown> | null;
  lastTrigger: JobTrigger | null;
  /** Who pressed "Run now" last, when the last run was theirs. */
  lastRunByName: string | null;
  /** When it is next due (ISO); null: due now (never run). */
  nextRunAt: string | null;
  runCount: number;
}

export const JOB_TRIGGER_LABEL: Record<JobTrigger, string> = {
  timer: "by the timer",
  startup: "at start-up (catch-up)",
  manual: "with Run now",
};

/** What "Run now" answers. */
export type RunNowResult =
  | { ran: true; ok: true; summary: string }
  | { ran: true; ok: false; error: string }
  | { ran: false; reason: "busy" };

/** A run's summary in words, from the inbox poll's result (other jobs: their `summary` field, if any). */
export function jobResultSummary(result: Record<string, unknown> | null): string {
  if (!result) return "";
  if (typeof result.summary === "string") return result.summary;
  return "";
}
