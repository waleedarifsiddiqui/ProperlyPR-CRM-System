import { randomUUID } from "node:crypto";
import { APIError } from "@anthropic-ai/sdk";
import type Anthropic from "@anthropic-ai/sdk";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { callScores, callScriptSheets, callScripts, calls, leadContacts, leads, organizations, type CallScoreSent } from "@/db/schema";
import { AI_MODEL_CALL_SCORING } from "@/lib/ai-models";
import { readSnapshot, readTicked } from "@/lib/call-scripts";
import {
  COACHING_NOT_CONFIGURED_NOTE,
  COACHING_PENDING_NOTE,
  COACHING_SKIPPED_NOTE,
  coachingFailedNote,
  coachingRetryNote,
  computeTalkShare,
  MIN_TRANSCRIPT_WORDS,
  parseScoringAnswer,
  SCORING_FAILURE_TEXT,
  SCORING_MAX_TOKENS,
  SCORING_SCHEMA,
  SCORING_SYSTEM_PROMPT,
  scoringUserMessage,
  transcriptWordCount,
  type CallCoaching,
  type ScoredCall,
  type ScoringFailure,
  type ScoringLeadDetails,
  type ScoringQuestion,
  type TimelineCoaching,
} from "@/lib/call-scoring";
import { classifyApiError, currentAiDraftClient, type AiDraftClient } from "./ai-draft";
import type { CurrentUser } from "./auth";
import { loadCallChange } from "./call-audience";
import { scriptForCallAt } from "./call-scripts";
import { publishCallChanged } from "./events";

/**
 * AI call scoring and coaching (unit 4.6; done rules docs/done/call-scoring.md
 * 1-5; docs/architecture.md, "Call scoring (unit 4.6)"). The prompt, how the
 * answer is read, the talk share and the block's words are pure, in
 * src/lib/call-scoring.ts.
 *
 * **When (rule 1).** A scheduled job (`call_score.make`, every 30 s,
 * src/server/job-list.ts), not JustCall's webhook: each run picks up calls
 * whose transcript (`calls.ai_transcript`) has arrived, with a known lead or
 * agent, that have no score yet, newest transcript first. Missed incoming
 * calls aren't scored (nobody from ProperlyPR spoke), nor calls whose
 * transcript arrived more than `SCORE_WINDOW_MS` ago (so turning this on
 * doesn't send months of old calls; open question 882). A call already
 * claimed is always finished, whatever its age. At most `MAX_SENDS_PER_RUN`
 * calls go to Claude per run.
 *
 * **Once per call.** `call_scores.call_id` is unique: a run claims a call by
 * inserting its row (`pending`, with a claim token) before anything is sent,
 * so two runs or two instances never both send it. A failed attempt leaves the
 * row `pending` with the error, tried again after `RETRY_AFTER_MS`; the third
 * failure makes it `failed`. A claim left by a run that died is retaken after
 * `STALE_CLAIM_MS`. A transcript under `MIN_TRANSCRIPT_WORDS` words is
 * `skipped` and nothing is sent.
 *
 * **What is sent (rule 3)**: that call's transcript, redacted, and the
 * script's questions and objection names (src/lib/call-scoring.ts says
 * exactly what). The questions are the rep's 3.11 tick sheet on the call (its
 * snapshot), else the script that would have shown for that call
 * (`scriptForCallAt`), else none: the call is still summarised and the block
 * says "No script for this call". What was sent is recorded on the row
 * (`sent`, `sent_at`); failures are logged as the row id and the failure kind,
 * never the transcript or Claude's text.
 *
 * **Hands off the lead (rule 3).** The job writes only `call_scores` and then
 * publishes `call.changed` (ids only) so an open Calls panel reloads. No
 * status, task, tag, timeline row, notification or email; nothing is started.
 *
 * **Who sees it (rule 2).** `loadCallCoaching`: the call's rep (the CRM user
 * who is the call's agent) and admins. Anyone else who may see the call (a
 * rep on an unassigned lead's call someone else made) gets nothing.
 */

/** How often the job runs (plus at most one 10 s tick). */
export const CALL_SCORE_INTERVAL_MS = 30_000;
/** Longer than a run can take (three requests, each at most two 45 s tries). */
export const CALL_SCORE_LEASE_MS = 10 * 60_000;
export const CALL_SCORE_JOB = "call_score.make";
/** A run sends at most this many calls to Claude, and starts none after `RUN_BUDGET_MS`. */
export const MAX_SENDS_PER_RUN = 3;
export const RUN_BUDGET_MS = 120_000;
/** Calls looked at per run (skips cost nothing, so a run may skip more than it sends). */
const CANDIDATES_PER_RUN = 20;
/** Calls whose transcript arrived longer ago than this aren't scored (open question 882). */
export const SCORE_WINDOW_MS = 7 * 24 * 60 * 60_000;
export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 2 * 60_000;
export const STALE_CLAIM_MS = 5 * 60_000;
export const TOO_SHORT_ERROR = "too short to score";

type ScoreRow = typeof callScores.$inferSelect;

interface Candidate {
  id: string;
  leadId: string | null;
  agentUserId: string | null;
  startedAt: Date | null;
  direction: string | null;
  /** The call's other party's number (ten digits), taken out of the transcript too. */
  contactPhone: string | null;
  aiTranscript: NonNullable<(typeof calls.$inferSelect)["aiTranscript"]>;
  aiReportAt: Date | null;
  scoreId: string | null;
  scoreAttempts: number | null;
  scoreClaimToken: string | null;
  scoreError: string | null;
}

/** Calls waiting for a score (or another try), newest transcript first. */
async function candidates(db: Database, now: Date): Promise<Candidate[]> {
  const arrived = sql`coalesce(${calls.aiReportAt}, ${calls.createdAt})`;
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
  const rows = await db
    .select({
      id: calls.id,
      leadId: calls.leadId,
      agentUserId: calls.agentUserId,
      startedAt: calls.startedAt,
      direction: calls.direction,
      contactPhone: calls.contactPhone,
      aiTranscript: calls.aiTranscript,
      aiReportAt: calls.aiReportAt,
      scoreId: callScores.id,
      scoreAttempts: callScores.attempts,
      scoreClaimToken: callScores.claimToken,
      scoreError: callScores.error,
    })
    .from(calls)
    .leftJoin(callScores, eq(callScores.callId, calls.id))
    .where(
      and(
        isNotNull(calls.aiTranscript),
        or(
          // A call not looked at yet: only within the window, not missed, with a lead or a known agent.
          and(
            isNull(callScores.id),
            eq(calls.missed, false),
            or(isNotNull(calls.leadId), isNotNull(calls.agentUserId)),
            gte(arrived, new Date(now.getTime() - SCORE_WINDOW_MS)),
          ),
          // One already claimed is always finished (tried again, or failed for good), whatever its age.
          and(
            eq(callScores.status, "pending"),
            or(
              and(isNull(callScores.claimToken), lte(callScores.updatedAt, retryBefore)),
              and(isNotNull(callScores.claimToken), or(isNull(callScores.claimedAt), lte(callScores.claimedAt, staleBefore))),
            ),
          ),
        ),
      ),
    )
    .orderBy(desc(arrived), desc(calls.id))
    .limit(CANDIDATES_PER_RUN);
  return rows.filter((r): r is Candidate => Array.isArray(r.aiTranscript));
}

/**
 * Claims the call: a new `pending` row, or the existing one when it may be
 * tried again (one conditional UPDATE, so of two runs exactly one gets it).
 * Null when another run has it or it is settled.
 */
async function claim(db: Database, call: Candidate, now: Date): Promise<{ id: string; token: string; attempts: number } | null> {
  const token = randomUUID();
  const [inserted] = await db
    .insert(callScores)
    .values({
      callId: call.id,
      leadId: call.leadId,
      userId: call.agentUserId,
      status: "pending",
      attempts: 1,
      claimToken: token,
      claimedAt: now,
    })
    .onConflictDoNothing({ target: callScores.callId })
    .returning({ id: callScores.id, attempts: callScores.attempts });
  if (inserted) return { id: inserted.id, token, attempts: inserted.attempts };
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
  const [retaken] = await db
    .update(callScores)
    .set({
      attempts: sql`least(${callScores.attempts} + 1, ${MAX_ATTEMPTS})`,
      leadId: call.leadId,
      userId: call.agentUserId,
      claimToken: token,
      claimedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(callScores.callId, call.id),
        eq(callScores.status, "pending"),
        lt(callScores.attempts, MAX_ATTEMPTS),
        or(
          and(isNull(callScores.claimToken), lte(callScores.updatedAt, retryBefore)),
          and(isNotNull(callScores.claimToken), or(isNull(callScores.claimedAt), lte(callScores.claimedAt, staleBefore))),
        ),
      ),
    )
    .returning({ id: callScores.id, attempts: callScores.attempts });
  return retaken ? { id: retaken.id, token, attempts: retaken.attempts } : null;
}

/** A run that died on the last attempt left its claim: the score is failed for good. */
async function failAbandoned(db: Database, call: Candidate, now: Date): Promise<boolean> {
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
  const done = await db
    .update(callScores)
    .set({ status: "failed", error: call.scoreError ?? SCORING_FAILURE_TEXT.interrupted, claimToken: null, updatedAt: now })
    .where(
      and(
        eq(callScores.callId, call.id),
        eq(callScores.status, "pending"),
        gte(callScores.attempts, MAX_ATTEMPTS),
        or(isNull(callScores.claimToken), isNull(callScores.claimedAt), lte(callScores.claimedAt, staleBefore)),
      ),
    )
    .returning({ id: callScores.id });
  return done.length > 0;
}

interface ScriptForScore {
  source: "sheet" | "script" | "none";
  scriptName: string | null;
  questions: ScoringQuestion[];
  objectionNames: string[];
}

/** The questions to score against: the rep's tick sheet on the call, else the script that applied then, else none. */
async function scriptFor(db: Database, call: Candidate): Promise<ScriptForScore> {
  const [sheet] = await db
    .select({ snapshot: callScriptSheets.scriptSnapshot, scriptId: callScriptSheets.scriptId })
    .from(callScriptSheets)
    .where(eq(callScriptSheets.callId, call.id))
    .orderBy(desc(callScriptSheets.updatedAt))
    .limit(1);
  if (sheet) {
    const snapshot = readSnapshot(sheet.snapshot);
    let objectionNames: string[] = [];
    if (sheet.scriptId) {
      const [script] = await db.select({ objections: callScripts.objections }).from(callScripts).where(eq(callScripts.id, sheet.scriptId)).limit(1);
      objectionNames = objectionNamesOf(script?.objections);
    }
    return { source: "sheet", scriptName: snapshot.scriptName, questions: snapshot.questions.map((q) => ({ id: q.id, text: q.text })), objectionNames };
  }
  if (call.leadId && call.startedAt) {
    const found = await scriptForCallAt(db, { leadId: call.leadId, at: call.startedAt, inbound: call.direction === "incoming" });
    if (found) {
      const questions = (Array.isArray(found.script.questions) ? found.script.questions : [])
        .filter((q) => q && typeof q.id === "string" && typeof q.text === "string" && q.text.trim())
        .map((q) => ({ id: q.id, text: q.text }));
      return { source: "script", scriptName: found.script.name, questions, objectionNames: objectionNamesOf(found.script.objections) };
    }
  }
  return { source: "none", scriptName: null, questions: [], objectionNames: [] };
}

function objectionNamesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((o) => (o && typeof o === "object" && typeof (o as { objection?: unknown }).objection === "string" ? (o as { objection: string }).objection.trim() : ""))
    .filter(Boolean);
}

/**
 * The lead's names, phones and emails, read only to take them out of the
 * transcript (never sent). Batch 9 merge (unit 3.10, several contacts): every
 * contact of the lead (`lead_contacts`), not only the primary mirrored on the
 * lead, plus the call's own number.
 */
async function leadDetailsFor(db: Database, call: Pick<Candidate, "leadId" | "contactPhone">): Promise<ScoringLeadDetails> {
  const phones = call.contactPhone ? [call.contactPhone] : [];
  if (!call.leadId) return { contactNames: [], organizationName: null, phones, emails: [] };
  const [[row], contacts] = await Promise.all([
    db
      .select({
        personName: leads.personName,
        phone: leads.phone,
        workingEmail: leads.workingEmail,
        publishedEmail: leads.publishedEmailCandidate,
        organizationName: organizations.name,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, call.leadId))
      .limit(1),
    db
      .select({ name: leadContacts.name, phone: leadContacts.phone, email: leadContacts.email })
      .from(leadContacts)
      .where(eq(leadContacts.leadId, call.leadId)),
  ]);
  const present = (values: (string | null | undefined)[]) => values.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return {
    contactNames: present([row?.personName, ...contacts.map((c) => c.name)]),
    organizationName: row?.organizationName ?? null,
    phones: present([...phones, row?.phone, ...contacts.map((c) => c.phone)]),
    emails: present([row?.workingEmail, row?.publishedEmail, ...contacts.map((c) => c.email)]),
  };
}

/** The one Messages request for a call (exported so what leaves the CRM can be read whole). */
export function scoringRequest(userMessage: string): Anthropic.MessageCreateParamsNonStreaming {
  return {
    // Unit 3.37: the scoring model (Claude Haiku 5.5 unless overridden), not the drafts'. The shape is unchanged:
    // Haiku 5.5 also thinks adaptively by default, takes `effort` and JSON-schema output, and wants no
    // temperature/top_p/top_k (Anthropic's model and structured-outputs pages, checked 2027-01-01).
    model: AI_MODEL_CALL_SCORING,
    max_tokens: SCORING_MAX_TOKENS,
    // No `thinking`: the model thinks adaptively. No temperature/top_p/top_k.
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCORING_SCHEMA } },
    system: SCORING_SYSTEM_PROMPT,
    messages: [{ role: "user", content: userMessage }],
  };
}

export interface CallScoreRunResult extends Record<string, unknown> {
  state: "off" | "ran";
  summary: string;
  scored: number;
  skipped: number;
  /** Attempts that failed this run (tried again later, or failed for good on the third). */
  failed: number;
}

interface Deps {
  db: Database;
  now?: () => Date;
  client?: AiDraftClient | null;
  log?: Pick<Console, "warn">;
}

/** One run of the job (see the module comment). Safe to repeat. */
export async function runCallScoring(deps: Deps): Promise<CallScoreRunResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const client = deps.client === undefined ? currentAiDraftClient() : deps.client;
  const result: CallScoreRunResult = { state: "ran", summary: "", scored: 0, skipped: 0, failed: 0 };
  if (!client) return { ...result, state: "off", summary: "Off: call scoring isn't set up on this server (ANTHROPIC_API_KEY isn't set)." };

  const started = now();
  const list = await candidates(db, started);
  for (const call of list) {
    if (result.scored + result.failed >= MAX_SENDS_PER_RUN || now().getTime() - started.getTime() > RUN_BUDGET_MS) break;
    if (call.scoreId && (call.scoreAttempts ?? 0) >= MAX_ATTEMPTS) {
      if (await failAbandoned(db, call, now())) publish(db, call.id);
      continue;
    }
    const claimed = await claim(db, call, now());
    if (!claimed) continue;
    const mine = and(eq(callScores.id, claimed.id), eq(callScores.claimToken, claimed.token));

    // Too short: settled without sending anything.
    if (transcriptWordCount(call.aiTranscript) < MIN_TRANSCRIPT_WORDS) {
      await db
        .update(callScores)
        .set({ status: "skipped", error: TOO_SHORT_ERROR, claimToken: null, scoredAt: now(), updatedAt: now() })
        .where(mine);
      result.skipped++;
      publish(db, call.id);
      continue;
    }

    const script = await scriptFor(db, call);
    const message = scoringUserMessage({
      transcript: call.aiTranscript,
      questions: script.questions,
      objectionNames: script.objectionNames,
      leadNames: await leadDetailsFor(db, call),
    });
    const sent: CallScoreSent = {
      transcriptAt: call.aiReportAt?.toISOString() ?? null,
      transcriptLines: message.lines,
      truncated: message.truncated,
      scriptSource: script.source,
      scriptName: script.scriptName,
      questionIds: script.questions.map((q) => q.id),
      objections: script.objectionNames.length,
    };
    await db.update(callScores).set({ sent, sentAt: now(), model: AI_MODEL_CALL_SCORING, updatedAt: now() }).where(mine);

    let outcome: { ok: true; score: ScoredCall; model: string } | { ok: false; failure: ScoringFailure };
    try {
      const answer = await client.createMessage(scoringRequest(message.text));
      const parsed = parseScoringAnswer(answer, script.questions);
      outcome = parsed.ok ? { ok: true, score: parsed.score, model: answer.model ?? AI_MODEL_CALL_SCORING } : { ok: false, failure: parsed.failure };
      if (!parsed.ok) log.warn(`Call scoring: no usable answer for score ${claimed.id} (${parsed.failure}, stop reason ${answer.stop_reason ?? "none"}).`);
    } catch (error) {
      outcome = { ok: false, failure: classifyApiError(error) };
      // The error's kind only: never the transcript, the prompt or Anthropic's text.
      log.warn(
        `Call scoring: the Claude API request failed for score ${claimed.id} (${outcome.failure}${error instanceof APIError && error.status ? `, HTTP ${error.status}` : ""}).`,
      );
    }

    const finishedAt = now();
    if (outcome.ok) {
      const score = outcome.score;
      const talk = computeTalkShare(call.aiTranscript, score.repSpeaker);
      await db
        .update(callScores)
        .set({
          status: "done",
          summary: score.summary,
          objections: score.objections,
          questions: score.questions,
          questionsAsked: score.questions.filter((q) => q.asked).length,
          questionsTotal: score.questions.length,
          scriptSource: script.source,
          scriptName: script.scriptName,
          repSpeaker: score.repSpeaker,
          talkSeconds: talk?.talkSeconds ?? null,
          listenSeconds: talk?.listenSeconds ?? null,
          talkRatio: talk?.ratio ?? null,
          talkBasis: talk?.basis ?? null,
          model: outcome.model,
          error: null,
          claimToken: null,
          scoredAt: finishedAt,
          updatedAt: finishedAt,
        })
        .where(mine);
      result.scored++;
    } else {
      const last = claimed.attempts >= MAX_ATTEMPTS;
      await db
        .update(callScores)
        .set({ status: last ? "failed" : "pending", error: SCORING_FAILURE_TEXT[outcome.failure], claimToken: null, updatedAt: finishedAt })
        .where(mine);
      result.failed++;
    }
    publish(db, call.id);
  }
  const parts = [`scored ${result.scored}`, `skipped ${result.skipped}`, result.failed ? `failed ${result.failed}` : null];
  result.summary = list.length ? parts.filter(Boolean).join(", ") : "No call is waiting for a score.";
  return result;
}

/** Open Calls panels and lists reload (the event carries ids only); a failure here never fails the run. */
function publish(db: Database, callId: string): void {
  void loadCallChange(db, callId)
    .then((change) => {
      if (change) publishCallChanged(change);
    })
    .catch((error: unknown) => console.warn("Call scoring: the change wasn't published", error instanceof Error ? error.name : "error"));
}

// --- What the call's Coaching block shows ------------------------------------------------

/** Whether this person may see a call's coaching: admins, and the CRM user who made or took the call. */
export function maySeeCoaching(user: Pick<CurrentUser, "id" | "role">, agentUserId: string | null): boolean {
  return user.role === "admin" || (agentUserId !== null && agentUserId === user.id);
}

export interface CoachingCall {
  id: string;
  agentUserId: string | null;
  missed: boolean;
  leadId: string | null;
  hasTranscript: boolean;
  /** When the transcript arrived (`ai_report_at`, else the call's row). */
  transcriptArrivedAt: Date;
}

/**
 * The Coaching block of each call this person may see coaching for (see
 * `maySeeCoaching`); calls missing from the map show no block: another rep's
 * call, no transcript, a missed call, or one the job never picks up (no lead
 * or agent, or its transcript arrived before the window).
 */
export async function loadCallCoaching(
  db: Database,
  user: Pick<CurrentUser, "id" | "role">,
  list: readonly CoachingCall[],
  { configured = currentAiDraftClient() !== null, now = new Date() }: { configured?: boolean; now?: Date } = {},
): Promise<Map<string, CallCoaching>> {
  const out = new Map<string, CallCoaching>();
  const eligible = list.filter((c) => c.hasTranscript && !c.missed && maySeeCoaching(user, c.agentUserId));
  if (!eligible.length) return out;
  const ids = eligible.map((c) => c.id);
  const [rows, sheets] = await Promise.all([
    db.select().from(callScores).where(inArray(callScores.callId, ids)),
    db
      .select({ callId: callScriptSheets.callId, ticked: callScriptSheets.ticked, updatedAt: callScriptSheets.updatedAt })
      .from(callScriptSheets)
      .where(inArray(callScriptSheets.callId, ids))
      .orderBy(callScriptSheets.updatedAt),
  ]);
  const byCall = new Map(rows.map((r) => [r.callId, r]));
  const ticks = new Map<string, Set<string>>();
  for (const s of sheets) if (s.callId) ticks.set(s.callId, new Set(readTicked(s.ticked)));
  const windowStart = now.getTime() - SCORE_WINDOW_MS;
  for (const call of eligible) {
    const row = byCall.get(call.id);
    if (!row) {
      const picked = (call.leadId !== null || call.agentUserId !== null) && call.transcriptArrivedAt.getTime() >= windowStart;
      if (!picked) continue;
      out.set(call.id, configured ? { state: "pending", note: COACHING_PENDING_NOTE } : { state: "not_configured", note: COACHING_NOT_CONFIGURED_NOTE });
      continue;
    }
    out.set(call.id, coachingView(row, ticks.get(call.id) ?? null, call.agentUserId === user.id, configured));
  }
  return out;
}

function coachingView(row: ScoreRow, repTicks: Set<string> | null, viewerIsAgent: boolean, configured: boolean): CallCoaching {
  switch (row.status) {
    case "skipped":
      return { state: "skipped", note: COACHING_SKIPPED_NOTE };
    case "failed":
      return { state: "failed", note: coachingFailedNote(row.error) };
    case "pending":
      if (!configured) return { state: "not_configured", note: COACHING_NOT_CONFIGURED_NOTE };
      return { state: "pending", note: row.error ? coachingRetryNote(row.error) : COACHING_PENDING_NOTE };
    case "done": {
      const fromSheet = row.scriptSource === "sheet";
      const questions = (Array.isArray(row.questions) ? row.questions : []).map((q) => ({
        text: q.text,
        asked: q.asked === true,
        evidence: typeof q.evidence === "string" && q.evidence ? q.evidence : null,
        repTicked: fromSheet && repTicks ? repTicks.has(q.id) : null,
      }));
      return {
        state: "done",
        summary: row.summary ?? "",
        objections: (Array.isArray(row.objections) ? row.objections : []).map((o) => ({ objection: o.objection, handled: o.how_it_was_handled })),
        questions,
        asked: row.questionsAsked,
        total: row.questionsTotal,
        scriptName: row.scriptSource === "none" ? null : row.scriptName,
        talkShare: row.talkRatio === null ? null : Number(row.talkRatio),
        talkBasis: row.talkBasis,
        scoredAt: (row.scoredAt ?? row.updatedAt).toISOString(),
        viewerIsAgent,
      };
    }
  }
}

/** How far before a call its "Call started" timeline row may be (as the call script's sheets, unit 3.11). */
const TIMELINE_WINDOW_MS = 2 * 60 * 60_000;
/** Clock differences between JustCall and the CRM. */
const TIMELINE_SLACK_MS = 2 * 60_000;

/**
 * The record's timeline: a scored call's coaching in short under its "Call
 * started" row (`justcall_call`, a call started from the CRM): the newest
 * such row by the call's agent at or before the call's start (plus the
 * slack), at most two hours before it. Only for the call's rep and admins
 * (`maySeeCoaching`); the full notes are on the call in the Calls panel.
 */
export async function loadTimelineCoaching(
  db: Database,
  user: Pick<CurrentUser, "id" | "role">,
  leadId: string,
  callStarted: { id: string; changedById: string | null; at: Date }[],
): Promise<Map<string, TimelineCoaching>> {
  const out = new Map<string, TimelineCoaching>();
  if (!callStarted.length) return out;
  const rows = await db
    .select({
      agentUserId: calls.agentUserId,
      startedAt: calls.startedAt,
      asked: callScores.questionsAsked,
      total: callScores.questionsTotal,
      ratio: callScores.talkRatio,
    })
    .from(callScores)
    .innerJoin(calls, eq(callScores.callId, calls.id))
    .where(and(eq(calls.leadId, leadId), eq(callScores.status, "done"), isNotNull(calls.startedAt), isNotNull(calls.agentUserId)))
    .orderBy(desc(calls.startedAt))
    .limit(100);
  for (const call of rows) {
    if (!call.startedAt || !maySeeCoaching(user, call.agentUserId)) continue;
    const latest = call.startedAt.getTime() + TIMELINE_SLACK_MS;
    const earliest = call.startedAt.getTime() - TIMELINE_WINDOW_MS;
    let best: { id: string; at: number } | null = null;
    for (const row of callStarted) {
      const at = row.at.getTime();
      if (row.changedById !== call.agentUserId || at > latest || at < earliest) continue;
      if (!best || at > best.at) best = { id: row.id, at };
    }
    if (!best || out.has(best.id)) continue;
    out.set(best.id, {
      asked: call.asked,
      total: call.total,
      talkShare: call.ratio === null ? null : Number(call.ratio),
      viewerIsAgent: call.agentUserId === user.id,
    });
  }
  return out;
}
