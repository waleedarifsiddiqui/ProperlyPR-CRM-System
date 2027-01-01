import { AI_MODEL_CALL_SCORING, AI_MODEL_DRAFTS, aiModelName } from "@/lib/ai-models";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import { nextEasternMidnight } from "@/lib/time";
import { AI_DRAFT_INTERVAL_MS, AI_DRAFT_JOB, AI_DRAFT_LEASE_MS } from "./ai-draft";
import { runAllAiDrafts } from "./ai-draft-follow-up";
import { CALL_SCORE_INTERVAL_MS, CALL_SCORE_JOB, CALL_SCORE_LEASE_MS, runCallScoring } from "./call-scoring";
import { runExportBuildJob, runExportPurgeJob } from "./data-export";
import { every, type JobDefinition } from "./jobs";
import { runFilePurgeJob } from "./lead-files";
import { LIVE_SHEET_INTERVAL_MS, LIVE_SHEET_JOB, runLiveSheetJob } from "./live-sheet";
import { MAILBOX_POLL_JOB, pollSharedMailbox } from "./mailbox-poll";
import { MEETINGS_SYNC_INTERVAL_MS, MEETINGS_SYNC_JOB, syncMeetings } from "./meetings-sync";
import { recordMissedInvitations } from "./missed-invitations";
import { runLeadOverdueJob, runNotificationCleanupJob, runOverdueDigestJob, runStepDueJob } from "./notification-jobs";
import { runApiPurge, runWebhookDeliveries } from "./webhooks";

/**
 * The in-app timer's registry (unit 5.4; src/server/jobs.ts). Each job needs
 * a stable `name` (its `scheduled_jobs` row), a schedule, a lease longer than
 * a run can take, and a `run` that is safe to repeat. Unit 3.2b added the
 * four notification jobs (src/server/notification-jobs.ts).
 */

/** The inbox is checked at most this long after the last check started, so a reply is on the lead within a minute (rule 2). */
export const MAILBOX_POLL_INTERVAL_MS = 50_000;

/** Unit 3.2b: the jobs' names (their `scheduled_jobs` rows). */
export const LEAD_OVERDUE_JOB = "notifications.lead_overdue";
export const STEP_DUE_JOB = "notifications.step_due";
export const OVERDUE_DIGEST_JOB = "notifications.overdue_digest";
export const NOTIFICATION_CLEANUP_JOB = "notifications.cleanup";
/** Unit 3.6 (done rule files.md 4): removed files' objects are deleted 30 days after removal, once a day. */
export const FILE_PURGE_JOB = "files.purge";
/** Unit 6.4 (done rule platform.md 8): builds a requested full export; deletes zips after 7 days. */
export const EXPORT_BUILD_JOB = "exports.build";
export const EXPORT_PURGE_JOB = "exports.purge";
/** How often the timer looks for a requested export (the start route also runs the job at once). */
export const EXPORT_BUILD_INTERVAL_MS = 15_000;
/** Unit 6.2 (done rule platform.md 6): webhook deliveries are posted and retried by this job. */
export const WEBHOOK_DELIVER_JOB = "webhooks.deliver";
/** Unit 6.2 (platform.md 5): API request logs and finished webhook deliveries are kept 30 days. */
export const API_PURGE_JOB = "api.purge";
/** A new webhook event goes out at most this long (plus the timer's 10 s tick) after its change. */
export const WEBHOOK_DELIVER_INTERVAL_MS = 10_000;
/** A step's notification arrives at most this long after its due time (plus the timer's 10 s tick). */
export const STEP_DUE_INTERVAL_MS = 30_000;
/** The digest job looks every minute whether the day's digest is due. */
export const OVERDUE_DIGEST_INTERVAL_MS = 60_000;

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
    // Unit 3.37 (ai-models.md rule 3): names the drafts' model in use (AI_MODEL_DRAFTS, src/lib/ai-models.ts).
    description:
      `About every 30 seconds, drafts follow-up emails with ${aiModelName(AI_MODEL_DRAFTS)} (the Claude API): the email asked for on a call once that call's JustCall transcript has arrived, and the other follow-up emails (the second Email requested email, the nurture check-ins and, since unit 3.13, the meeting emails: the day-before confirmation, the morning-of link email, and 'new times' and Day 3 after a missed meeting, with the meeting's time and Meet link) from the lead's calls, emails and replies, the day before they're due. The meeting invite isn't drafted: the calendar invite does that step. The rep checks and sends each one; nothing is sent automatically.`,
    next: every(AI_DRAFT_INTERVAL_MS),
    leaseMs: AI_DRAFT_LEASE_MS,
    run: async ({ db }) => runAllAiDrafts({ db }),
  },
  {
    // Unit 4.6 (done rules call-scoring.md 1-3): coaching notes from a call's transcript, made here rather than in
    // the JustCall webhook (src/server/call-scoring.ts says why). Writes only call_scores; never touches the lead.
    name: CALL_SCORE_JOB,
    label: "Score calls for coaching from their transcripts",
    // Unit 3.37 (ai-models.md rule 3): names the scoring model in use (AI_MODEL_CALL_SCORING, src/lib/ai-models.ts).
    description:
      `About every 30 seconds, sends each new JustCall call transcript (with written phone numbers, email addresses, the organization's name and every contact's name, phone and email taken out) and the call script's questions to ${aiModelName(AI_MODEL_CALL_SCORING)} (the Claude API), and stores a short summary, the objections heard, which qualifying questions were asked and the rep's talk share on the call. At most three calls a run; nothing on the lead changes.`,
    next: every(CALL_SCORE_INTERVAL_MS),
    leaseMs: CALL_SCORE_LEASE_MS,
    run: async ({ db }) => runCallScoring({ db }),
  },
  // Unit 3.2b (done rules notifications.md 1(c), 5, 7 and 9).
  {
    name: LEAD_OVERDUE_JOB,
    label: "Tell reps about leads past their due date",
    description:
      "At midnight US Eastern, tells each rep about their leads that went past their due date (the Overdue filter), once per lead, ever. After a restart it catches up on the midnights it missed.",
    next: nextEasternMidnight,
    leaseMs: 10 * 60_000,
    run: async ({ db, now }) => runLeadOverdueJob({ db, now }),
  },
  {
    name: STEP_DUE_JOB,
    label: "Tell reps when a follow-up step is due",
    description: "About every 30 seconds, tells the owner of each follow-up step that has reached its due time, once per step.",
    next: every(STEP_DUE_INTERVAL_MS),
    leaseMs: 5 * 60_000,
    run: async ({ db, now }) => runStepDueJob({ db, now }),
  },
  {
    name: OVERDUE_DIGEST_JOB,
    label: "Send admins the daily digest of overdue follow-ups",
    description:
      "Once a day, at the time set under Daily digest, tells each admin how many overdue follow-ups each person has (nobody with none). Run now sends today's digest at once if it hasn't gone yet.",
    next: every(OVERDUE_DIGEST_INTERVAL_MS),
    leaseMs: 5 * 60_000,
    run: async ({ db, now, trigger }) => runOverdueDigestJob({ db, now, trigger }),
  },
  // Unit 5.6 (done rule meetings.md 3), since unit 3.19a on the company meetings calendar (company-calendar.md 3).
  {
    name: MEETINGS_SYNC_JOB,
    label: "Read meeting changes from Google Calendar",
    description:
      "About every 2 minutes, reads each booked meeting from the company meetings calendar: a new time moves the meeting (and the lead's agreed time); a cancellation is shown on the lead and the lead's rep is asked what to log. The status never changes on its own. It also records a missed invitation when a meeting starts before its invite was sent.",
    next: every(MEETINGS_SYNC_INTERVAL_MS),
    leaseMs: 5 * 60_000,
    run: async ({ db, now }) => {
      // R04 (Run 3): first, whether or not the calendar is connected. A failure here is logged and the
      // Google read still runs, so one bad lead can't stop the calendar sync.
      const missed = await recordMissedInvitations({ db, now }).catch((error: unknown) => {
        console.error("Meetings: recording missed invitations failed", error);
        return { missedInvitationsError: true };
      });
      const result = await syncMeetings({ db, now });
      return { ...result, ...missed };
    },
  },
  {
    name: NOTIFICATION_CLEANUP_JOB,
    label: "Delete read notifications after 30 days",
    description: "At midnight US Eastern, deletes notifications that were read and are more than 30 days old. Unread ones are kept.",
    next: nextEasternMidnight,
    leaseMs: 10 * 60_000,
    run: async ({ db, now }) => runNotificationCleanupJob({ db, now }),
  },
  // Unit 3.6 (done rule files.md 4; src/server/lead-files.ts).
  {
    name: FILE_PURGE_JOB,
    label: "Delete removed files after 30 days",
    description:
      "At midnight US Eastern, deletes from storage the files that were removed from a lead more than 30 days ago. One that can't be deleted is tried again the next night.",
    next: nextEasternMidnight,
    leaseMs: 30 * 60_000,
    run: async ({ db, now }) => runFilePurgeJob({ db, now }),
  },
  // Unit 6.4 (done rule platform.md 8; src/server/data-export.ts).
  {
    name: EXPORT_BUILD_JOB,
    label: "Build full exports",
    description:
      "Starts building the full export an admin asked for on Settings (every table as CSV in a zip); its progress and any error show on the Full export card. Starting an export runs this at once; the timer also looks every 15 seconds. An export that stopped with the server is marked failed.",
    next: every(EXPORT_BUILD_INTERVAL_MS),
    // The export keeps its own lease on its data_exports row, renewed as it goes; this only stops two runs at once.
    leaseMs: 5 * 60_000,
    run: async ({ db, now }) => runExportBuildJob({ db, now }),
  },
  {
    name: EXPORT_PURGE_JOB,
    label: "Delete full exports after 7 days",
    description: "At midnight US Eastern, deletes the zips of full exports made more than 7 days ago. The list of past exports stays.",
    next: nextEasternMidnight,
    leaseMs: 30 * 60_000,
    run: async ({ db, now }) => runExportPurgeJob({ db, now }),
  },
  // Unit 6.2 (done rules platform.md 5 and 6; src/server/webhooks.ts).
  {
    name: WEBHOOK_DELIVER_JOB,
    label: "Send webhook deliveries",
    description:
      "About every 10 seconds, posts the webhook deliveries that are due, signed, with a 10-second timeout. One that gets no 2xx answer is tried again after 1, 5, 15 and 60 minutes, then every hour, and is marked failed 24 hours after its event.",
    next: every(WEBHOOK_DELIVER_INTERVAL_MS),
    leaseMs: 5 * 60_000,
    run: async ({ db, now }) => runWebhookDeliveries({ db, now }),
  },
  {
    name: API_PURGE_JOB,
    label: "Delete API logs after 30 days",
    description:
      "At midnight US Eastern, deletes the public API's request log and the finished webhook deliveries that are more than 30 days old.",
    next: nextEasternMidnight,
    leaseMs: 10 * 60_000,
    run: async ({ db, now }) => runApiPurge({ db, now }),
  },
  // Unit 6.5 (done rule google-sheets.md 3; src/server/live-sheet.ts).
  {
    name: LIVE_SHEET_JOB,
    label: "Refresh the live reporting Sheet",
    description:
      "Every 15 minutes, rewrites the four tabs of the live reporting Sheet in social@properlypr.com's Drive (Pipeline, Sales Analytics, Forecast, Goals & leaderboard) and makes every approved admin and rep an editor. Does nothing until social@properlypr.com connects it on Settings.",
    next: every(LIVE_SHEET_INTERVAL_MS),
    leaseMs: 5 * 60_000,
    run: async ({ db, now }) => runLiveSheetJob({ db, now }),
  },
];

/** A job of the registry by name, or null. */
export function scheduledJob(name: unknown): JobDefinition | null {
  return typeof name === "string" ? (SCHEDULED_JOBS.find((j) => j.name === name) ?? null) : null;
}
