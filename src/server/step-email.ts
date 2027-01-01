import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leadTracks, leads, organizations, tasks } from "@/db/schema";
import { fillTemplate, FOLLOW_UP_TEMPLATE_INFO, templateValues, type FollowUpTemplateKey } from "@/lib/email-templates";
import type { StepComposeInfo } from "@/lib/email";
import { isInviteStep, trackStep, type TrackKind, type TrackVariant } from "@/lib/follow-up";
import { isUuid } from "@/lib/lead-query";
import { leadZone } from "@/lib/lead-zone";
import { withoutSignOff } from "@/lib/signature";
import { loadAiDraftForStep } from "./ai-draft-follow-up";
import type { CurrentUser } from "./auth";
import { loadCompanyPhone, loadSignature } from "./company-settings";
import { ConflictError } from "./errors";
import { loadTemplate } from "./email-templates";
import type { Tx } from "./leads";
import { meetLinkAt } from "./meeting-facts";
import { canManageTask, taskStepInfo } from "./tasks";

/**
 * Email from a follow-up step (unit 3.7a-2; done rule follow-up.md 7: "A
 * 'Send email' step opens the compose panel pre-filled from a template for
 * that step … the rep edits and sends through the shared sender; nothing is
 * sent automatically").
 *
 * - `readEmailStep`: the step a compose panel was opened for, if it can be
 *   used: a task on this lead, open, a follow-up step whose step sends an
 *   email (it has a template), and the person may act on it (its owner or an
 *   admin, as for completing it). Otherwise why not, in words.
 * - `stepEmailBody`: **the body for this step**: the step's template with
 *   the placeholders filled, or, since unit 3.7b (done rule 9), for Email
 *   requested's first email the AI draft from the call's transcript when
 *   there is one (`source: "ai_draft"`, src/server/ai-draft.ts), and since
 *   unit 3.7b-2 (rule 9a) for the other four emails the AI draft from the
 *   lead's transcripts, emails and replies (src/server/ai-draft-follow-up.ts).
 *   The send path doesn't change: a draft is sent as the rep edited it,
 *   through the same checks.
 * - `openEmailStepOffer`: a compose opened without a step (the record's
 *   Email, the dock) on a lead whose open step is an email the person may
 *   send, so the panel can offer that step's template.
 *
 * Sending from a step (src/server/email.ts `sendLeadEmail`, `step`) marks the
 * step done in the same transaction as the email's own row, unless the rep
 * unticked it; the follow-up engine then sets the next step.
 */

type Reader = Database | Tx;
type TaskRow = typeof tasks.$inferSelect;

export type EmailStep = { ok: true; task: TaskRow; key: FollowUpTemplateKey; title: string } | { ok: false; reason: string };

/** Why a step can't fill a compose (or be completed by its email). */
export const STEP_GONE = "That follow-up step is no longer open, so the email isn't tied to it.";
export const STEP_NOT_YOURS = "That follow-up step is someone else's, so the email isn't tied to it. Only they or an admin can complete it.";
export const STEP_NO_EMAIL = "That task isn't a follow-up step that sends an email, so there is no template for it.";
/**
 * R04/R05 (Run 3): the meeting's invite step is done only by the calendar
 * invite (Prepare invite), the one matching action: an email is never tied to
 * it, so sending one can't complete it (and can't send a stale invite after
 * the meeting's start).
 */
export const STEP_IS_INVITE =
  "That step is the meeting's invitation: it is done by sending the calendar invite (Prepare invite), not by an email, so this email isn't tied to it.";

/**
 * Unit 8.3 (rep-workflow-fixes.md 3B: "replay confirmation … one successful
 * delivery per obligation"): a send tied to an email step that is done
 * already. An email step (`action: "email"`) is done only by sending its
 * email (`completeTask` refuses it by hand, R05), so done means its email
 * went: a replayed Send (a double click, a stale tab, a retry after a send
 * that did go) sends nothing again.
 */
export const STEP_ALREADY_SENT =
  "This step's email was sent already, so nothing was sent again. To write to them again, use Email on the lead.";

/** Throws ConflictError(STEP_ALREADY_SENT) when `taskId` is an email step of this lead that is done. */
export async function assertStepNotSentAlready(reader: Reader, leadId: string, taskId: unknown): Promise<void> {
  if (typeof taskId !== "string" || !isUuid(taskId)) return;
  const [row] = await reader
    .select({ status: tasks.status, trackStep: tasks.trackStep, kind: leadTracks.kind, variant: leadTracks.variant })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(and(eq(tasks.id, taskId), eq(tasks.leadId, leadId)))
    .limit(1);
  if (!row || row.status !== "done" || row.trackStep === null) return;
  // The invite step is done by the calendar invite, never by an email (`STEP_IS_INVITE`): not this guard's.
  if (isInviteStep(row.kind, row.trackStep)) return;
  if (trackStep(row.kind as TrackKind, row.variant as TrackVariant, row.trackStep)?.action === "email") throw new ConflictError(STEP_ALREADY_SENT);
}

/**
 * The step a compose is for. `lock`: inside the send's transaction, after the
 * lead's own lock (the writers' order: lead, then task).
 */
export async function readEmailStep(
  reader: Reader,
  user: Pick<CurrentUser, "id" | "role">,
  leadId: string,
  taskId: unknown,
  { lock = false }: { lock?: boolean } = {},
): Promise<EmailStep> {
  if (typeof taskId !== "string" || !isUuid(taskId)) return { ok: false, reason: STEP_GONE };
  const query = reader
    .select({ task: tasks, kind: leadTracks.kind, variant: leadTracks.variant })
    .from(tasks)
    .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(and(eq(tasks.id, taskId), eq(tasks.leadId, leadId)));
  const [row] = lock ? await query.for("update", { of: tasks }).limit(1) : await query.limit(1);
  if (!row || row.task.status !== "open") return { ok: false, reason: STEP_GONE };
  const step = taskStepInfo(row.task, row.kind, row.variant);
  if (!step?.templateKey) return { ok: false, reason: STEP_NO_EMAIL };
  if (isInviteStep(row.kind, row.task.trackStep)) return { ok: false, reason: STEP_IS_INVITE };
  if (!canManageTask(user, row.task.ownerId)) return { ok: false, reason: STEP_NOT_YOURS };
  return { ok: true, task: row.task, key: step.templateKey, title: row.task.title };
}

/**
 * The body for this step (see the module comment: unit 3.7b's seam). Fills
 * the template from the lead (contact's first name, organization, agreed
 * time in the lead's zone) and, since unit 5.2 (done rule follow-up.md 9b),
 * the company phone from Settings; nothing about the person writing.
 *
 * Units 3.7b and 3.7b-2 (done rules follow-up.md 9 and 9a): with `taskId`
 * given, every one of the five email steps may have an AI draft (the first
 * email from its call's transcript, the other four from the lead's
 * transcripts, emails and replies). Unit 3.13 (ai-meeting-drafts.md): so may
 * four meeting emails (the day-before confirmation, the morning-of link, "new
 * times" and Day 3 after a missed meeting), from the same material plus the
 * meeting; never the invite step, which `readEmailStep` refuses (R05). The
 * template's `{meeting_link}` is filled from the meeting on the calendar at
 * the agreed time when there is one. When it is ready: `source: "ai_draft"`,
 * with the filled template beside it so the rep can go back to it;
 * otherwise the template, with `ai` saying why (no transcript, no call,
 * drafted the day before it's due, drafting, failed, not set up).
 */
export async function stepEmailBody(
  reader: Reader,
  input: { leadId: string; key: FollowUpTemplateKey; user: Pick<CurrentUser, "id" | "name" | "email">; taskId?: string },
): Promise<Pick<StepComposeInfo, "source" | "subject" | "body" | "missing" | "templateName" | "template" | "ai">> {
  // Unit 3.23 (done rule sender-identity.md 2): Send appends Hunza Khan's signature, so the template and the
  // draft lose any sign-off at their end (unit 5.2's "ProperlyPR" and phone, in drafts made before 3.23 or a
  // template an admin signed): never a second signature.
  const signature = await loadSignature(reader);
  const fromTemplate = await templateBody(reader, input, signature);
  if (!input.taskId) return fromTemplate;
  const ai = await loadAiDraftForStep(reader, { taskId: input.taskId, leadId: input.leadId, key: input.key });
  if (!ai) return fromTemplate;
  if (ai.state !== "ready") return { ...fromTemplate, ai };
  return {
    source: "ai_draft",
    templateName: fromTemplate.templateName,
    subject: ai.subject,
    body: withoutSignOff(ai.body, signature),
    // Nothing the CRM failed to fill: a {placeholder} in a draft is "still in the text", and Send refuses it too.
    missing: [],
    template: { subject: fromTemplate.subject, body: fromTemplate.body, missing: fromTemplate.missing },
    ai,
  };
}

async function templateBody(
  reader: Reader,
  input: { leadId: string; key: FollowUpTemplateKey; user: Pick<CurrentUser, "id" | "name" | "email"> },
  signature: string,
): Promise<Pick<StepComposeInfo, "source" | "subject" | "body" | "missing" | "templateName">> {
  const [lead] = await reader
    .select({
      personName: leads.personName,
      agreedTime: leads.agreedTime,
      phone: leads.phone,
      organizationName: organizations.name,
      mailingAddress: organizations.mailingAddress,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, input.leadId))
    .limit(1);
  // Unit 5.2 (done rule follow-up.md 9b): the company phone, never the person writing.
  const companyPhone = await loadCompanyPhone(reader);
  const template = await loadTemplate(reader, input.key);
  // Unit 3.13: {meeting_link} is the Meet link of the meeting on the calendar at the agreed time, when there is one.
  const meetingLink = lead && `${template.subject}\n${template.body}`.includes("{meeting_link}") ? await meetLinkAt(reader, input.leadId, lead.agreedTime) : null;
  const filled = fillTemplate(
    template,
    templateValues({
      personName: lead?.personName ?? null,
      organizationName: lead?.organizationName ?? null,
      companyPhone,
      agreedTime: lead?.agreedTime ?? null,
      zone: lead ? leadZone({ mailingAddress: lead.mailingAddress, phone: lead.phone }) : null,
      meetingLink,
    }),
  );
  return { source: "template", templateName: FOLLOW_UP_TEMPLATE_INFO[input.key].name, ...filled, body: withoutSignOff(filled.body, signature) };
}

/** The lead's open email step this person may send from (the earliest due), for a compose opened without one. */
export async function openEmailStepOffer(
  reader: Reader,
  user: Pick<CurrentUser, "id" | "role">,
  leadId: string,
): Promise<{ taskId: string; title: string; aiDraft: boolean } | null> {
  const rows = await reader
    .select({ task: tasks, kind: leadTracks.kind, variant: leadTracks.variant })
    .from(tasks)
    .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(and(eq(tasks.leadId, leadId), eq(tasks.status, "open"), isNotNull(tasks.trackId)))
    .orderBy(asc(tasks.dueAt))
    .limit(5);
  for (const row of rows) {
    const step = taskStepInfo(row.task, row.kind, row.variant);
    // R05: the invite step is done by the calendar invite, never by an email.
    if (!step?.templateKey || isInviteStep(row.kind, row.task.trackStep) || !canManageTask(user, row.task.ownerId)) continue;
    // Units 3.7b and 3.7b-2: say so when opening the step will bring its AI draft rather than the template.
    // The same lookup as the compose panel's (it also finds a draft still tied to an earlier step from the same call).
    const aiDraft = (await loadAiDraftForStep(reader, { taskId: row.task.id, leadId, key: step.templateKey }))?.state === "ready";
    return { taskId: row.task.id, title: row.task.title, aiDraft };
  }
  return null;
}
