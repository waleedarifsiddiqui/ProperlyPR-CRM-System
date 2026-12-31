import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import { AI_DRAFT_INTERVAL_MS, AI_DRAFT_JOB, AI_DRAFT_LEASE_MS } from "./ai-draft";
import { runAllAiDrafts } from "./ai-draft-follow-up";
import { every, type JobDefinition } from "./jobs";
import { MAILBOX_POLL_JOB, pollSharedMailbox } from "./mailbox-poll";

/**
 * The in-app timer's registry (unit 5.4; src/server/jobs.ts). Unit 3.2b adds
 * its jobs here: the past-due notification at the US Eastern midnight
 * (`next`: the next Eastern midnight after `from`) and the 30-day deletion of
 * read notifications (daily). Each needs a stable `name` (its
 * `scheduled_jobs` row), a schedule, a lease longer than a run can take, and
 * a `run` that is safe to repeat.
 */

/** The inbox is checked at most this long after the last check started, so a reply is on the lead within a minute (rule 2). */
export const MAILBOX_POLL_INTERVAL_MS = 50_000;

export const SCHEDULED_JOBS: readonly JobDefinition[] = [
  {
    name: MAILBOX_POLL_JOB,
    label: `Read replies from ${SHARED_SENDER_EMAIL}`,
    description: `Checks the ${SHARED_SENDER_EMAIL} inbox for new mail about once a minute and puts replies on their leads (others on Review).`,
    next: every(MAILBOX_POLL_INTERVAL_MS),
    leaseMs: 5 * 60_000,
    run: async ({ db }) => {
      const result = await pollSharedMailbox({ db });
      return { ...result };
    },
  },
  {
    // Units 3.7b and 3.7b-2 (done rules follow-up.md 9 and 9a): the AI email drafts, made here rather than in
    // the JustCall webhook or when the compose panel opens (src/server/ai-draft.ts says why).
    name: AI_DRAFT_JOB,
    label: "Draft follow-up emails from call transcripts",
    description:
      "About every 30 seconds, drafts follow-up emails with the Claude API: the email asked for on a call once that call's JustCall transcript has arrived, and the other follow-up emails (the second Email requested email and the nurture check-ins) from the lead's calls, emails and replies, the day before they're due. The rep checks and sends each one; nothing is sent automatically.",
    next: every(AI_DRAFT_INTERVAL_MS),
    leaseMs: AI_DRAFT_LEASE_MS,
    run: async ({ db }) => runAllAiDrafts({ db }),
  },
];

/** A job of the registry by name, or null. */
export function scheduledJob(name: unknown): JobDefinition | null {
  return typeof name === "string" ? (SCHEDULED_JOBS.find((j) => j.name === name) ?? null) : null;
}
