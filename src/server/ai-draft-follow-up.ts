import { randomUUID } from "node:crypto";
import { and, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, not, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import {
  aiEmailDrafts,
  calls,
  leadEmails,
  leads,
  leadTracks,
  meetings,
  organizations,
  receivedEmails,
  tasks,
  type AiDraftSources,
  type CallTranscriptLine,
} from "@/db/schema";
import {
  AI_DRAFT_MAX_TOKENS,
  DRAFT_SCHEMA,
  failedNote,
  FOLLOW_UP_BLOCKED_NOTE,
  FOLLOW_UP_DRAFT_FROM,
  FOLLOW_UP_DRAFTING_NOTE,
  FOLLOW_UP_MAX_CALLS,
  FOLLOW_UP_MAX_REPLIES,
  FOLLOW_UP_MAX_SENT,
  FOLLOW_UP_NO_CALL_NOTE,
  FOLLOW_UP_REDRAFTING_NOTE,
  followUpDraftOpensAt,
  followUpDraftSystemPrompt,
  followUpDraftUserMessage,
  followUpDraftWindowEnd,
  followUpReadyNote,
  followUpSendDate,
  isDraftFailure,
  isFollowUpDraftKey,
  isMeetingDraftKey,
  meetingDraftNote,
  meetingNewerDraftFailedNote,
  MEETING_REDRAFTING_NOTE,
  isSignedByRep,
  newerDraftFailedNote,
  NOT_CONFIGURED_NOTE,
  OUTDATED_DRAFT_NOTE,
  scheduledNote,
  type DraftFailure,
  type FollowUpDraftInput,
  type FollowUpDraftKey,
  type StepAiDraft,
} from "@/lib/ai-draft";
import { AI_MODEL_DRAFTS } from "@/lib/ai-models";
import { firstName, type FollowUpTemplateKey } from "@/lib/email-templates";
import { trackStep, type TrackVariant } from "@/lib/follow-up";
import { formatPhone } from "@/lib/phone";
import {
  AI_DRAFT_TEMPLATE_KEY,
  askClaudeAndStore,
  currentAiDraftClient,
  isReady,
  isStaleClaim,
  loadStepAiDraft,
  MAX_ATTEMPTS,
  MAX_DRAFTS_PER_RUN,
  mayEmail,
  publishDraftChange,
  RETRY_AFTER_MS,
  RUN_BUDGET_MS,
  runAiDrafts,
  STALE_CLAIM_MS,
  willRetry,
  type AiDraftClient,
  type AiDraftRunResult,
  type DraftRequest,
} from "./ai-draft";
import { loadCompanyPhone } from "./company-settings";
import { notEmailStopped } from "./contact-stop";
import type { Tx } from "./leads";
import { loadMeetingFacts, meetingChanged, meetingSource, type MeetingFacts } from "./meeting-facts";

/**
 * AI drafts for the other four follow-up emails (unit 3.7b-2; done rule
 * `docs/done/follow-up.md` 9a; docs/architecture.md, "Follow-up emails (unit
 * 3.7b-2)"): the second Email requested email ("Email again, right
 * after the missed call", `follow_up.email_requested.again`) and the nurture
 * check-ins (`follow_up.nurture.30`, `.60`, `.90`), "drafted the same way as
 * rule 9" from the lead's JustCall call transcripts (newest first), the
 * emails already sent to the lead from the CRM and the replies received, plus
 * the lead's details. The prompt and the wording are pure, in
 * src/lib/ai-draft.ts; the client, the lead checks and the asking are unit
 * 3.7b's (src/server/ai-draft.ts).
 *
 * **When.** By the same scheduled job (`ai_draft.make`, every 30 s), after the
 * first emails (`runAllAiDrafts`). A step is drafted from the start of the
 * US Eastern day before it is due (`followUpDraftOpensAt`): nurture steps are
 * set 30, 60 or 90 days ahead, so a draft made then would miss what the client
 * said in between; "Email again" is due at once and is drafted at once.
 *
 * **Once per step, again when something new arrives.** A run claims the step
 * by inserting its row (`ai_email_drafts`, `call_id` null, unique per task and
 * `generation`) before Claude is asked. When a new call transcript or a new
 * reply reaches the lead while the step is open (an id not in the row's
 * `sources`), the step is drafted again as the next generation, at most
 * `MAX_GENERATIONS` in all; the earlier rows are kept and the compose panel
 * shows the newest ready one. Sent emails alone never start a draft or a new
 * one, and nothing is drafted for a lead with no transcript (the step says
 * so and the template is used).
 *
 * **Never the rep** (unit 5.2, done rule follow-up.md 9b): the prompt never
 * carries the rep's name or phone; `ai_email_drafts.signed_as_id` is left
 * null on new rows. Since unit 3.23 (sender-identity.md 2) the draft ends at
 * its closing and Send appends Hunza Khan's signature; the prompt names that
 * signature (with the company phone) so the model doesn't write one.
 *
 * **Privacy and failures** are unit 3.7b's: a lead that may not be emailed
 * sends nothing; a refusal or a cut-off answer falls back to the template with
 * the reason stored; a busy API is tried again; nothing of the material is
 * logged.
 *
 * **Meeting emails (unit 3.13; done rules `docs/done/ai-meeting-drafts.md`
 * 1-3, four emails by the user's decision of 2027-01-01).** The day-before
 * confirmation and the morning-of link email of the Meeting booked follow-up
 * (steps 1 and 2), and "new times" and the Day 3 email of the Missed meeting
 * follow-up (steps 1 and 3), are drafted the same way, by the same job and
 * claim, with the meeting's facts added (src/server/meeting-facts.ts): its
 * date and time in the lead's zone, the Meet link for the morning-of email
 * only, and that it was missed for the Missed meeting ones. Their `sources`
 * keep the meeting (`AiDraftSources.meeting`), and a meeting that moved (its
 * agreed time changed while the step stayed open: Google Calendar's move, an
 * edit of the agreed time) or got a new link makes the next generation, within
 * the same cap of 3. A reschedule from the CRM or Meeting booked logged with a
 * new time restarts the follow-up (`decideOutcome`), so its new steps are
 * drafted afresh. The invite step (step 0) is never drafted: since Run 3
 * (R04/R05) the calendar invite does it.
 */

type Reader = Database | Tx;
type DraftRow = typeof aiEmailDrafts.$inferSelect;

/** At most this many drafts per step: the first and two more when something new arrives. */
export const MAX_GENERATIONS = 3;
/** Steps looked at per run. */
export const MAX_CANDIDATES = 50;
/** The second Email requested email is step 2 of the Email requested track (src/lib/follow-up.ts; a test checks it). */
export const EMAIL_AGAIN_STEP_INDEX = 2;
/**
 * Unit 3.13: the meeting emails drafted, by track and step (src/lib/follow-up.ts `TRACK_STEPS`):
 * Meeting booked's day-before confirmation (1) and morning-of link email (2), never its invite (0);
 * Missed meeting's "new times" (1) and Day 3 email (3). The job resolves each to its key with
 * `trackStep` and drafts it only when the key is a drafted one (`isFollowUpDraftKey`).
 */
export const MEETING_DRAFT_STEPS = { meeting: [1, 2], missed_meeting: [1, 3] } as const;

/** A transcript with at least one line of text, in SQL (the jsonb array's `text` fields). */
const usableTranscript = sql`case when jsonb_typeof(${calls.aiTranscript}) = 'array' then exists (select 1 from jsonb_array_elements(${calls.aiTranscript}) as line where length(btrim(coalesce(line->>'text', ''))) > 0) else false end`;

function transcriptHasText(lines: CallTranscriptLine[] | null): lines is CallTranscriptLine[] {
  return Array.isArray(lines) && lines.some((line) => typeof line?.text === "string" && line.text.trim().length > 0);
}

// --- The request ------------------------------------------------------------------------------

/** The request the CRM sends for one of the four emails: unit 3.7b's model and settings, this prompt. */
export function followUpDraftRequest(input: FollowUpDraftInput): DraftRequest {
  return {
    model: AI_MODEL_DRAFTS,
    max_tokens: AI_DRAFT_MAX_TOKENS,
    output_config: { effort: "medium", format: { type: "json_schema", schema: DRAFT_SCHEMA } },
    // Unit 3.13: the meeting emails' prompt adds <meeting> (the time, whether it was missed, the Meet link).
    system: followUpDraftSystemPrompt(input.key),
    messages: [{ role: "user", content: followUpDraftUserMessage(input) }],
  };
}

// --- The lead's history -----------------------------------------------------------------------

export interface LeadHistory {
  /** Calls with a transcript, newest first (at most `FOLLOW_UP_MAX_CALLS`). */
  calls: { id: string; startedAt: Date | null; aiReportAt: Date | null; transcript: CallTranscriptLine[] }[];
  /** Emails sent to the lead from the CRM, newest first. */
  sent: { id: string; sentAt: Date; subject: string; bodyText: string | null }[];
  /** Replies from the lead (in `received_emails` on this lead), newest first. */
  replies: { id: string; receivedAt: Date; subject: string; bodyText: string | null }[];
}

/**
 * The material a draft is made from, for this lead only: its calls that
 * aren't missed and have a transcript, its `lead_emails` (emails sent from
 * the record, the slide-over, a step, Reply) and its `received_emails`. Not
 * the dock's `outreach_log` (by definition emails that matched no lead) nor
 * Instantly campaign messages (each campaign's own reps only).
 */
export async function loadLeadHistory(reader: Reader, leadId: string): Promise<LeadHistory> {
  const callRows = await reader
    .select({ id: calls.id, startedAt: calls.startedAt, aiReportAt: calls.aiReportAt, transcript: calls.aiTranscript })
    .from(calls)
    .where(and(eq(calls.leadId, leadId), eq(calls.missed, false), usableTranscript))
    .orderBy(sql`${calls.startedAt} desc nulls last`, desc(calls.createdAt))
    .limit(FOLLOW_UP_MAX_CALLS);
  const sent = await reader
    .select({ id: leadEmails.id, sentAt: leadEmails.sentAt, subject: leadEmails.subject, bodyText: leadEmails.bodyText })
    .from(leadEmails)
    .where(eq(leadEmails.leadId, leadId))
    .orderBy(desc(leadEmails.sentAt))
    .limit(FOLLOW_UP_MAX_SENT);
  const replies = await reader
    .select({ id: receivedEmails.id, receivedAt: receivedEmails.receivedAt, subject: receivedEmails.subject, bodyText: receivedEmails.bodyText })
    .from(receivedEmails)
    .where(eq(receivedEmails.leadId, leadId))
    .orderBy(desc(receivedEmails.receivedAt))
    .limit(FOLLOW_UP_MAX_REPLIES);
  return {
    calls: callRows.flatMap((row) => (transcriptHasText(row.transcript) ? [{ ...row, transcript: row.transcript }] : [])),
    sent,
    replies,
  };
}

/** Whether the lead has a call with a transcript at all (no transcript: no draft, rule 9a). */
async function leadHasTranscript(reader: Reader, leadId: string): Promise<boolean> {
  const [row] = await reader
    .select({ id: calls.id })
    .from(calls)
    .where(and(eq(calls.leadId, leadId), eq(calls.missed, false), usableTranscript))
    .limit(1);
  return Boolean(row);
}

/**
 * What the draft came from, kept on its row: ids and times only (unit 3.13: and, for a meeting
 * email, the meeting's start, the Meet link it was given and whether it was missed).
 */
export function sourcesOf(history: LeadHistory, meeting?: MeetingFacts | null): AiDraftSources {
  return {
    ...(meeting ? { meeting: meetingSource(meeting) } : {}),
    calls: history.calls.map((c) => ({
      id: c.id,
      startedAt: c.startedAt?.toISOString() ?? null,
      transcriptAt: c.aiReportAt?.toISOString() ?? null,
      lines: c.transcript.length,
    })),
    sent: history.sent.map((e) => ({ id: e.id, sentAt: e.sentAt.toISOString(), withText: e.bodyText !== null })),
    replies: history.replies.map((r) => ({ id: r.id, receivedAt: r.receivedAt.toISOString() })),
  };
}

/**
 * A call transcript or a reply the last draft didn't have (sent emails don't count: they are ours).
 * Unit 3.13: for a meeting email (`meeting` given), also a meeting that moved or whose Meet link
 * changed since.
 */
export function hasNewMaterial(previous: AiDraftSources | null, history: LeadHistory, meeting?: MeetingFacts | null): boolean {
  const calls = new Set((previous?.calls ?? []).map((c) => c.id));
  const replies = new Set((previous?.replies ?? []).map((r) => r.id));
  if (meeting && meetingChanged(previous?.meeting, meeting)) return true;
  return history.calls.some((c) => !calls.has(c.id)) || history.replies.some((r) => !replies.has(r.id));
}

// --- The compose panel's and the Follow-up panel's view ---------------------------------------

function newestSourceAt(sources: AiDraftSources | null): string | null {
  const times = [
    ...(sources?.calls ?? []).map((c) => c.startedAt),
    ...(sources?.sent ?? []).map((e) => e.sentAt),
    ...(sources?.replies ?? []).map((r) => r.receivedAt),
  ].filter((t): t is string => Boolean(t));
  return times.length ? times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null;
}

/**
 * The AI draft for one of the four steps (the caller has checked the person
 * may use the step: src/server/step-email.ts), or what stands in its place,
 * in words. The newest ready generation is shown, even while a newer one is
 * being made (the note says so) or after the key was removed.
 */
export async function loadFollowUpStepAiDraft(
  reader: Reader,
  step: { taskId: string; leadId: string; key?: FollowUpTemplateKey | null },
  { configured = currentAiDraftClient() !== null, now = new Date() }: { configured?: boolean; now?: Date } = {},
): Promise<StepAiDraft> {
  const rows = await reader
    .select()
    .from(aiEmailDrafts)
    .where(and(eq(aiEmailDrafts.taskId, step.taskId), eq(aiEmailDrafts.leadId, step.leadId), isNull(aiEmailDrafts.callId)))
    .orderBy(desc(aiEmailDrafts.generation));
  const latest = rows[0] ?? null;
  // Unit 5.2 (follow-up.md rule 9b): a draft signed with the rep's name, made before, isn't offered.
  const ready = rows.filter(isReady).find((row) => !isSignedByRep(row));
  if (ready) {
    const sources = ready.sources ?? null;
    const newer = latest !== ready ? latest : null;
    const redrafting = newer !== null && newer.status === "drafting" && !isStaleClaim(newer, now);
    // A newer generation that failed, or whose claim went stale (the run was interrupted).
    const newerFailed = newer !== null && !redrafting;
    // Unit 3.13: a meeting email's note also names the meeting it was written for (ET) and, for the
    // morning-of email, whether the draft carries the Meet link.
    const meetingKey = isMeetingDraftKey(step.key) ? step.key : null;
    // Unit 3.37 (ai-models.md rule 3): the note names the model that wrote it.
    const sourcesNote = followUpReadyNote(
      {
        calls: sources?.calls.length ?? 0,
        sent: sources?.sent.length ?? 0,
        replies: sources?.replies.length ?? 0,
        newestAt: newestSourceAt(sources),
      },
      ready.model ?? AI_MODEL_DRAFTS,
    );
    const base = meetingKey ? `${sourcesNote} ${meetingDraftNote(meetingKey, sources?.meeting, ready.body)}` : sourcesNote;
    return {
      state: "ready",
      subject: ready.subject,
      body: ready.body,
      callStartedAt: sources?.calls[0]?.startedAt ?? null,
      draftedAt: (ready.draftedAt ?? ready.updatedAt).toISOString(),
      note: redrafting
        ? `${base} ${meetingKey ? MEETING_REDRAFTING_NOTE : FOLLOW_UP_REDRAFTING_NOTE}`
        : newerFailed
          ? `${base} ${meetingKey ? meetingNewerDraftFailedNote(willRetry(newer, now)) : newerDraftFailedNote(willRetry(newer, now))}`
          : base,
    };
  }
  if (!configured) return { state: "not_configured", note: NOT_CONFIGURED_NOTE };
  if (!(await mayEmail(reader, step.leadId)).ok) return { state: "blocked", note: FOLLOW_UP_BLOCKED_NOTE };
  if (latest) {
    if (latest.status === "drafting" && !isStaleClaim(latest, now)) return { state: "drafting", note: FOLLOW_UP_DRAFTING_NOTE };
    // Ready but not offered above: made before unit 5.2, signed with the rep's name.
    if (isReady(latest)) return { state: "outdated", note: OUTDATED_DRAFT_NOTE };
    const failure: DraftFailure = latest.status === "drafting" ? "interrupted" : isDraftFailure(latest.failure) ? latest.failure : "error";
    return { state: "failed", note: failedNote(failure, willRetry(latest, now), FOLLOW_UP_DRAFT_FROM) };
  }
  if (!(await leadHasTranscript(reader, step.leadId))) return { state: "no_call", note: FOLLOW_UP_NO_CALL_NOTE };
  const [task] = await reader.select({ dueAt: tasks.dueAt }).from(tasks).where(eq(tasks.id, step.taskId)).limit(1);
  if (task && now < followUpDraftOpensAt(task.dueAt)) return { state: "scheduled", note: scheduledNote(followUpDraftOpensAt(task.dueAt)) };
  return { state: "drafting", note: FOLLOW_UP_DRAFTING_NOTE };
}

/**
 * The AI draft for any of the five email steps, or null for a key that has
 * none: the first email from its call (unit 3.7b), the other four from the
 * lead's history (this unit).
 */
export async function loadAiDraftForStep(
  reader: Reader,
  step: { taskId: string; leadId: string; key: FollowUpTemplateKey | null },
): Promise<StepAiDraft | null> {
  if (step.key === AI_DRAFT_TEMPLATE_KEY) return loadStepAiDraft(reader, step);
  if (isFollowUpDraftKey(step.key)) return loadFollowUpStepAiDraft(reader, step);
  // Unit 3.13 / R05: the meeting invite (`follow_up.meeting.invite`) has no draft: the calendar invite does that step.
  return null;
}

// --- The job ----------------------------------------------------------------------------------

export interface FollowUpDraftRunResult extends Record<string, unknown> {
  state: "off" | "ran";
  summary: string;
  /** Open steps of the four kinds looked at (in the drafting window, with work to do). */
  steps: number;
  drafted: number;
  failed: number;
  /** Steps whose lead has no usable transcript after all. */
  waiting: number;
  /** Steps whose lead may not be emailed right now. */
  blocked: number;
  /** Steps with a draft whose lead had nothing new after all. */
  unchanged: number;
}

interface Deps {
  db: Database;
  now?: () => Date;
  client?: AiDraftClient | null;
  log?: Pick<Console, "warn">;
  /** How many drafts this run may still make (the first emails go first), and when the run started. */
  maxDrafts?: number;
  started?: Date;
}

/**
 * The candidates: open steps of the drafted kinds on active tracks (the
 * second Email requested email, the nurture check-ins and, since unit 3.13,
 * the four meeting emails: `MEETING_DRAFT_STEPS`), due before
 * the end of tomorrow (US Eastern), on a lead with a call transcript, that
 * have something to do: no draft yet, a draft to retry, or a settled draft
 * whose lead has had a call or a received email change since it was last
 * looked at, or for a meeting email a change to the lead or its meetings
 * (`hasNewMaterial` then decides exactly). Leads in Trash, do not
 * call, do not email, Email allowed No or without a working email are left
 * out here (they would never be drafted, and would come back on every run).
 * Latest due first, at most `MAX_CANDIDATES`.
 */
async function followUpCandidates(db: Database, now: Date) {
  const d = alias(aiEmailDrafts, "d");
  const newer = alias(aiEmailDrafts, "d_newer");
  const checkedAt = sql`coalesce(${d.sourcesCheckedAt}, ${d.claimedAt}, ${d.createdAt})`;
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);
  const settled = or(
    eq(d.status, "ready"),
    and(eq(d.status, "failed"), or(eq(d.retryable, false), gte(d.attempts, MAX_ATTEMPTS))),
    and(eq(d.status, "drafting"), gte(d.attempts, MAX_ATTEMPTS), or(isNull(d.claimedAt), lte(d.claimedAt, staleBefore))),
  );
  const changedCall = db
    .select({ one: sql`1` })
    .from(calls)
    .where(and(eq(calls.leadId, tasks.leadId), eq(calls.missed, false), isNotNull(calls.aiTranscript), gt(calls.updatedAt, checkedAt)));
  const changedReply = db
    .select({ one: sql`1` })
    .from(receivedEmails)
    .where(and(eq(receivedEmails.leadId, tasks.leadId), gt(receivedEmails.updatedAt, checkedAt)));
  // Unit 3.13: for a meeting email, a change to the lead (its agreed time: a reschedule, Google Calendar's move, an
  // edit) or to one of its meetings (a new Meet link) since the row was looked at; `meetingChanged` decides exactly.
  const changedMeeting = db
    .select({ one: sql`1` })
    .from(meetings)
    .where(and(eq(meetings.leadId, tasks.leadId), gt(meetings.updatedAt, checkedAt)));
  const meetingMoved = sql`(${inArray(leadTracks.kind, ["meeting", "missed_meeting"])} and (${gt(leads.updatedAt, checkedAt)} or ${exists(changedMeeting)}))`;
  const isLatest = notExists(
    db
      .select({ one: sql`1` })
      .from(newer)
      .where(and(eq(newer.taskId, d.taskId), isNull(newer.callId), gt(newer.generation, d.generation))),
  );
  const nothingToDo = db
    .select({ one: sql`1` })
    .from(d)
    .where(
      and(
        eq(d.taskId, tasks.id),
        isNull(d.callId),
        isLatest,
        or(
          // Settled, and either at the last generation or nothing changed on the lead since.
          and(
            settled,
            or(gte(d.generation, MAX_GENERATIONS), and(notExists(changedCall), notExists(changedReply), not(meetingMoved))),
          ),
          // Another run is asking Claude now.
          and(eq(d.status, "drafting"), gt(d.claimedAt, staleBefore)),
          // A failure Anthropic caused, still in its back-off.
          and(eq(d.status, "failed"), eq(d.retryable, true), lt(d.attempts, MAX_ATTEMPTS), gt(d.updatedAt, retryBefore)),
        ),
      ),
    );
  const withTranscript = db
    .select({ one: sql`1` })
    .from(calls)
    .where(and(eq(calls.leadId, tasks.leadId), eq(calls.missed, false), usableTranscript));
  return db
    .select({
      taskId: tasks.id,
      leadId: tasks.leadId,
      ownerId: tasks.ownerId,
      dueAt: tasks.dueAt,
      trackStep: tasks.trackStep,
      kind: leadTracks.kind,
      variant: leadTracks.variant,
      trackStartedAt: leadTracks.createdAt,
    })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        eq(tasks.status, "open"),
        eq(leadTracks.status, "active"),
        // The lead-level reasons `mayEmail` refuses, so a step that may not be emailed doesn't come
        // back on every run and push others past the limit (`mayEmail` still decides, and also
        // checks a paused lead and an unsubscribed address).
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        // R06: no draft for a stopped contact (do not call, paused, or do not email).
        notEmailStopped(),
        ne(leads.emailAllowed, "no"),
        sql`btrim(coalesce(${leads.workingEmail}, '')) <> ''`,
        or(
          and(eq(leadTracks.kind, "email"), eq(tasks.trackStep, EMAIL_AGAIN_STEP_INDEX)),
          eq(leadTracks.kind, "nurture"),
          // Unit 3.13: the four meeting emails (never the invite, step 0 of Meeting booked).
          and(eq(leadTracks.kind, "meeting"), inArray(tasks.trackStep, [...MEETING_DRAFT_STEPS.meeting])),
          and(eq(leadTracks.kind, "missed_meeting"), inArray(tasks.trackStep, [...MEETING_DRAFT_STEPS.missed_meeting])),
        ),
        lt(tasks.dueAt, followUpDraftWindowEnd(now)),
        exists(withTranscript),
        notExists(nothingToDo),
      ),
    )
    .orderBy(desc(tasks.dueAt))
    .limit(MAX_CANDIDATES);
}

/** Up to when the job has looked at the lead for this row (so an unrelated change isn't looked at again). */
async function markChecked(db: Database, row: Pick<DraftRow, "id" | "updatedAt">, at: Date) {
  // `updated_at` is written back as it was (the column's $onUpdate would set it to now): it times a retry.
  await db.update(aiEmailDrafts).set({ sourcesCheckedAt: at, updatedAt: row.updatedAt }).where(eq(aiEmailDrafts.id, row.id));
}

/**
 * One run over the four kinds of step (see the module comment). Safe to
 * repeat: each step and generation is claimed by its row before Claude is
 * asked, so two runs or two instances never draft it twice.
 */
export async function runFollowUpDrafts(deps: Deps): Promise<FollowUpDraftRunResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const client = deps.client === undefined ? currentAiDraftClient() : deps.client;
  const result: FollowUpDraftRunResult = { state: "ran", summary: "", steps: 0, drafted: 0, failed: 0, waiting: 0, blocked: 0, unchanged: 0 };
  if (!client) return { ...result, state: "off", summary: "Off: AI drafting isn't set up on this server (ANTHROPIC_API_KEY isn't set)." };
  const started = deps.started ?? now();
  const maxDrafts = deps.maxDrafts ?? MAX_DRAFTS_PER_RUN;
  const steps = maxDrafts > 0 ? await followUpCandidates(db, now()) : [];
  result.steps = steps.length;
  for (const step of steps) {
    if (result.drafted + result.failed >= maxDrafts || now().getTime() - started.getTime() > RUN_BUDGET_MS) break;
    const def = step.trackStep === null ? null : trackStep(step.kind, step.variant as TrackVariant, step.trackStep);
    const key = def?.templateKey ?? null;
    if (!def || !isFollowUpDraftKey(key)) continue;

    const at = now();
    const [latest] = await db
      .select()
      .from(aiEmailDrafts)
      .where(and(eq(aiEmailDrafts.taskId, step.taskId), isNull(aiEmailDrafts.callId)))
      .orderBy(desc(aiEmailDrafts.generation))
      .limit(1);
    let plan: { kind: "new"; generation: number } | { kind: "retry"; row: DraftRow };
    if (!latest) plan = { kind: "new", generation: 1 };
    else if (latest.status === "drafting" && !isStaleClaim(latest, at)) continue;
    else if (willRetry(latest, at)) {
      if (latest.status === "failed" && at.getTime() - latest.updatedAt.getTime() < RETRY_AFTER_MS) continue;
      plan = { kind: "retry", row: latest };
    } else if (latest.generation >= MAX_GENERATIONS) {
      await markChecked(db, latest, at);
      continue;
    } else plan = { kind: "new", generation: latest.generation + 1 };

    const history = await loadLeadHistory(db, step.leadId);
    // Unit 3.13: the meeting a meeting email is about (its time, the Meet link, whether it was missed).
    const meeting = isMeetingDraftKey(key) ? await loadMeetingFacts(db, { leadId: step.leadId, key, trackStartedAt: step.trackStartedAt }) : null;
    if (!history.calls.length) {
      result.waiting++;
      if (latest) await markChecked(db, latest, at);
      continue;
    }
    if (latest && plan.kind === "new" && !hasNewMaterial(latest.sources, history, meeting)) {
      result.unchanged++;
      await markChecked(db, latest, at);
      continue;
    }
    const allowed = await mayEmail(db, step.leadId);
    if (!allowed.ok) {
      result.blocked++;
      continue;
    }
    const sources = sourcesOf(history, meeting);
    const claimed =
      plan.kind === "new"
        ? await claimNew(db, { taskId: step.taskId, leadId: step.leadId, key, generation: plan.generation }, sources, at)
        : await claimRetry(db, plan.row, sources, at);
    if (!claimed) continue;

    // Units 5.2 and 3.23: the signature the CRM adds (Hunza Khan, the company phone), never the rep's.
    const companyPhone = await loadCompanyPhone(db);
    const request = followUpDraftRequest({
      key,
      variant: step.variant,
      stepName: def.name,
      sendDate: followUpSendDate(step.dueAt, at),
      organizationName: allowed.lead.organizationName,
      contactFirstName: firstName(allowed.lead.personName),
      companyPhone: companyPhone ? formatPhone(companyPhone) : null,
      calls: history.calls.map((c) => ({
        startedAt: c.startedAt?.toISOString() ?? null,
        transcript: c.transcript.map((line) => ({ speaker: line.speaker, text: line.text })),
      })),
      sent: history.sent.map((e) => ({ sentAt: e.sentAt.toISOString(), subject: e.subject, body: e.bodyText })),
      replies: history.replies.map((r) => ({ receivedAt: r.receivedAt.toISOString(), subject: r.subject, body: r.bodyText })),
      meeting: meeting ? { when: meeting.when, link: meeting.link, missed: meeting.missed } : null,
    });
    if ((await askClaudeAndStore(db, client, request, claimed, { now, log })) === "ready") result.drafted++;
    else result.failed++;
    publishDraftChange(step.leadId, allowed.lead.assignedRepId, step.ownerId);
  }
  const parts = [
    `${result.drafted} drafted`,
    result.failed ? `${result.failed} failed` : null,
    result.waiting ? `${result.waiting} without a transcript` : null,
    result.blocked ? `${result.blocked} not emailable` : null,
    result.unchanged ? `${result.unchanged} with nothing new` : null,
  ];
  result.summary = result.steps ? parts.filter(Boolean).join(", ") + "." : "No follow-up email step is waiting for a draft.";
  return result;
}

/** Claims a step's next generation by inserting its row; null when another run got there first. */
async function claimNew(
  db: Database,
  step: { taskId: string; leadId: string; key: FollowUpDraftKey; generation: number },
  sources: AiDraftSources,
  at: Date,
): Promise<{ id: string; token: string } | null> {
  const token = randomUUID();
  const [inserted] = await db
    .insert(aiEmailDrafts)
    .values({
      leadId: step.leadId,
      callId: null,
      taskId: step.taskId,
      templateKey: step.key,
      generation: step.generation,
      sources,
      sourcesCheckedAt: at,
      status: "drafting",
      model: AI_MODEL_DRAFTS,
      attempts: 1,
      claimToken: token,
      claimedAt: at,
    })
    // The unique (task_id, generation) where call_id is null: of two runs, one inserts.
    .onConflictDoNothing()
    .returning({ id: aiEmailDrafts.id });
  return inserted ? { id: inserted.id, token } : null;
}

/** Takes a row again (a failure Anthropic caused, after its back-off, or a dead run's claim), with the material as it is now. */
async function claimRetry(db: Database, row: DraftRow, sources: AiDraftSources, at: Date): Promise<{ id: string; token: string } | null> {
  const token = randomUUID();
  const retryBefore = new Date(at.getTime() - RETRY_AFTER_MS);
  const staleBefore = new Date(at.getTime() - STALE_CLAIM_MS);
  // One conditional UPDATE: of two runs retrying at once, exactly one gets the row back.
  const [retaken] = await db
    .update(aiEmailDrafts)
    .set({
      status: "drafting",
      sources,
      sourcesCheckedAt: at,
      attempts: sql`${aiEmailDrafts.attempts} + 1`,
      claimToken: token,
      claimedAt: at,
      failure: null,
      retryable: false,
      updatedAt: at,
    })
    .where(
      and(
        eq(aiEmailDrafts.id, row.id),
        lt(aiEmailDrafts.attempts, MAX_ATTEMPTS),
        or(
          and(eq(aiEmailDrafts.status, "failed"), eq(aiEmailDrafts.retryable, true), lte(aiEmailDrafts.updatedAt, retryBefore)),
          and(eq(aiEmailDrafts.status, "drafting"), or(isNull(aiEmailDrafts.claimedAt), lte(aiEmailDrafts.claimedAt, staleBefore))),
        ),
      ),
    )
    .returning({ id: aiEmailDrafts.id });
  return retaken ? { id: retaken.id, token } : null;
}

// --- The scheduled job: both kinds ------------------------------------------------------------

export interface AllAiDraftsRunResult extends Record<string, unknown> {
  state: "off" | "ran";
  summary: string;
  firstEmails: AiDraftRunResult;
  followUps: FollowUpDraftRunResult;
}

/**
 * The `ai_draft.make` job: Email requested's first emails first (they are due
 * within 15 minutes), then the other four with what is left of the run's
 * budget (at most `MAX_DRAFTS_PER_RUN` drafts and `RUN_BUDGET_MS` in all).
 */
export async function runAllAiDrafts(deps: Omit<Deps, "maxDrafts" | "started">): Promise<AllAiDraftsRunResult> {
  const now = deps.now ?? (() => new Date());
  const started = now();
  const firstEmails = await runAiDrafts(deps);
  const left = Math.max(0, MAX_DRAFTS_PER_RUN - firstEmails.drafted - firstEmails.failed);
  const followUps = await runFollowUpDrafts({ ...deps, now, started, maxDrafts: left });
  if (firstEmails.state === "off") return { state: "off", summary: firstEmails.summary, firstEmails, followUps };
  return { state: "ran", summary: `First emails: ${firstEmails.summary} Follow-up emails: ${followUps.summary}`, firstEmails, followUps };
}
