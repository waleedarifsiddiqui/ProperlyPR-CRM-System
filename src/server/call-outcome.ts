import { and, asc, desc, eq, gt, gte, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, leadStatusHistory, users } from "@/db/schema";
import {
  CALL_MATCH_SLACK_MS,
  type CallOutcome,
  type CallOutcomeCheck,
  type LoggedOutcome,
} from "@/lib/call-outcome";
import { dispositionRule } from "@/lib/justcall-dispositions";
import { isUuid } from "@/lib/lead-query";
import { requireUser } from "@/server/auth";
import { NotFoundError } from "./errors";
import { canEditLead, canViewLead } from "./lead-access";
import { displayName, loadSummary } from "./lead-summary";

/**
 * Unit 3.25 (docs/done/call-outcome-prompt.md): what the dock's outcome
 * prompt asks the server while it is open, and the outcomes a lead's Calls
 * panel shows. Read only: an outcome is logged only through the outcome
 * buttons and the existing status action (`changeStatusAction` →
 * `changeStatusAs`), exactly as on the lead's status box (rule 1), and a
 * JustCall disposition only through the webhook (src/server/justcall.ts).
 * A later disposition for a call whose outcome the rep already logged goes
 * through the follow-up engine's own "already counted" handling
 * (src/server/follow-up.ts, `decideOutcome` / `missedCallAlreadyCounted`);
 * nothing here re-implements it.
 */

/** Longest call id taken from the browser (JustCall's are ~34 characters). */
const CALL_SID_MAX = 200;

/**
 * Outcomes people logged on the lead since `since` (`status_change` rows that
 * logged an outcome, `logsOutcome`, with an author: JustCall's own rows have
 * none), oldest first.
 */
export async function loadLoggedOutcomes(db: Database, leadId: string, since: Date): Promise<LoggedOutcome[]> {
  const rows = await db
    .select({ at: leadStatusHistory.createdAt, status: leadStatusHistory.toStatus, name: users.name, email: users.email })
    .from(leadStatusHistory)
    .leftJoin(users, eq(leadStatusHistory.changedById, users.id))
    .where(
      and(
        eq(leadStatusHistory.leadId, leadId),
        eq(leadStatusHistory.kind, "status_change"),
        eq(leadStatusHistory.logsOutcome, true),
        isNotNull(leadStatusHistory.changedById),
        gte(leadStatusHistory.createdAt, since),
      ),
    )
    .orderBy(asc(leadStatusHistory.createdAt))
    .limit(500);
  return rows.map((r) => ({ at: r.at, status: r.status, name: r.email ? displayName({ name: r.name, email: r.email }) : null }));
}

/**
 * GET /api/leads/:id/call-outcome: for the dock's prompt after the person's
 * call to the lead ended. The lead must be one the person may see (not in
 * Trash; a rep's own or unassigned), else NotFoundError. Answers the lead as
 * the outcome buttons need it, and the call's outcome so far:
 *  - the call is found by JustCall's call id (`calls.callSid`, the id the
 *    dialer reported) on this lead, else as the lead's newest outgoing call
 *    that started after the person's latest "Call started" row on it (less
 *    CALL_MATCH_SLACK_MS for the two clocks); if JustCall's disposition for it
 *    set a status, that is the outcome (rule 2: the prompt closes and shows it);
 *  - else an outcome a person logged on the lead after that "Call started" row
 *    (another screen got there first);
 *  - else null: the prompt stays open.
 */
export async function getCallOutcome(leadId: string, callSid: string | null): Promise<CallOutcomeCheck> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const summary = await loadSummary(db, leadId);
  if (!summary || !canViewLead(user, summary.assignedRepId)) throw new NotFoundError();

  const lead = {
    id: summary.id,
    organizationName: summary.organizationName,
    personName: summary.personName,
    status: summary.status,
    version: summary.version,
    doNotCall: summary.doNotCall,
    workingEmail: summary.workingEmail,
    publishedEmailCandidate: summary.publishedEmailCandidate,
    phone: summary.phone,
    mailingAddress: summary.mailingAddress,
    canEdit: canEditLead(user, summary.assignedRepId),
  };

  // When this person last started a call to the lead from the CRM (src/server/click-to-call.ts).
  const [started] = await db
    .select({ at: leadStatusHistory.createdAt })
    .from(leadStatusHistory)
    .where(and(eq(leadStatusHistory.leadId, leadId), eq(leadStatusHistory.kind, "justcall_call"), eq(leadStatusHistory.changedById, user.id)))
    .orderBy(desc(leadStatusHistory.createdAt))
    .limit(1);
  const startedAt = started?.at ?? null;

  const sid = typeof callSid === "string" && callSid.trim() && callSid.length <= CALL_SID_MAX ? callSid.trim() : null;
  const columns = { disposition: calls.disposition, handledDisposition: calls.handledDisposition };
  let [call] = sid
    ? await db.select(columns).from(calls).where(and(eq(calls.leadId, leadId), eq(calls.callSid, sid))).limit(1)
    : [];
  if (!call && startedAt) {
    [call] = await db
      .select(columns)
      .from(calls)
      .where(
        and(
          eq(calls.leadId, leadId),
          or(eq(calls.direction, "outgoing"), isNull(calls.direction)),
          gt(sql`coalesce(${calls.startedAt}, ${calls.createdAt})`, new Date(startedAt.getTime() - CALL_MATCH_SLACK_MS)),
        ),
      )
      .orderBy(sql`coalesce(${calls.startedAt}, ${calls.createdAt}) desc`, desc(calls.id))
      .limit(1);
  }

  let outcome: CallOutcome | null = null;
  const logged = startedAt ? (await loadLoggedOutcomes(db, leadId, startedAt))[0] : undefined;
  if (logged) {
    outcome = { by: "person", status: logged.status, name: logged.name };
  } else if (call?.handledDisposition) {
    const status = dispositionRule(call.handledDisposition)?.status ?? null;
    if (status) outcome = { by: "justcall", status, disposition: call.handledDisposition };
  }
  return { lead, outcome };
}
