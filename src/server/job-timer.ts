import { getDb, type Database } from "@/db/client";
import type { JobTrigger } from "@/lib/jobs";
import { SCHEDULED_JOBS } from "./job-list";
import { runDueJobs, type JobDefinition } from "./jobs";

/**
 * The in-app timer itself (unit 5.4; docs/decisions.md "Scheduled jobs"):
 * started once per server process by src/instrumentation.ts (Node.js
 * runtime only, never while `next build` prerenders). Every `tickMs` it runs
 * whatever is due (`runDueJobs`, src/server/jobs.ts); the first tick, a few
 * seconds after start, is the catch-up (`startup`). Ticks never overlap in
 * one process, and across processes the jobs' claimed-run rows keep a job
 * from running twice at once.
 *
 * `DISABLE_SCHEDULED_JOBS=1` turns it off (nothing polls; "Run now" on
 * Settings still works). The timer doesn't keep the process alive (`unref`).
 */

export const TICK_MS = 10_000;
export const STARTUP_DELAY_MS = 3_000;

type Env = Partial<Record<string, string | undefined>>;

export interface JobTimer {
  /** Runs one tick now (tests, and the timer itself). */
  tick(trigger: JobTrigger): Promise<void>;
  stop(): void;
}

const globalForJobs = globalThis as typeof globalThis & { __properlyprJobTimer?: JobTimer };

export interface StartOptions {
  env?: Env;
  db?: () => Promise<Database>;
  jobs?: readonly JobDefinition[];
  tickMs?: number;
  startupDelayMs?: number;
  log?: Pick<Console, "info" | "warn">;
}

/** Starts the timer once per process (a second call returns the first timer); null when turned off. */
export function startJobTimer({
  env = process.env,
  db = getDb,
  jobs = SCHEDULED_JOBS,
  tickMs = TICK_MS,
  startupDelayMs = STARTUP_DELAY_MS,
  log = console,
}: StartOptions = {}): JobTimer | null {
  if (env.DISABLE_SCHEDULED_JOBS === "1") {
    log.info("Scheduled jobs: off (DISABLE_SCHEDULED_JOBS=1).");
    return null;
  }
  if (globalForJobs.__properlyprJobTimer) return globalForJobs.__properlyprJobTimer;

  let busy = false;
  const tick = async (trigger: JobTrigger) => {
    if (busy) return;
    busy = true;
    try {
      const outcomes = await runDueJobs(await db(), jobs, { trigger });
      for (const [name, outcome] of Object.entries(outcomes)) {
        // The error's words are already on Settings; the log says only which job.
        if (outcome.ran && !outcome.ok) log.warn(`Scheduled job ${name} failed; see Settings.`);
      }
    } catch (error) {
      log.warn("Scheduled jobs: a tick failed", error instanceof Error ? error.name : "error");
    } finally {
      busy = false;
    }
  };

  const first = setTimeout(() => void tick("startup"), startupDelayMs);
  const every = setInterval(() => void tick("timer"), tickMs);
  first.unref?.();
  every.unref?.();
  const timer: JobTimer = {
    tick,
    stop() {
      clearTimeout(first);
      clearInterval(every);
      if (globalForJobs.__properlyprJobTimer === timer) globalForJobs.__properlyprJobTimer = undefined;
    },
  };
  globalForJobs.__properlyprJobTimer = timer;
  log.info(`Scheduled jobs: the in-app timer is on (${jobs.map((j) => j.name).join(", ")}).`);
  return timer;
}

/** The running timer, if any (tests). */
export function runningJobTimer(): JobTimer | undefined {
  return globalForJobs.__properlyprJobTimer;
}
