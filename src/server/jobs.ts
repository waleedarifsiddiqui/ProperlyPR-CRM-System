// Unit 8.4: the scheduler reads the fixed clock (src/lib/clock.ts): the real time outside tests.
import { now as clockNow } from "@/lib/clock";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { scheduledJobs, users } from "@/db/schema";
import type { JobTrigger, JobView } from "@/lib/jobs";

/**
 * The in-app timer's engine (unit 5.4, built for unit 3.2b to extend;
 * docs/decisions.md "Scheduled jobs (decided 2026-12-24)": "go with the
 * in-app timer"; docs/architecture.md "Scheduled jobs").
 *
 * A job is a named entry in the registry (src/server/job-list.ts) with a
 * schedule (`next(from)`: an interval, or the next wall-clock time such as
 * the next US Eastern midnight) and a `run` function. The timer
 * (src/server/job-timer.ts, started once per server by src/instrumentation.ts)
 * asks `runDueJobs` every few seconds; admins can "Run now" from Settings
 * (`runJob(..., { force: true })`).
 *
 * Safe to run twice (a deploy's overlap, a future second replica, the timer
 * and "Run now" at the same moment): a run starts only by claiming the job's
 * `scheduled_jobs` row with one conditional UPDATE (not locked, or its lock
 * ran out; and due, unless forced) that sets `locked_until` and a fresh
 * `lock_token`. Postgres (and PGlite) run that UPDATE row by row under the
 * row lock, so exactly one caller gets the row back; everyone else is told
 * it is busy or not due, and does nothing. The run's outcome is written only
 * where the token still matches, so a run that outlived its lease can't
 * overwrite a newer one. A job's own work must still be idempotent (the
 * inbox poll stores each Gmail message once by its id), because a run that
 * dies after doing its work but before recording it is run again.
 *
 * Catch-up: `next_run_at` is in the database, so after downtime a job whose
 * time passed is due at once, and the first tick after a start runs it
 * (trigger `startup`).
 */

export interface JobContext {
  db: Database;
  now: Date;
  trigger: JobTrigger;
}

export interface JobDefinition {
  /** Stable id, the `scheduled_jobs` row's name ("mailbox.poll"). */
  name: string;
  /** What Settings calls it ("Read replies from hunza.k@properlypr.com"). */
  label: string;
  /** One sentence for Settings: what it does and how often. */
  description: string;
  /** When the job is next due after a run that started at `from`. */
  next(from: Date): Date;
  /** The longest a run may take; after this another instance may take the job over. */
  leaseMs: number;
  /** The work. Returns a small summary for Settings (`last_result`); throws on failure. */
  run(context: JobContext): Promise<Record<string, unknown>>;
}

/** A fixed interval: due `ms` after the last run started. */
export function every(ms: number): (from: Date) => Date {
  return (from) => new Date(from.getTime() + ms);
}

export type JobRunOutcome =
  | { ran: true; ok: true; result: Record<string, unknown>; startedAt: Date; finishedAt: Date }
  | { ran: true; ok: false; error: string; startedAt: Date; finishedAt: Date }
  | { ran: false; reason: "busy" | "not_due" };

/** The words of an error that are safe to store and show: the message, one line, short. Never a stack. */
export function jobErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : "The job failed.";
  const line = text.replace(/\s+/g, " ").trim() || "The job failed.";
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

async function ensureRow(db: Database, name: string): Promise<void> {
  await db.insert(scheduledJobs).values({ name }).onConflictDoNothing({ target: scheduledJobs.name });
}

/**
 * Runs one job if it can be claimed (see the module comment). `force` runs
 * it even when it isn't due ("Run now"), never while another run holds it.
 */
export async function runJob(
  db: Database,
  job: JobDefinition,
  {
    trigger,
    force = false,
    now = () => clockNow(),
    userId = null,
  }: { trigger: JobTrigger; force?: boolean; now?: () => Date; userId?: string | null },
): Promise<JobRunOutcome> {
  await ensureRow(db, job.name);
  const startedAt = now();
  const token = randomUUID();
  const free = or(isNull(scheduledJobs.lockedUntil), lte(scheduledJobs.lockedUntil, startedAt));
  const due = force ? undefined : or(isNull(scheduledJobs.nextRunAt), lte(scheduledJobs.nextRunAt, startedAt));
  const claimed = await db
    .update(scheduledJobs)
    .set({
      lockedUntil: new Date(startedAt.getTime() + job.leaseMs),
      lockToken: token,
      lastStartedAt: startedAt,
      lastTrigger: trigger,
      lastRunById: userId,
      updatedAt: startedAt,
    })
    .where(and(eq(scheduledJobs.name, job.name), free, due))
    .returning({ name: scheduledJobs.name });
  if (!claimed.length) {
    const [row] = await db.select({ lockedUntil: scheduledJobs.lockedUntil }).from(scheduledJobs).where(eq(scheduledJobs.name, job.name)).limit(1);
    return { ran: false, reason: row?.lockedUntil && row.lockedUntil > startedAt ? "busy" : "not_due" };
  }

  const mine = and(eq(scheduledJobs.name, job.name), eq(scheduledJobs.lockToken, token));
  try {
    const result = await job.run({ db, now: startedAt, trigger });
    const finishedAt = now();
    await db
      .update(scheduledJobs)
      .set({
        lockedUntil: null,
        lockToken: null,
        lastFinishedAt: finishedAt,
        lastSuccessAt: finishedAt,
        lastError: null,
        lastResult: result,
        nextRunAt: job.next(startedAt),
        runCount: sql`${scheduledJobs.runCount} + 1`,
        updatedAt: finishedAt,
      })
      .where(mine);
    return { ran: true, ok: true, result, startedAt, finishedAt };
  } catch (error) {
    const finishedAt = now();
    const message = jobErrorText(error);
    await db
      .update(scheduledJobs)
      .set({
        lockedUntil: null,
        lockToken: null,
        lastFinishedAt: finishedAt,
        lastError: message,
        lastResult: null,
        nextRunAt: job.next(startedAt),
        runCount: sql`${scheduledJobs.runCount} + 1`,
        updatedAt: finishedAt,
      })
      .where(mine);
    return { ran: true, ok: false, error: message, startedAt, finishedAt };
  }
}

/** Every job of `jobs` that is due now, one after another (a tick of the timer). */
export async function runDueJobs(
  db: Database,
  jobs: readonly JobDefinition[],
  { trigger, now = () => clockNow() }: { trigger: JobTrigger; now?: () => Date },
): Promise<Record<string, JobRunOutcome>> {
  const out: Record<string, JobRunOutcome> = {};
  for (const job of jobs) {
    try {
      out[job.name] = await runJob(db, job, { trigger, now });
    } catch (error) {
      // The claim itself failed (the database is unreachable): nothing ran; the next tick tries again.
      out[job.name] = { ran: true, ok: false, error: jobErrorText(error), startedAt: now(), finishedAt: now() };
    }
  }
  return out;
}

/** Settings' view of each job (admins). */
export async function loadJobViews(db: Database, jobs: readonly JobDefinition[], now = new Date()): Promise<JobView[]> {
  const rows = await db
    .select({ job: scheduledJobs, byName: users.name, byEmail: users.email })
    .from(scheduledJobs)
    .leftJoin(users, eq(scheduledJobs.lastRunById, users.id));
  const byName = new Map(rows.map((r) => [r.job.name, r]));
  return jobs.map((job) => {
    const r = byName.get(job.name);
    const row = r?.job;
    const running = Boolean(row?.lockedUntil && row.lockedUntil > now);
    return {
      name: job.name,
      label: job.label,
      description: job.description,
      running,
      lastStartedAt: row?.lastStartedAt?.toISOString() ?? null,
      lastFinishedAt: row?.lastFinishedAt?.toISOString() ?? null,
      lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
      lastError: row?.lastError ?? null,
      lastResult: row?.lastResult ?? null,
      lastTrigger: (row?.lastTrigger as JobTrigger | null) ?? null,
      lastRunByName: r?.byEmail ? (r.byName?.trim() || r.byEmail) : null,
      nextRunAt: row?.nextRunAt?.toISOString() ?? null,
      runCount: row?.runCount ?? 0,
    };
  });
}
