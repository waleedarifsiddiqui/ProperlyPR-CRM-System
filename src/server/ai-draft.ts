import { randomUUID } from "node:crypto";
import Anthropic, { APIConnectionError, APIConnectionTimeoutError, APIError } from "@anthropic-ai/sdk";
import { and, desc, eq, gte, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { aiEmailDrafts, calls, leads, leadTracks, organizations, tasks } from "@/db/schema";
import {
  AI_DRAFT_MAX_TOKENS,
  BLOCKED_NOTE,
  DRAFT_SCHEMA,
  DRAFT_SYSTEM_PROMPT,
  DRAFTING_NOTE,
  draftUserMessage,
  failedNote,
  isDraftFailure,
  isSignedByRep,
  NO_CALL_NOTE,
  NOT_CONFIGURED_NOTE,
  OUTDATED_DRAFT_NOTE,
  parseDraftAnswer,
  readyNote,
  RETRYABLE_FAILURES,
  waitingNote,
  type DraftAnswer,
  type DraftFailure,
  type StepAiDraft,
} from "@/lib/ai-draft";
import { AI_MODEL_DRAFTS } from "@/lib/ai-models";
import { firstName } from "@/lib/email-templates";
import { formatPhone } from "@/lib/phone";
import { loadCompanyPhone } from "./company-settings";
import { DoNotCallError, DoNotEmailError, NotFoundError } from "./errors";
import type { Tx } from "./leads";
import { assertAddressNotUnsubscribed, assertEmailAllowed } from "./outreach";
import { publishTaskChange } from "./tasks";
import { areTestRoutesEnabled } from "./test-routes";

/**
 * The AI email draft from a JustCall call's transcript (unit 3.7b; done rule
 * `docs/done/follow-up.md` 9; docs/architecture.md, "AI email draft (unit
 * 3.7b)"). The wording, the prompt and how Claude's answer is read are pure,
 * in src/lib/ai-draft.ts.
 *
 * **Where the draft is made: a scheduled job** (`ai_draft.make`, every 30 s,
 * src/server/job-list.ts), not the JustCall webhook and not the compose
 * panel. Each run looks at the open "Send the email within 15 min" steps of
 * Email requested tracks (the first email), finds the call the outcome was
 * logged for (`findStepCall`), and, once that call's transcript has arrived,
 * asks Claude for the email. So the webhook's transaction and answer never
 * wait for Anthropic, the transcript and the outcome may arrive in either
 * order, a server restart catches up on its first tick, and a slow or busy
 * API is tried again by a later run. The draft is usually ready a minute or
 * two after the later of the two (rule 9's "within 15 minutes, subject to
 * when JustCall delivers the transcript").
 *
 * **Once per transcript.** `ai_email_drafts.call_id` is unique: a run claims
 * the call by inserting its row (`drafting`, with a claim token) before
 * Claude is asked, so two runs or two instances can never both draft it.
 * Only a claim left behind by a run that died (older than `STALE_CLAIM_MS`)
 * or a failure Anthropic caused (busy, timeout) is taken again, at most
 * `MAX_ATTEMPTS` times in all. A step that was already completed (or
 * cancelled) is never looked at, so a transcript arriving after it produces
 * nothing.
 *
 * **What leaves the CRM** (only to Anthropic, only for the draft): the
 * transcript, the call's date, the organization's name, the contact's first
 * name, and the signature the CRM adds under it (`draftUserMessage`; unit
 * 3.23: Hunza Khan, ProperlyPR, the company phone; never the rep). A lead that
 * may not be emailed (do not call, outreach paused, do not email, Email
 * allowed No, an unsubscribed address, no working email, Trash) sends
 * nothing: it is skipped until that changes. Failures are logged without the
 * transcript or the draft.
 *
 * **Nothing is sent.** The draft only fills the step's compose panel
 * (`loadStepAiDraft`, through src/server/step-email.ts); the rep edits it or
 * goes back to the template, and presses Send.
 *
 * **The other four follow-up emails** (unit 3.7b-2, done rule 9a: the second
 * Email requested email and the nurture check-ins) are drafted by the same
 * job from the lead's transcripts, emails and replies, in
 * src/server/ai-draft-follow-up.ts, with this module's client, checks and
 * `askClaudeAndStore`. This module's own functions handle only the first
 * email (rows with a `call_id`).
 */

type Reader = Database | Tx;

/** Anthropic's API, pinned so no environment variable can send the transcript anywhere else. */
export const ANTHROPIC_API_URL = "https://api.anthropic.com";
/** One request's limit; the SDK retries a busy or unreachable API once more within it. */
export const AI_DRAFT_TIMEOUT_MS = 45_000;
export const AI_DRAFT_MAX_RETRIES = 1;
/** How often the job runs (plus at most one 10 s tick). */
export const AI_DRAFT_INTERVAL_MS = 30_000;
/** Longer than a run can take (a few drafts, each at most two 45 s requests). */
export const AI_DRAFT_LEASE_MS = 10 * 60_000;
export const AI_DRAFT_JOB = "ai_draft.make";
/** A run drafts at most this many emails, and starts none after `RUN_BUDGET_MS`, so it doesn't hold up the timer's other jobs. */
export const MAX_DRAFTS_PER_RUN = 3;
export const RUN_BUDGET_MS = 120_000;
/** Steps older than this aren't looked at any more (an email step is due 15 minutes after the call). */
export const STEP_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A claim this old belongs to a run that died; it may be taken again. */
export const STALE_CLAIM_MS = 5 * 60_000;
/** A retryable failure is tried again after this long. */
export const RETRY_AFTER_MS = 2 * 60_000;
export const MAX_ATTEMPTS = 3;
/** The call an outcome logged in the CRM is for: the lead's latest call before it, within this long. */
export const CALL_LOOKBACK_MS = 12 * 60 * 60_000;
/** Clock differences between JustCall and the CRM. */
const CALL_SKEW_MS = 2 * 60_000;

/** The template key of the one step an AI draft is made for: Email requested's first email. */
export const AI_DRAFT_TEMPLATE_KEY = "follow_up.email_requested.first";

// --- The Claude client ---------------------------------------------------------------------

/** Per-request limits (unit 5.2: a draft asked for in the compose panel waits once, for less). */
export interface AiDraftRequestOptions {
  timeout?: number;
  maxRetries?: number;
}

/** What the CRM asks of the Claude API: one non-streaming Messages request. */
export interface AiDraftClient {
  createMessage(params: Anthropic.MessageCreateParamsNonStreaming, options?: AiDraftRequestOptions): Promise<DraftAnswer & { model?: string }>;
}

type Env = Partial<Record<string, string | undefined>>;

/**
 * The client from the environment, or null when `ANTHROPIC_API_KEY` isn't
 * set (AI drafting "not configured": the template is used and the step says
 * so). `ANTHROPIC_API_BASE_URL` points it at the end-to-end tests' fake
 * (src/app/api/test/anthropic), honoured only where the test routes are on;
 * otherwise the base URL is always Anthropic's own, whatever else is set.
 */
export function aiDraftClientFromEnv(env: Env = process.env): AiDraftClient | null {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;
  const anthropic = new Anthropic({ apiKey, baseURL: aiDraftBaseUrl(env), timeout: AI_DRAFT_TIMEOUT_MS, maxRetries: AI_DRAFT_MAX_RETRIES });
  return { createMessage: (params, options) => anthropic.messages.create(params, options) };
}

/** Where the client sends requests: Anthropic's API, or the e2e fake only where the test routes are on. */
export function aiDraftBaseUrl(env: Env = process.env): string {
  const override = env.ANTHROPIC_API_BASE_URL?.trim();
  return override && areTestRoutesEnabled(env) ? override.replace(/\/+$/, "") : ANTHROPIC_API_URL;
}

type ClientFactory = () => AiDraftClient | null;

/** The environment's client, made once per key and address (panels ask on every load whether drafting is set up). */
let envClient: { cacheKey: string; client: AiDraftClient } | null = null;
const envClientFactory: ClientFactory = () => {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;
  const cacheKey = `${apiKey}\n${aiDraftBaseUrl()}`;
  if (envClient?.cacheKey !== cacheKey) {
    const client = aiDraftClientFromEnv();
    if (!client) return null;
    envClient = { cacheKey, client };
  }
  return envClient.client;
};
let clientFactory: ClientFactory = envClientFactory;

/** Tests: an in-memory Claude (null: back to the environment's). */
export function setAiDraftClientForTests(factory: ClientFactory | null): void {
  clientFactory = factory ?? envClientFactory;
}

/** The Claude client this server uses; null when AI drafting isn't set up. */
export function currentAiDraftClient(): AiDraftClient | null {
  return clientFactory();
}

/** One Messages request, as the CRM sends it. */
export type DraftRequest = Anthropic.MessageCreateParamsNonStreaming;

/** The request the CRM sends for one draft (exported so a test can read it whole). */
export function draftRequest(input: Parameters<typeof draftUserMessage>[0]): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: AI_MODEL_DRAFTS,
    max_tokens: AI_DRAFT_MAX_TOKENS,
    // No `thinking`: the model thinks adaptively. No temperature/top_p/top_k (refused by this model).
    output_config: { effort: "medium", format: { type: "json_schema", schema: DRAFT_SCHEMA } },
    system: DRAFT_SYSTEM_PROMPT,
    messages: [{ role: "user", content: draftUserMessage(input) }],
  };
}

/** An API failure in the CRM's words (never the request's content). */
export function classifyApiError(error: unknown): DraftFailure {
  if (error instanceof APIConnectionTimeoutError) return "timeout";
  if (error instanceof APIConnectionError) return "busy";
  if (error instanceof APIError) {
    const status = error.status ?? 0;
    if (status === 401 || status === 403) return "key_refused";
    if (status === 408) return "timeout";
    if (status === 429 || status >= 500) return "busy";
    if (status >= 400) return "request_refused";
  }
  return "error";
}

// --- Which call a step is for ----------------------------------------------------------------

type CallRow = Pick<
  typeof calls.$inferSelect,
  "id" | "leadId" | "startedAt" | "agentUserId" | "aiTranscript" | "aiReportAt"
>;

const callColumns = {
  id: calls.id,
  leadId: calls.leadId,
  startedAt: calls.startedAt,
  agentUserId: calls.agentUserId,
  aiTranscript: calls.aiTranscript,
  aiReportAt: calls.aiReportAt,
};

/**
 * The call an Email requested step's outcome was logged for. A JustCall
 * disposition started the track at the call's start (`lead_tracks.last_attempt_at`
 * is `calls.started_at`), so that call; an outcome logged in the CRM is for
 * the lead's latest call before it (within `CALL_LOOKBACK_MS`). Missed
 * incoming calls don't count. Null when there is none (yet).
 */
export async function findStepCall(
  reader: Reader,
  step: { leadId: string; trackStartedAt: Date | null; stepCreatedAt: Date },
): Promise<CallRow | null> {
  if (step.trackStartedAt) {
    const [exact] = await reader
      .select(callColumns)
      .from(calls)
      .where(and(eq(calls.leadId, step.leadId), eq(calls.startedAt, step.trackStartedAt), eq(calls.missed, false)))
      .limit(1);
    if (exact) return exact;
  }
  const until = new Date(step.stepCreatedAt.getTime() + CALL_SKEW_MS);
  const since = new Date(step.stepCreatedAt.getTime() - CALL_LOOKBACK_MS);
  const [latest] = await reader
    .select(callColumns)
    .from(calls)
    .where(and(eq(calls.leadId, step.leadId), eq(calls.missed, false), lte(calls.startedAt, until), gte(calls.startedAt, since)))
    .orderBy(desc(calls.startedAt))
    .limit(1);
  return latest ?? null;
}

function hasTranscript(call: CallRow | null): call is CallRow & { aiTranscript: NonNullable<CallRow["aiTranscript"]> } {
  return Boolean(call?.aiTranscript?.some((line) => typeof line?.text === "string" && line.text.trim()));
}

// --- The compose panel's and the Follow-up panel's view --------------------------------------

type DraftRow = typeof aiEmailDrafts.$inferSelect;

/** A claim left by a run that died (shared with the follow-up steps' drafts, src/server/ai-draft-follow-up.ts). */
export function isStaleClaim(row: Pick<DraftRow, "status" | "claimedAt">, now: Date): boolean {
  return row.status === "drafting" && (!row.claimedAt || now.getTime() - row.claimedAt.getTime() >= STALE_CLAIM_MS);
}

/** Whether a later run takes the row again: a failure Anthropic caused, or a dead run's claim, under `MAX_ATTEMPTS`. */
export function willRetry(row: Pick<DraftRow, "status" | "retryable" | "attempts" | "claimedAt">, now: Date): boolean {
  if (row.attempts >= MAX_ATTEMPTS) return false;
  return (row.status === "failed" && row.retryable) || isStaleClaim(row, now);
}

/**
 * The AI draft for an open Email requested first-email step (the caller has
 * checked the person may use the step: src/server/step-email.ts), or what
 * stands in its place, in words. A draft that is ready is shown even if the
 * key has since been removed.
 */
export async function loadStepAiDraft(
  reader: Reader,
  step: { taskId: string; leadId: string },
  { configured = currentAiDraftClient() !== null, now = new Date() }: { configured?: boolean; now?: Date } = {},
): Promise<StepAiDraft> {
  const draftColumns = { draft: aiEmailDrafts, callStartedAt: calls.startedAt };
  const [row] = await reader
    .select(draftColumns)
    .from(aiEmailDrafts)
    .innerJoin(calls, eq(aiEmailDrafts.callId, calls.id))
    .where(and(eq(aiEmailDrafts.taskId, step.taskId), eq(aiEmailDrafts.leadId, step.leadId)))
    .orderBy(desc(aiEmailDrafts.updatedAt))
    .limit(1);
  if (row && isReady(row.draft) && !isSignedByRep(row.draft)) return readyView(row.draft, row.callStartedAt);
  if (!configured) return { state: "not_configured", note: NOT_CONFIGURED_NOTE };
  // A lead the CRM may not email gets no draft (the job skips it), so the step mustn't promise one.
  if (!(await mayEmail(reader, step.leadId)).ok) return { state: "blocked", note: BLOCKED_NOTE };
  // Unit 5.2 (follow-up.md rule 9b): a draft signed with the rep's name, made before, isn't offered.
  if (row && isReady(row.draft)) return OUTDATED;
  if (row) return unsettledView(row.draft, now);
  const [task] = await reader
    .select({ createdAt: tasks.createdAt, trackStartedAt: leadTracks.lastAttemptAt })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(eq(tasks.id, step.taskId))
    .limit(1);
  if (!task) return { state: "no_call", note: NO_CALL_NOTE };
  const call = await findStepCall(reader, { leadId: step.leadId, trackStartedAt: task.trackStartedAt, stepCreatedAt: task.createdAt });
  if (!call) return { state: "no_call", note: NO_CALL_NOTE };
  // The call's draft may still be tied to an earlier step of a track started again from the same
  // call (the job moves it to this step on its next run): it is this step's draft, or why there is none.
  const [fromCall] = await reader
    .select(draftColumns)
    .from(aiEmailDrafts)
    .innerJoin(calls, eq(aiEmailDrafts.callId, calls.id))
    .where(and(eq(aiEmailDrafts.callId, call.id), eq(aiEmailDrafts.leadId, step.leadId)))
    .limit(1);
  if (fromCall) {
    if (!isReady(fromCall.draft)) return unsettledView(fromCall.draft, now);
    return isSignedByRep(fromCall.draft) ? OUTDATED : readyView(fromCall.draft, fromCall.callStartedAt);
  }
  if (!hasTranscript(call)) return { state: "waiting", note: waitingNote(call.startedAt?.toISOString() ?? null) };
  return { state: "drafting", note: DRAFTING_NOTE };
}

const OUTDATED: StepAiDraft = { state: "outdated", note: OUTDATED_DRAFT_NOTE };

export function isReady(draft: DraftRow): draft is DraftRow & { subject: string; body: string } {
  return draft.status === "ready" && Boolean(draft.subject) && Boolean(draft.body);
}

function readyView(draft: DraftRow & { subject: string; body: string }, callStartedAt: Date | null): StepAiDraft {
  const callAt = callStartedAt?.toISOString() ?? null;
  return {
    state: "ready",
    subject: draft.subject,
    body: draft.body,
    callStartedAt: callAt,
    draftedAt: (draft.draftedAt ?? draft.updatedAt).toISOString(),
    // Unit 3.37 (ai-models.md rule 3): the note names the model that wrote it.
    note: readyNote(callAt, draft.model ?? AI_MODEL_DRAFTS),
  };
}

/** A draft being made, or one that failed (and whether the job tries it again). */
function unsettledView(draft: DraftRow, now: Date): StepAiDraft {
  if (draft.status === "drafting" && !isStaleClaim(draft, now)) return { state: "drafting", note: DRAFTING_NOTE };
  const failure: DraftFailure = draft.status === "drafting" ? "interrupted" : isDraftFailure(draft.failure) ? draft.failure : "error";
  return { state: "failed", note: failedNote(failure, willRetry(draft, now)) };
}

// --- The job ----------------------------------------------------------------------------------

export interface AiDraftRunResult extends Record<string, unknown> {
  state: "off" | "ran";
  summary: string;
  /** Open first-email steps looked at. */
  steps: number;
  drafted: number;
  failed: number;
  /** Steps whose call has no transcript yet (or no call). */
  waiting: number;
  /** Steps whose lead may not be emailed right now. */
  blocked: number;
}

interface Deps {
  db: Database;
  now?: () => Date;
  client?: AiDraftClient | null;
  log?: Pick<Console, "warn">;
}

/**
 * The candidates: open first emails of active Email requested tracks that
 * have no settled draft (ready, or failed for good), newest first, so steps
 * waiting on a draft are never crowded out by ones that are done with.
 */
async function openFirstEmailSteps(db: Database, now: Date) {
  const settled = db
    .select({ one: sql`1` })
    .from(aiEmailDrafts)
    .where(
      and(
        eq(aiEmailDrafts.taskId, tasks.id),
        or(
          eq(aiEmailDrafts.status, "ready"),
          and(eq(aiEmailDrafts.status, "failed"), or(eq(aiEmailDrafts.retryable, false), gte(aiEmailDrafts.attempts, MAX_ATTEMPTS))),
        ),
      ),
    );
  return db
    .select({
      taskId: tasks.id,
      leadId: tasks.leadId,
      ownerId: tasks.ownerId,
      createdAt: tasks.createdAt,
      trackStartedAt: leadTracks.lastAttemptAt,
    })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(
      and(
        eq(tasks.status, "open"),
        eq(tasks.trackStep, 0),
        eq(leadTracks.kind, "email"),
        eq(leadTracks.status, "active"),
        gte(tasks.createdAt, new Date(now.getTime() - STEP_WINDOW_MS)),
        notExists(settled),
      ),
    )
    .orderBy(desc(tasks.createdAt))
    .limit(50);
}

/** Whether the CRM may email this lead now (the send path's own checks); nothing is drafted for one it may not. */
export async function mayEmail(db: Reader, leadId: string): Promise<{ ok: true; lead: LeadFacts } | { ok: false }> {
  try {
    await assertEmailAllowed(db, leadId);
    const [lead] = await db
      .select({
        personName: leads.personName,
        workingEmail: leads.workingEmail,
        assignedRepId: leads.assignedRepId,
        organizationName: organizations.name,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, leadId))
      .limit(1);
    const address = lead?.workingEmail?.trim();
    if (!lead || !address) return { ok: false };
    await assertAddressNotUnsubscribed(db, address);
    return { ok: true, lead };
  } catch (error) {
    if (error instanceof DoNotCallError || error instanceof DoNotEmailError || error instanceof NotFoundError) return { ok: false };
    throw error;
  }
}

type LeadFacts = { personName: string | null; workingEmail: string | null; assignedRepId: string | null; organizationName: string };

/**
 * Claims the call for this step: a new row (`drafting`), or an existing one
 * that may be tried again. Returns the row and its claim token, or null when
 * another run has it or it is settled. A ready draft made for an earlier step
 * from the same call (that step was replaced) is moved to this step instead.
 */
async function claim(db: Database, call: CallRow, step: { taskId: string; leadId: string }, now: Date) {
  const token = randomUUID();
  const transcriptLines = call.aiTranscript?.length ?? 0;
  const [inserted] = await db
    .insert(aiEmailDrafts)
    .values({
      leadId: step.leadId,
      callId: call.id,
      taskId: step.taskId,
      transcriptAt: call.aiReportAt,
      transcriptLines,
      status: "drafting",
      model: AI_MODEL_DRAFTS,
      attempts: 1,
      claimToken: token,
      claimedAt: now,
    })
    .onConflictDoNothing({ target: aiEmailDrafts.callId })
    .returning({ id: aiEmailDrafts.id });
  if (inserted) return { id: inserted.id, token, reused: false };

  const [existing] = await db.select().from(aiEmailDrafts).where(eq(aiEmailDrafts.callId, call.id)).limit(1);
  if (!existing) return null;
  if (existing.status === "ready") {
    if (existing.taskId !== step.taskId) {
      await db
        .update(aiEmailDrafts)
        .set({ taskId: step.taskId, updatedAt: now })
        .where(and(eq(aiEmailDrafts.id, existing.id), eq(aiEmailDrafts.status, "ready")));
      return { id: existing.id, token: null, reused: true };
    }
    return null;
  }
  if (existing.taskId !== step.taskId) {
    // A draft being made or failed for an earlier step of a track started again from this call:
    // it belongs to this step now (so the step shows it, and the job's settled check finds it).
    // `updated_at` is written back as it was (the column's $onUpdate would set it to now): it times the retry.
    await db.update(aiEmailDrafts).set({ taskId: step.taskId, updatedAt: existing.updatedAt }).where(eq(aiEmailDrafts.id, existing.id));
  }
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
  // One conditional UPDATE: of two runs retrying at once, exactly one gets the row back.
  const [retaken] = await db
    .update(aiEmailDrafts)
    .set({
      status: "drafting",
      taskId: step.taskId,
      transcriptAt: call.aiReportAt,
      transcriptLines,
      attempts: sql`${aiEmailDrafts.attempts} + 1`,
      claimToken: token,
      claimedAt: now,
      failure: null,
      retryable: false,
      updatedAt: now,
    })
    .where(
      and(
        eq(aiEmailDrafts.id, existing.id),
        lt(aiEmailDrafts.attempts, MAX_ATTEMPTS),
        or(
          and(eq(aiEmailDrafts.status, "failed"), eq(aiEmailDrafts.retryable, true), lte(aiEmailDrafts.updatedAt, retryBefore)),
          and(eq(aiEmailDrafts.status, "drafting"), or(isNull(aiEmailDrafts.claimedAt), lte(aiEmailDrafts.claimedAt, staleBefore))),
        ),
      ),
    )
    .returning({ id: aiEmailDrafts.id });
  return retaken ? { id: retaken.id, token, reused: false } : null;
}

/**
 * One run of the job (see the module comment). Safe to repeat: each call is
 * drafted at most once (its claimed row), and a step that already has a
 * settled draft is passed over.
 */
export async function runAiDrafts(deps: Deps): Promise<AiDraftRunResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const client = deps.client === undefined ? currentAiDraftClient() : deps.client;
  const result: AiDraftRunResult = { state: "ran", summary: "", steps: 0, drafted: 0, failed: 0, waiting: 0, blocked: 0 };
  if (!client) {
    return { ...result, state: "off", summary: "Off: AI drafting isn't set up on this server (ANTHROPIC_API_KEY isn't set)." };
  }
  const started = now();
  const steps = await openFirstEmailSteps(db, started);
  result.steps = steps.length;
  for (const step of steps) {
    if (result.drafted + result.failed >= MAX_DRAFTS_PER_RUN || now().getTime() - started.getTime() > RUN_BUDGET_MS) break;
    const [settled] = await db
      .select({
        status: aiEmailDrafts.status,
        retryable: aiEmailDrafts.retryable,
        attempts: aiEmailDrafts.attempts,
        claimedAt: aiEmailDrafts.claimedAt,
        updatedAt: aiEmailDrafts.updatedAt,
      })
      .from(aiEmailDrafts)
      .where(eq(aiEmailDrafts.taskId, step.taskId))
      .limit(1);
    if (settled && (settled.status === "ready" || !willRetry(settled, now()))) continue;
    // A failure Anthropic caused waits out its back-off before anything else is looked up.
    if (settled?.status === "failed" && now().getTime() - settled.updatedAt.getTime() < RETRY_AFTER_MS) continue;

    const call = await findStepCall(db, { leadId: step.leadId, trackStartedAt: step.trackStartedAt, stepCreatedAt: step.createdAt });
    if (!hasTranscript(call)) {
      result.waiting++;
      continue;
    }
    const allowed = await mayEmail(db, step.leadId);
    if (!allowed.ok) {
      result.blocked++;
      continue;
    }
    const claimed = await claim(db, call, step, now());
    if (!claimed) continue;
    if (claimed.reused) {
      publishDraftChange(step.leadId, allowed.lead.assignedRepId, step.ownerId);
      continue;
    }

    // Units 5.2 and 3.23: the signature the CRM adds (Hunza Khan, the company phone), never the rep's.
    const companyPhone = await loadCompanyPhone(db);
    const request = draftRequest({
      organizationName: allowed.lead.organizationName,
      contactFirstName: firstName(allowed.lead.personName),
      companyPhone: companyPhone ? formatPhone(companyPhone) : null,
      callStartedAt: call.startedAt?.toISOString() ?? null,
      transcript: call.aiTranscript.map((line) => ({ speaker: line.speaker, text: line.text })),
    });

    if ((await askClaudeAndStore(db, client, request, { id: claimed.id, token: claimed.token! }, { now, log })) === "ready") result.drafted++;
    else result.failed++;
    publishDraftChange(step.leadId, allowed.lead.assignedRepId, step.ownerId);
  }
  const parts = [`${result.drafted} drafted`, result.failed ? `${result.failed} failed` : null, result.waiting ? `${result.waiting} waiting for a transcript` : null, result.blocked ? `${result.blocked} not emailable` : null];
  result.summary = result.steps ? parts.filter(Boolean).join(", ") + "." : "No Email requested step is waiting for a draft.";
  return result;
}

/**
 * Asks Claude for a claimed draft and writes the answer to its row, only
 * while the claim is still this run's (`id` and `claim_token`). Outside any
 * transaction: nothing is locked while Anthropic answers. Only a finished
 * turn with a usable subject and body is `ready`; anything else is `failed`
 * with why (retried later only when Anthropic caused it). Failures are logged
 * as the draft's id, the kind and the HTTP status: never the prompt, the
 * transcript or Anthropic's text. Shared by the first email (above) and the
 * other four (src/server/ai-draft-follow-up.ts).
 */
export async function askClaudeAndStore(
  db: Database,
  client: AiDraftClient,
  request: Anthropic.MessageCreateParamsNonStreaming,
  claimed: { id: string; token: string },
  { now, log }: { now: () => Date; log: Pick<Console, "warn"> },
): Promise<"ready" | "failed"> {
  let outcome: { ok: true; subject: string; body: string; stopReason: string | null; model: string } | { ok: false; failure: DraftFailure; stopReason: string | null };
  try {
    const answer = await client.createMessage(request);
    const parsed = parseDraftAnswer(answer);
    outcome = parsed.ok
      ? { ok: true, ...parsed.draft, stopReason: answer.stop_reason, model: answer.model ?? AI_MODEL_DRAFTS }
      : { ok: false, failure: parsed.failure, stopReason: answer.stop_reason };
  } catch (error) {
    outcome = { ok: false, failure: classifyApiError(error), stopReason: null };
    // The error's kind only: never the transcript, the prompt or Anthropic's text.
    log.warn(
      `AI draft: the Claude API request failed for draft ${claimed.id} (${outcome.failure}${error instanceof APIError && error.status ? `, HTTP ${error.status}` : ""}).`,
    );
  }

  const mine = and(eq(aiEmailDrafts.id, claimed.id), eq(aiEmailDrafts.claimToken, claimed.token));
  const finishedAt = now();
  if (outcome.ok) {
    await db
      .update(aiEmailDrafts)
      .set({
        status: "ready",
        subject: outcome.subject,
        body: outcome.body,
        model: outcome.model,
        stopReason: outcome.stopReason,
        failure: null,
        retryable: false,
        claimToken: null,
        draftedAt: finishedAt,
        updatedAt: finishedAt,
      })
      .where(mine);
    return "ready";
  }
  if (outcome.stopReason) log.warn(`AI draft: no usable draft for draft ${claimed.id} (${outcome.failure}, stop reason ${outcome.stopReason}).`);
  await db
    .update(aiEmailDrafts)
    .set({
      status: "failed",
      failure: outcome.failure,
      stopReason: outcome.stopReason,
      retryable: RETRYABLE_FAILURES.has(outcome.failure),
      claimToken: null,
      updatedAt: finishedAt,
    })
    .where(mine);
  return "failed";
}

/**
 * Open records and slide-overs refresh (their Follow-up panel says the draft
 * is ready) through the tasks' own event: the step's owner and whoever may
 * see the lead. Nothing about the draft travels in it.
 */
export function publishDraftChange(leadId: string, leadAssignedRepId: string | null, ownerId: string | null) {
  try {
    publishTaskChange({ leadId, leadAssignedRepId, ownerIds: ownerId ? [ownerId] : [] });
  } catch (error) {
    console.warn("AI draft: the change wasn't published", error instanceof Error ? error.name : "error");
  }
}
