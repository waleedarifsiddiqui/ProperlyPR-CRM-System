import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduledJobs } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { jobResultSummary } from "@/lib/jobs";
import { ForbiddenError } from "@/server/errors";
import { listScheduledJobs, runJobNow } from "@/server/job-admin";
import { MAILBOX_POLL_INTERVAL_MS, SCHEDULED_JOBS, scheduledJob } from "@/server/job-list";
import { runningJobTimer, startJobTimer } from "@/server/job-timer";
import { every, jobErrorText, loadJobViews, runDueJobs, runJob, type JobDefinition } from "@/server/jobs";
import { MAILBOX_POLL_JOB } from "@/server/mailbox-poll";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * The in-app timer for scheduled jobs (unit 5.4; built for unit 3.2b to
 * extend): src/server/jobs.ts (claiming a run, recording it),
 * src/server/job-timer.ts (the timer), src/server/job-admin.ts (Settings'
 * card and Run now, admins only). Real functions against an in-memory
 * database; the jobs here are test jobs, except where the registry is
 * checked.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", async () => {
  const { ForbiddenError: Forbidden } = await import("@/server/errors");
  return {
    requireUser: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      return session.user;
    }),
    requireAdmin: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      if (session.user.role !== "admin") throw new Forbidden();
      return session.user;
    }),
  };
});
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));

const db = setupTestDb();
type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let n = 0;

function testJob(over: Partial<JobDefinition> & { run?: JobDefinition["run"] } = {}): JobDefinition & { runs: number } {
  n++;
  const job = {
    name: `test.job.${n}`,
    label: `Test job ${n}`,
    description: "A job for the tests.",
    next: every(60_000),
    leaseMs: 60_000,
    runs: 0,
    ...over,
    run: async (context: Parameters<JobDefinition["run"]>[0]) => {
      job.runs++;
      return over.run ? over.run(context) : { summary: "Did it." };
    },
  };
  return job;
}

async function row(name: string) {
  const [r] = await db().select().from(scheduledJobs).where(eq(scheduledJobs.name, name));
  return r;
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
});

afterEach(() => {
  runningJobTimer()?.stop();
});

describe("running a job", () => {
  it("runs one that has never run, records the run, and is next due one interval after it started", async () => {
    const job = testJob();
    const outcome = await runJob(db(), job, { trigger: "timer" });
    expect(outcome).toMatchObject({ ran: true, ok: true, result: { summary: "Did it." } });
    const r = await row(job.name);
    expect(r).toMatchObject({ lockedUntil: null, lockToken: null, lastError: null, lastTrigger: "timer", runCount: 1 });
    expect(r.lastSuccessAt).not.toBeNull();
    expect(r.nextRunAt!.getTime()).toBe(r.lastStartedAt!.getTime() + 60_000);
    expect(r.lastResult).toEqual({ summary: "Did it." });
  });

  it("doesn't run one that isn't due; Run now (force) does", async () => {
    const job = testJob();
    await runJob(db(), job, { trigger: "timer" });
    expect(await runJob(db(), job, { trigger: "timer" })).toEqual({ ran: false, reason: "not_due" });
    expect(job.runs).toBe(1);
    expect(await runJob(db(), job, { trigger: "manual", force: true })).toMatchObject({ ran: true, ok: true });
    expect(job.runs).toBe(2);
  });

  it("records a failure (the error's words only) and tries again when next due", async () => {
    const job = testJob({
      run: async () => {
        throw new Error("Gmail had a problem.\n    at secret stack line");
      },
    });
    const outcome = await runJob(db(), job, { trigger: "timer" });
    expect(outcome).toMatchObject({ ran: true, ok: false, error: "Gmail had a problem. at secret stack line" });
    const r = await row(job.name);
    expect(r).toMatchObject({ lastError: "Gmail had a problem. at secret stack line", lockedUntil: null, runCount: 1, lastResult: null });
    expect(r.lastSuccessAt).toBeNull();
    expect(r.nextRunAt).not.toBeNull();
    expect(jobErrorText("not an error")).toBe("The job failed.");
    expect(jobErrorText(new Error("x".repeat(400))).length).toBe(300);
  });

  it("never runs twice at once: two callers at the same moment, exactly one runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const job = testJob({
      run: async () => {
        await gate;
        return { summary: "slow" };
      },
    });
    const first = runJob(db(), job, { trigger: "timer" });
    // Let the first claim the row before the others ask.
    await vi.waitFor(async () => expect((await row(job.name))?.lockToken).toBeTruthy());
    const [second, forced] = await Promise.all([
      runJob(db(), job, { trigger: "timer" }),
      runJob(db(), job, { trigger: "manual", force: true }),
    ]);
    expect(second).toEqual({ ran: false, reason: "busy" });
    expect(forced).toEqual({ ran: false, reason: "busy" });
    release();
    expect(await first).toMatchObject({ ran: true, ok: true });
    expect(job.runs).toBe(1);
  });

  it("a run that outlived its lease is taken over, and its late answer doesn't overwrite the newer run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let call = 0;
    const job = testJob({
      run: async () => {
        call++;
        if (call === 1) {
          await gate;
          return { summary: "late" };
        }
        return { summary: "newer" };
      },
    });
    const stuck = runJob(db(), job, { trigger: "timer" });
    await vi.waitFor(async () => expect((await row(job.name))?.lockToken).toBeTruthy());
    // The lease runs out (a process that hung or died).
    await db().update(scheduledJobs).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(scheduledJobs.name, job.name));
    expect(await runJob(db(), job, { trigger: "manual", force: true })).toMatchObject({ ran: true, ok: true });
    release();
    await stuck;
    const r = await row(job.name);
    expect(r.lastResult).toEqual({ summary: "newer" });
    expect(r.runCount).toBe(1);
  });

  it("catches up after downtime: a job whose time passed while the server was off runs on the first tick", async () => {
    const job = testJob();
    await runJob(db(), job, { trigger: "timer" });
    // Off for an hour.
    await db().update(scheduledJobs).set({ nextRunAt: new Date(Date.now() - 3_600_000) }).where(eq(scheduledJobs.name, job.name));
    const other = testJob();
    await runJob(db(), other, { trigger: "timer" });

    const timer = startJobTimer({ env: {}, db: async () => db(), jobs: [job, other], tickMs: 60_000, startupDelayMs: 60_000, log: { info() {}, warn() {} } })!;
    await timer.tick("startup");
    expect(job.runs).toBe(2);
    expect((await row(job.name)).lastTrigger).toBe("startup");
    // The other wasn't due.
    expect(other.runs).toBe(1);
  });
});

describe("the timer", () => {
  it("is off with DISABLE_SCHEDULED_JOBS=1, and started once per process otherwise", () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    expect(startJobTimer({ env: { DISABLE_SCHEDULED_JOBS: "1" }, jobs: [], log })).toBeNull();
    const a = startJobTimer({ env: {}, db: async () => db(), jobs: [], tickMs: 60_000, startupDelayMs: 60_000, log });
    const b = startJobTimer({ env: {}, db: async () => db(), jobs: [], tickMs: 60_000, startupDelayMs: 60_000, log });
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    a!.stop();
    expect(runningJobTimer()).toBeUndefined();
  });

  it("ticks on its own: the first tick after the start-up delay, then every tick", async () => {
    vi.useFakeTimers();
    try {
      const job = testJob({ next: every(1) });
      startJobTimer({ env: {}, db: async () => db(), jobs: [job], tickMs: 10_000, startupDelayMs: 3_000, log: { info() {}, warn() {} } });
      await vi.advanceTimersByTimeAsync(3_100);
      await vi.waitFor(() => expect(job.runs).toBe(1));
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(job.runs).toBe(2));
    } finally {
      runningJobTimer()?.stop();
      vi.useRealTimers();
    }
  });

  it("a failing job doesn't stop the others", async () => {
    const bad = testJob({
      run: async () => {
        throw new Error("boom");
      },
    });
    const good = testJob();
    const outcomes = await runDueJobs(db(), [bad, good], { trigger: "timer" });
    expect(outcomes[bad.name]).toMatchObject({ ran: true, ok: false, error: "boom" });
    expect(outcomes[good.name]).toMatchObject({ ran: true, ok: true });
  });
});

describe("the registry", () => {
  it("has the inbox poll, at most a minute apart with the timer's tick, with a lease longer than a run", () => {
    const poll = scheduledJob(MAILBOX_POLL_JOB)!;
    expect(poll).toBe(SCHEDULED_JOBS[0]);
    const from = new Date("2026-12-30T10:00:00Z");
    expect(poll.next(from).getTime() - from.getTime()).toBe(MAILBOX_POLL_INTERVAL_MS);
    // Interval plus one tick: never more than a minute between checks (done rule 2).
    expect(MAILBOX_POLL_INTERVAL_MS + 10_000).toBeLessThanOrEqual(60_000);
    expect(poll.leaseMs).toBeGreaterThan(MAILBOX_POLL_INTERVAL_MS);
    expect(scheduledJob("nope")).toBeNull();
    expect(scheduledJob(42)).toBeNull();
  });
});

describe("Settings: the jobs card and Run now (admins only)", () => {
  it("a rep can't list the jobs or run one", async () => {
    session.user = sehar;
    await expect(listScheduledJobs()).rejects.toBeInstanceOf(ForbiddenError);
    await expect(runJobNow(MAILBOX_POLL_JOB)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("an admin sees each job's last run and error, and Run now runs it and records who", async () => {
    session.user = admin;
    const result = await runJobNow(MAILBOX_POLL_JOB);
    // No Google client in this test: the poll says it is off, which is a successful run.
    expect(result).toMatchObject({ ran: true, ok: true });
    const [view] = await listScheduledJobs();
    expect(view).toMatchObject({ name: MAILBOX_POLL_JOB, lastTrigger: "manual", lastRunByName: admin.name ?? admin.email, lastError: null, running: false });
    expect(jobResultSummary(view.lastResult)).toMatch(/^Off:/);
    await expect(runJobNow("not.a.job")).rejects.toThrow("There is no such job.");
  });

  it("a job's view before it has ever run", async () => {
    const job = testJob();
    const [view] = await loadJobViews(db(), [job]);
    expect(view).toMatchObject({ name: job.name, lastFinishedAt: null, lastError: null, runCount: 0, nextRunAt: null, running: false });
  });
});
