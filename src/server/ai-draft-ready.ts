import { sql, type SQL } from "drizzle-orm";
import { aiEmailDrafts, tasks } from "@/db/schema";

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
 * Reads the outer query's `tasks` table as it is (not an alias), as every
 * caller selects from it. Uses the `ai_email_drafts_task_idx` index.
 */

export function aiDraftReadySql(): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${aiEmailDrafts}
    where ${aiEmailDrafts.taskId} = ${tasks.id}
      and ${aiEmailDrafts.leadId} = ${tasks.leadId}
      and ${aiEmailDrafts.status} = 'ready'
      and coalesce(${aiEmailDrafts.subject}, '') <> ''
      and coalesce(${aiEmailDrafts.body}, '') <> ''
      and ${aiEmailDrafts.signedAsId} is null
      and (
        ${aiEmailDrafts.callId} is null
        or ${aiEmailDrafts.id} = (
          select latest_call_draft.id from ${aiEmailDrafts} as latest_call_draft
          where latest_call_draft.task_id = ${tasks.id}
            and latest_call_draft.lead_id = ${tasks.leadId}
            and latest_call_draft.call_id is not null
          order by latest_call_draft.updated_at desc
          limit 1
        )
      )
  )`.mapWith(Boolean);
}
