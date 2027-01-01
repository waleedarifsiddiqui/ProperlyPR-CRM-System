import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { aiEmailDrafts } from "@/db/schema";

/**
 * Unit 3.26 (done rule sales-small-fixes.md 6, "AI draft readiness is visible
 * everywhere"): whether a follow-up email step's AI draft is ready, as one SQL
 * condition, so Today, the bell, Emails due and the record's tasks can show
 * the "AI draft ready" chip without loading each step's draft.
 *
 * It says what the compose panel will open with, as the step loaders do
 * (src/server/ai-draft.ts `loadStepAiDraft`, src/server/ai-draft-follow-up.ts
 * `loadFollowUpStepAiDraft`): a draft row of this task and lead that is
 * `ready`, has a subject and a body, and isn't signed with a rep's name
 * (`signed_as_id`, unit 5.2). Email requested's first email (a draft made from
 * a call, `call_id` set) counts only when it is that task's newest call draft;
 * the other four emails' drafts (`call_id` null) count when any generation is
 * ready, since the newest ready one is shown even while a newer one is made.
 *
 * By default it reads the outer query's `tasks` table as it is (not an
 * alias); a query built on another source of the task (Run 2's
 * `obligationTask` subquery, Emails due) passes its task id and lead id.
 * Uses the `ai_email_drafts_task_idx` index.
 */

/** `"tasks"."id"` and `"tasks"."lead_id"`, always qualified: Drizzle leaves a single-table select's columns unqualified, which inside the subquery below would name the drafts' own columns. */
const TASK_ID = sql`"tasks"."id"`;
const TASK_LEAD_ID = sql`"tasks"."lead_id"`;

export function aiDraftReadySql(taskId: SQLWrapper = TASK_ID, leadId: SQLWrapper = TASK_LEAD_ID): SQL<boolean> {
  // The drafts table under its own aliases, so nothing here depends on how the outer query names its columns.
  return sql<boolean>`exists (
    select 1 from ${aiEmailDrafts} as ready_draft
    where ready_draft.task_id = ${taskId}
      and ready_draft.lead_id = ${leadId}
      and ready_draft.status = 'ready'
      and coalesce(ready_draft.subject, '') <> ''
      and coalesce(ready_draft.body, '') <> ''
      and ready_draft.signed_as_id is null
      and (
        ready_draft.call_id is null
        or ready_draft.id = (
          select latest_call_draft.id from ${aiEmailDrafts} as latest_call_draft
          where latest_call_draft.task_id = ${taskId}
            and latest_call_draft.lead_id = ${leadId}
            and latest_call_draft.call_id is not null
          order by latest_call_draft.updated_at desc
          limit 1
        )
      )
  )`.mapWith(Boolean);
}
