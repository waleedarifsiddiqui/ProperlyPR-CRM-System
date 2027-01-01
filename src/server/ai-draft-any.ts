import { APIError } from "@anthropic-ai/sdk";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, leadStatusHistory, organizations, receivedEmails } from "@/db/schema";
import {
  AI_DRAFT_MAX_TOKENS,
  ANY_EMAIL_DRAFT_SYSTEM_PROMPT,
  ANY_EMAIL_MAX_OUTCOMES,
  ANY_EMAIL_NOT_CONFIGURED,
  anyEmailDraftUserMessage,
  anyEmailFailedMessage,
  anyEmailReadyNote,
  DRAFT_SCHEMA,
  parseDraftAnswer,
  parseDraftInstruction,
  type AnyEmailDraftInput,
  type AnyEmailSources,
  type DraftFailure,
} from "@/lib/ai-draft";
import { AI_MODEL_DRAFTS } from "@/lib/ai-models";
import { firstName } from "@/lib/email-templates";
import { isUuid } from "@/lib/lead-query";
import { formatPhone } from "@/lib/phone";
import { withoutSignOff } from "@/lib/signature";
import { statusLabel } from "@/lib/statuses";
import { classifyApiError, currentAiDraftClient, type AiDraftClient, type DraftRequest } from "./ai-draft";
import { loadLeadHistory, type LeadHistory } from "./ai-draft-follow-up";
import { requireUser, type CurrentUser } from "./auth";
import { loadCompanyPhone, loadSignature } from "./company-settings";
import { InvalidInputError, NotConfiguredError, NotFoundError, RateLimitedError } from "./errors";
import { canEditLead } from "./lead-access";
import type { Tx } from "./leads";
import { assertAddressEmailable, assertAddressNotUnsubscribed, assertEmailAllowed } from "./outreach";
import { isPlainAddress } from "./email-message";
import { readEmailStep } from "./step-email";

/**
 * "Draft with AI" for any email (unit 5.2; done rule
 * `docs/done/inbox-templates.md` 5: "the CRM drafts the subject and body with
 * the Claude API from the lead's history (the latest call transcripts,
 * earlier emails and replies, the outcome log), the same way follow-up emails
 * are drafted"; docs/architecture.md, "Draft with AI (unit 5.2)").
 *
 * `draftLeadEmail` is called by the compose panel (from the record, the
 * slide-over, a step, a Reply, or the dock once a lead is picked) through
 * POST /api/leads/:id/email-draft, a route handler rather than a Server
 * Action so a draft that takes half a minute doesn't hold up the tab's other
 * actions (Next.js runs a client's Server Actions one at a time).
 *
 * **On request, inline.** Unlike the follow-up steps' drafts (a scheduled
 * job, kept on the lead), this one is asked for by the person writing and
 * answered in the same request: one try (`ANY_DRAFT_TIMEOUT_MS`, no SDK
 * retry), and the panel shows "Drafting…" meanwhile. Nothing is stored: the
 * draft only fills the panel, the rep edits or discards it, and nothing is
 * sent until they press Send (which goes through `sendLeadEmail` and all its
 * checks, unchanged). Failures are logged as the lead's id and the kind, never
 * the prompt, the material or Claude's text.
 *
 * **Refused, before anything leaves the CRM,** exactly where `sendLeadEmail`
 * refuses (done rule all-features.md 2): a lead the person may not see or
 * edit (not found), in Trash, do not call (and paused outreach), do not email,
 * Email allowed No, no working email, an unsubscribed address; for a Reply,
 * the email must be on this lead's timeline and every lead with the sender's
 * address must be emailable.
 *
 * **What leaves the CRM, only to Anthropic:** what the follow-up drafts send
 * (the lead's newest call transcripts, the emails sent and the replies,
 * capped and with written addresses and phone numbers replaced; the
 * organization's name and the contact's first name), who signs the email
 * (Hunza Khan, ProperlyPR and the company phone, so the model leaves the
 * signature to the CRM: unit 3.23, done rule sender-identity.md 2), and: the rep's
 * instruction (redacted, escaped, and said to be data), the lead's status and
 * its logged outcomes (status names, when, and who in words such as "the
 * rep" or "JustCall"; never the notes typed with them), and for a Reply the
 * answered email's date and subject, for a step its name. No lead email
 * address, phone, notes or other leads.
 *
 * **Limits.** One draft at a time per person, and at most
 * `MAX_DRAFTS_PER_WINDOW` per `DRAFT_WINDOW_MS`, kept in this server's
 * memory (docs/known-limits.md: per instance, reset on restart).
 */

type Reader = Database | Tx;

/** One request's limit, and no SDK retry: the rep is waiting, and can press it again. */
export const ANY_DRAFT_TIMEOUT_MS = 45_000;
export const MAX_DRAFTS_PER_WINDOW = 20;
export const DRAFT_WINDOW_MS = 10 * 60_000;

export type AnyEmailDraftResult =
  | { ok: true; subject: string; body: string; note: string; sources: AnyEmailSources }
  | { ok: false; failure: DraftFailure; error: string };

const NO_EMAIL_MESSAGE = "This lead has no working email. Add one on the record first.";
const REPLY_GONE_MESSAGE = "That email is no longer on this lead's timeline.";

/** Who logged an outcome, in words for the prompt (`lead_status_history.source`). */
const OUTCOME_BY: Record<string, string> = {
  manual: "the rep",
  justcall: "JustCall (the call's disposition)",
  import: "an import",
  n8n: "an N8N workflow",
  instantly: "Instantly (an email event)",
  crm: "the CRM",
  mailbox: "an email received",
};

// --- Limits -----------------------------------------------------------------------------------

const inFlight = new Set<string>();
const recent = new Map<string, number[]>();

/** Tests: forget every person's drafts in flight and in the window. */
export function resetAnyDraftLimitsForTests(): void {
  inFlight.clear();
  recent.clear();
}

function takeSlot(userId: string, now: number): void {
  if (inFlight.has(userId)) {
    throw new RateLimitedError("A draft is already being made for you.", 5, "A draft is already being made for you. Wait for it, then try again.");
  }
  const times = (recent.get(userId) ?? []).filter((t) => now - t < DRAFT_WINDOW_MS);
  if (times.length >= MAX_DRAFTS_PER_WINDOW) {
    const seconds = Math.max(1, Math.ceil((times[0] + DRAFT_WINDOW_MS - now) / 1000));
    throw new RateLimitedError(
      `You asked for ${MAX_DRAFTS_PER_WINDOW} drafts in the last ${DRAFT_WINDOW_MS / 60_000} minutes.`,
      seconds,
      `You asked for ${MAX_DRAFTS_PER_WINDOW} drafts in the last ${DRAFT_WINDOW_MS / 60_000} minutes. Try again in ${Math.ceil(seconds / 60)} min.`,
    );
  }
  times.push(now);
  recent.set(userId, times);
  inFlight.add(userId);
}

// --- What it is drafted from ------------------------------------------------------------------

/**
 * The lead's logged outcomes (status changes), newest first, without their
 * notes. Not the row written when the lead was created (no status before it:
 * an import or a lead added by hand), which is no outcome.
 */
export async function loadOutcomeLog(reader: Reader, leadId: string): Promise<{ at: Date; status: string; source: string }[]> {
  const rows = await reader
    .select({ at: leadStatusHistory.createdAt, toStatus: leadStatusHistory.toStatus, source: leadStatusHistory.source })
    .from(leadStatusHistory)
    .where(and(eq(leadStatusHistory.leadId, leadId), eq(leadStatusHistory.kind, "status_change"), isNotNull(leadStatusHistory.fromStatus)))
    .orderBy(desc(leadStatusHistory.createdAt))
    .limit(ANY_EMAIL_MAX_OUTCOMES);
  return rows.map((row) => ({ at: row.at, status: statusLabel(row.toStatus), source: row.source }));
}

/** The request the CRM sends: unit 3.7b's model and settings, this prompt (exported so a test can read it whole). */
export function anyEmailDraftRequest(input: AnyEmailDraftInput): DraftRequest {
  return {
    model: AI_MODEL_DRAFTS,
    max_tokens: AI_DRAFT_MAX_TOKENS,
    output_config: { effort: "medium", format: { type: "json_schema", schema: DRAFT_SCHEMA } },
    system: ANY_EMAIL_DRAFT_SYSTEM_PROMPT,
    messages: [{ role: "user", content: anyEmailDraftUserMessage(input) }],
  };
}

function sourcesFor(history: LeadHistory, outcomes: { at: Date }[]): AnyEmailSources {
  const times = [
    ...history.calls.map((c) => c.startedAt?.getTime() ?? null),
    ...history.sent.map((e) => e.sentAt.getTime()),
    ...history.replies.map((r) => r.receivedAt.getTime()),
    ...outcomes.map((o) => o.at.getTime()),
  ].filter((t): t is number => t !== null);
  return {
    calls: history.calls.length,
    sent: history.sent.length,
    replies: history.replies.length,
    outcomes: outcomes.length,
    newestAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

// --- The draft --------------------------------------------------------------------------------

interface Deps {
  client?: AiDraftClient | null;
  now?: () => number;
  log?: Pick<Console, "warn">;
}

/**
 * Drafts an email to this lead (see the module comment). `input`:
 * `instruction` (optional, one line), `replyTo` (a received email's id, for a
 * Reply), `stepTaskId` (the follow-up step the panel was opened from). Throws
 * NotFoundError, InvalidInputError, DoNotCallError, DoNotEmailError (and
 * their kinds), ForbiddenError (a Reply's address on a lead in Trash),
 * NotConfiguredError or RateLimitedError, each before anything is sent to
 * Anthropic; returns `{ ok: false }` with the reason when Claude gave no
 * usable draft.
 */
export async function draftLeadEmail(leadId: unknown, input: unknown, deps: Deps = {}): Promise<AnyEmailDraftResult> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const raw = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const parsed = parseDraftInstruction(raw.instruction);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();

  const lead = await checkLead(db, user, leadId, raw.replyTo ?? null);
  const step = raw.stepTaskId != null ? await readEmailStep(db, user, leadId, raw.stepTaskId) : null;

  const client = deps.client === undefined ? currentAiDraftClient() : deps.client;
  if (!client) throw new NotConfiguredError(ANY_EMAIL_NOT_CONFIGURED);

  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;
  takeSlot(user.id, now());
  try {
    const [history, outcomes, companyPhone, signature] = await Promise.all([
      loadLeadHistory(db, leadId),
      loadOutcomeLog(db, leadId),
      loadCompanyPhone(db),
      loadSignature(db),
    ]);
    const request = anyEmailDraftRequest({
      instruction: parsed.instruction,
      replyingTo: lead.reply ? { receivedAt: lead.reply.receivedAt.toISOString(), subject: lead.reply.subject } : null,
      stepName: step?.ok ? step.title : null,
      organizationName: lead.organizationName,
      contactFirstName: firstName(lead.personName),
      status: statusLabel(lead.status),
      companyPhone: companyPhone ? formatPhone(companyPhone) : null,
      calls: history.calls.map((c) => ({
        startedAt: c.startedAt?.toISOString() ?? null,
        transcript: c.transcript.map((line) => ({ speaker: line.speaker, text: line.text })),
      })),
      sent: history.sent.map((e) => ({ sentAt: e.sentAt.toISOString(), subject: e.subject, body: e.bodyText })),
      replies: history.replies.map((r) => ({ receivedAt: r.receivedAt.toISOString(), subject: r.subject, body: r.bodyText })),
      outcomes: outcomes.map((o) => ({ at: o.at.toISOString(), outcome: o.status, by: OUTCOME_BY[o.source] ?? "the CRM" })),
    });
    let failure: DraftFailure;
    try {
      const answer = await client.createMessage(request, { timeout: ANY_DRAFT_TIMEOUT_MS, maxRetries: 0 });
      const read = parseDraftAnswer(answer);
      if (read.ok) {
        const sources = sourcesFor(history, outcomes);
        // Unit 3.23 (done rule sender-identity.md 2): Send appends Hunza Khan's signature; a sign-off the
        // model wrote anyway is taken off, so there is never a second one.
        const body = withoutSignOff(read.draft.body, signature);
        // Unit 3.37 (ai-models.md rule 3): the note names the model that wrote it.
        const note = anyEmailReadyNote(sources, parsed.instruction !== null, answer.model ?? AI_MODEL_DRAFTS);
        return { ok: true, ...read.draft, body, note, sources };
      }
      failure = read.failure;
      log.warn(`AI draft (asked for): no usable draft for lead ${leadId} (${failure}, stop reason ${answer.stop_reason ?? "none"}).`);
    } catch (error) {
      failure = classifyApiError(error);
      // The error's kind only: never the prompt, the material or Anthropic's text.
      log.warn(
        `AI draft (asked for): the Claude API request failed for lead ${leadId} (${failure}${error instanceof APIError && error.status ? `, HTTP ${error.status}` : ""}).`,
      );
    }
    return { ok: false, failure, error: anyEmailFailedMessage(failure) };
  } finally {
    inFlight.delete(user.id);
  }
}

/**
 * The lead, if this person may email it now: `sendLeadEmail`'s own checks in
 * its order (visibility, the lead's outreach rules, the address), so a lead
 * the CRM wouldn't send to is refused before anything is drafted.
 */
async function checkLead(db: Database, user: CurrentUser, leadId: string, replyTo: unknown) {
  const [row] = await db
    .select({
      personName: leads.personName,
      workingEmail: leads.workingEmail,
      status: leads.status,
      assignedRepId: leads.assignedRepId,
      deletedAt: leads.deletedAt,
      organizationName: organizations.name,
      orgDeletedAt: organizations.deletedAt,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!row || row.deletedAt || row.orgDeletedAt || !canEditLead(user, row.assignedRepId)) throw new NotFoundError();
  await assertEmailAllowed(db, leadId);
  if (replyTo != null) {
    if (typeof replyTo !== "string" || !isUuid(replyTo)) throw new NotFoundError(REPLY_GONE_MESSAGE);
    const [received] = await db
      .select({
        fromEmail: receivedEmails.fromEmail,
        replyToEmail: receivedEmails.replyToEmail,
        subject: receivedEmails.subject,
        receivedAt: receivedEmails.receivedAt,
      })
      .from(receivedEmails)
      .where(and(eq(receivedEmails.id, replyTo), eq(receivedEmails.leadId, leadId)))
      .limit(1);
    if (!received) throw new NotFoundError(REPLY_GONE_MESSAGE);
    const answerTo = (received.replyToEmail ?? received.fromEmail).trim().toLowerCase();
    // As the send path's readReplyTarget (src/server/email.ts): no draft for a reply that couldn't be sent.
    if (!isPlainAddress(answerTo)) throw new InvalidInputError("The sender's address can't be answered from the CRM. Reply from Gmail instead.");
    await assertAddressEmailable(db, answerTo);
    return { ...row, reply: { subject: received.subject, receivedAt: received.receivedAt } };
  }
  const address = row.workingEmail?.trim();
  if (!address) throw new InvalidInputError(NO_EMAIL_MESSAGE);
  await assertAddressNotUnsubscribed(db, address);
  return { ...row, reply: null };
}
