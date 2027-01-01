import { sql, type SQL } from "drizzle-orm";
import type { DecisionReason } from "@/lib/decision-list";
import { noNextStepWhere, obligationColumns } from "./obligation";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2): why a lead needs a
 * decision, in SQL, read from the shared obligation rule
 * (src/server/obligation.ts). Null unless the lead is "without a next step"
 * (`noNextStepWhere`: it owes nothing and isn't in Trash, Closed for now, Won
 * or Never called); else the lead's Review reason ("attempted": called
 * before, but nothing is scheduled; "stale_step", "no_owner", ...), or
 * Nurture / Interested with nothing scheduled.
 *
 * Its own module (no session, no other server imports) so the lead lists
 * (src/server/leads.ts, the `?reason=` filter) and the decision list
 * (src/server/decision-list.ts) read the same expression without importing
 * each other. The query must join `organizations` and `obligationTask`.
 */
export function decisionReasonSql(at: Date): SQL<DecisionReason | null> {
  const cols = obligationColumns(at);
  return sql<DecisionReason | null>`(case when ${noNextStepWhere(at)} then (case ${cols.obState}
    when 'review' then ${cols.obReviewReason}
    when 'nurture' then 'nurture'
    when 'interested' then 'interested'
    else 'unknown' end) end)`;
}

/** Leads whose decision reason is `reason` (the Organizations list's `?reason=`). */
export function decisionReasonWhere(reason: DecisionReason, at: Date): SQL {
  return sql`(${decisionReasonSql(at)} = ${reason})`;
}

/** Leads that need a decision at all: exactly the leads "without a next step". */
export function needsDecisionWhere(at: Date): SQL {
  return noNextStepWhere(at);
}
