import { and, eq, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadEmails, leadStatusHistory, leads, organizations, receivedEmails, tasks } from "@/db/schema";
import { contactWithRole, emailableContacts, type ContactView } from "@/lib/contacts";
import { checkDraft, emailSentNote, type ComposeContact, type ComposeInfo, type EmailSent } from "@/lib/email";
import { unfilledMessage, unfilledPlaceholders } from "@/lib/email-templates";
import { replySubject } from "@/lib/instantly-replies";
import { isUuid } from "@/lib/lead-query";
import { isSharedSenderPerson, SHARED_SENDER_EMAIL, SHARED_SENDER_NAME } from "@/lib/shared-sender";
import { CRM_ACTOR_LABEL } from "@/lib/outreach-removals";
import { appendSignature } from "@/lib/signature";
import { formatEasternMoment } from "@/lib/time";
import { requireUser, type CurrentUser } from "./auth";
import { loadSignature } from "./company-settings";
import type { FollowUpResult } from "./follow-up";
import { displayName } from "./lead-summary";
import { assertStepNotSentAlready, openEmailStepOffer, readEmailStep, stepEmailBody, type EmailStep } from "./step-email";
import { completeTaskInTx, publishFollowUpAfterTask, publishTaskChange, type TaskChange } from "./tasks";
import { DoNotCallError, DoNotEmailError, ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError } from "./errors";
import { buildMessage, InvalidAddressError, isPlainAddress, toBase64Url } from "./email-message";
import {
  forgetSharedMailbox,
  GmailNotConnectedError,
  GmailReconnectError,
  hasSharedMailbox,
  markSharedMailboxUsed,
  sharedAccessToken,
  type SharedAccess,
} from "./gmail-connect";
import { currentGoogleClient, GOOGLE_NOT_CONFIGURED_MESSAGE, GoogleApiError, type GoogleClient } from "./google-api";
import { canEditLead } from "./lead-access";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";
import { assertAddressEmailable, assertAddressNotUnsubscribed, assertEmailAllowed, emailKey } from "./outreach";
import { contactIdForEmail, loadContacts } from "./contact-store";

/**
 * Email from the lead record (unit 2.10; docs/done/email.md rules 1, 3 and
 * all-features.md 2 and 5; docs/architecture.md, "Email from the CRM").
 *
 * One email to one lead, through the Gmail API. Since unit 2.15
 * (docs/done/shared-sender.md) it always goes out from the shared mailbox,
 * since unit 3.23 (docs/done/sender-identity.md) as
 * `Hunza Khan <hunza.k@properlypr.com>` and ending with his signature
 * (Settings → Email signature, appended here), with its one permission
 * (src/server/gmail-connect.ts), whoever writes it: the rep is recorded as
 * the sender on the lead's timeline and in `lead_emails.sent_by_id`, never in
 * the message. To is always the lead's working email, read on the server.
 *
 * `sendLeadEmail`, in order:
 *  1. `requireUser()`, the draft (subject and body), the Google client.
 *  2. A first look at the lead, outside any transaction (seen, outreach
 *     allowed, an address): a lead that may not be emailed is refused before
 *     Google is asked anything, not even for a fresh access token. Then the
 *     shared mailbox must be connected.
 *  3. An access token: the stored one, or a fresh one from the refresh token.
 *  4. One transaction: the lead row locked `FOR UPDATE`; who may email it
 *     (admins any lead, reps their own and unassigned ones, as for every
 *     change); `assertEmailAllowed` (do not call, outreach paused, Trash,
 *     do not email, Email allowed = No) and `assertAddressNotUnsubscribed`
 *     (the address unsubscribed on another lead: the conservative reading of
 *     rule 3), or for a Reply (unit 5.4, to an address that need not be this
 *     lead's) `assertAddressEmailable` instead: every lead with that address
 *     must be emailable too (all-features.md rule 2); the `email_sent`
 *     timeline row (status, rep and do-not-call untouched); then Gmail's `users.messages.send`; then `lead_emails` with
 *     Gmail's message and thread ids. If Gmail refuses, the transaction rolls
 *     back and nothing is recorded. Gmail is asked with the lead locked, so it
 *     can't be marked do not call or do not email between the check and the
 *     send.
 *  5. `lead.changed` after the commit: open screens show the row at once.
 *
 * Gmail files the copy in hunza.k's Sent folder itself, and replies come back
 * to hunza.k's inbox (shared-sender.md rule 4; there is no Reply-To).
 */

interface Deps {
  client?: GoogleClient | null;
  now?: () => number;
}

type LeadRow = {
  id: string;
  organizationName: string;
  personName: string | null;
  workingEmail: string | null;
  assignedRepId: string | null;
  deletedAt: Date | null;
  orgDeletedAt: Date | null;
};

async function readLead(reader: Database | Tx, leadId: string, lock: boolean): Promise<LeadRow | null> {
  const query = reader
    .select({
      id: leads.id,
      organizationName: organizations.name,
      personName: leads.personName,
      workingEmail: leads.workingEmail,
      assignedRepId: leads.assignedRepId,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId));
  const [row] = lock ? await query.for("update", { of: leads }).limit(1) : await query.limit(1);
  return row ?? null;
}

const NO_EMAIL_MESSAGE = "This lead has no working email. Add one on the record first.";
const CONTACT_GONE_MESSAGE = "That contact is no longer on this lead, or has no email. Pick another.";

/**
 * Unit 3.10 (done rule several-contacts.md 3): who a new email is to. With
 * `contactId`, that contact of the lead (it must have an email); without,
 * the lead's working email, which is its primary contact's (the contact
 * found by address, or none for a lead with no contact). `several`: the lead
 * has two or more contacts, so the timeline names the contact.
 */
async function readRecipient(
  reader: Database | Tx,
  row: LeadRow,
  contactId: unknown,
): Promise<{ toEmail: string; toName: string | null; contactId: string | null; contact: ContactView | null; contacts: ContactView[] }> {
  const contacts = await loadContacts(reader, row.id);
  if (contactId != null && contactId !== "") {
    const contact = typeof contactId === "string" ? contacts.find((c) => c.id === contactId) : undefined;
    if (!contact || !contact.email?.trim()) throw new InvalidInputError(CONTACT_GONE_MESSAGE);
    return { toEmail: contact.email.trim(), toName: contact.name?.trim() || null, contactId: contact.id, contact, contacts };
  }
  const toEmail = row.workingEmail?.trim() ?? "";
  const key = toEmail.toLowerCase();
  const contact = key ? (contacts.find((c) => c.isPrimary && c.email?.trim().toLowerCase() === key) ?? contacts.find((c) => c.email?.trim().toLowerCase() === key) ?? null) : null;
  return { toEmail, toName: row.personName?.trim() || null, contactId: contact?.id ?? (key ? await contactIdForEmail(reader, row.id, key) : null), contact, contacts };
}

/** The To picker's list (unit 3.10): every contact with an email, the primary first. */
function composeContacts(contacts: ContactView[]): ComposeContact[] {
  return emailableContacts(contacts).map((c) => ({ id: c.id, label: contactWithRole(c), email: c.email!.trim(), isPrimary: c.isPrimary }));
}
const REPLY_GONE_MESSAGE = "That email is no longer on this lead's timeline.";

/** Unit 5.4: the email being answered, and where the reply goes. */
interface ReplyTarget {
  receivedId: string;
  /** The sender's Reply-To if it had one, else its From. */
  toEmail: string;
  toName: string | null;
  subject: string;
  threadId: string;
  rfcMessageId: string | null;
  references: string | null;
}

/**
 * Unit 5.4 (docs/done/email-replies.md rule 5): an email this lead sent to
 * the shared mailbox, to answer from the CRM. Only an email on this lead's
 * own timeline; anything else is "not found".
 */
async function readReplyTarget(reader: Database | Tx, leadId: string, receivedId: unknown): Promise<ReplyTarget> {
  if (typeof receivedId !== "string" || !isUuid(receivedId)) throw new NotFoundError(REPLY_GONE_MESSAGE);
  const [row] = await reader
    .select()
    .from(receivedEmails)
    .where(and(eq(receivedEmails.id, receivedId), eq(receivedEmails.leadId, leadId)))
    .limit(1);
  if (!row) throw new NotFoundError(REPLY_GONE_MESSAGE);
  const toEmail = (row.replyToEmail ?? row.fromEmail).trim().toLowerCase();
  if (!isPlainAddress(toEmail)) throw new InvalidInputError("The sender's address can't be answered from the CRM. Reply from Gmail instead.");
  return {
    receivedId: row.id,
    toEmail,
    toName: row.replyToEmail ? null : row.fromName,
    subject: row.subject,
    threadId: row.gmailThreadId,
    rfcMessageId: row.rfcMessageId,
    references: row.references,
  };
}

/**
 * What the compose panel shows when it opens: from, to, whether connected,
 * and why the server would refuse. With `replyTo` (unit 5.4, a received
 * email's id): To is that email's sender and the subject "Re: …"; the same
 * checks apply, to the sender's address.
 */
export async function getEmailComposeInfo(leadId: string, replyTo?: unknown, stepTaskId?: unknown, contactId?: unknown): Promise<ComposeInfo> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const row = await readLead(db, leadId, false);
  if (!row || row.deletedAt || row.orgDeletedAt || !canEditLead(user, row.assignedRepId)) throw new NotFoundError();
  const reply = replyTo == null ? null : await readReplyTarget(db, leadId, replyTo);
  // Unit 3.10: a new email is to the contact picked (the primary by default).
  const recipient = reply ? null : await readRecipient(db, row, contactId);
  const toEmail = reply ? reply.toEmail : recipient!.toEmail;
  if (!toEmail) throw new InvalidInputError(NO_EMAIL_MESSAGE);
  let blocked: string | null = null;
  try {
    await assertEmailAllowed(db, leadId);
    // A reply may go to an address that isn't this lead's own: every lead with it counts. Unit 3.10: so may
    // a contact's address (another lead's contact), so every lead with it counts for a new email too.
    if (reply) await assertAddressEmailable(db, toEmail);
    else {
      await assertAddressEmailable(db, toEmail, { ignoreTrash: true });
      await assertAddressNotUnsubscribed(db, toEmail);
    }
  } catch (error) {
    // ForbiddenError: a reply's address belongs to a lead in Trash (`assertAddressEmailable`, the dock's class).
    if (error instanceof DoNotCallError || error instanceof DoNotEmailError || (reply && error instanceof ForbiddenError)) {
      blocked = error.message;
    } else throw error;
  }
  // Unit 3.7a-2 (done rule follow-up.md 7): opened from a follow-up step, the draft starts from the
  // body for that step (`stepEmailBody`: its template, or since 3.7b the AI draft from the call's
  // transcript on Email requested's first email); opened without one, the lead's open email step is
  // offered. A reply is never a step's email. A lead that may not be emailed gets neither.
  let stepFields: Pick<ComposeInfo, "step" | "stepNotice" | "stepOffer"> = {};
  if (!reply && !blocked) {
    if (stepTaskId != null) {
      const step = await readEmailStep(db, user, leadId, stepTaskId);
      stepFields = step.ok
        ? { step: { taskId: step.task.id, title: step.title, ...(await stepEmailBody(db, { leadId, key: step.key, user, taskId: step.task.id })) } }
        : { step: null, stepNotice: step.reason };
    } else {
      stepFields = { stepOffer: await openEmailStepOffer(db, user, leadId) };
    }
  }
  return {
    leadId,
    organizationName: row.organizationName,
    toName: reply ? reply.toName : recipient!.toName,
    toEmail,
    ...(recipient ? { contactId: recipient.contactId, contacts: composeContacts(recipient.contacts) } : {}),
    fromName: SHARED_SENDER_NAME,
    fromEmail: SHARED_SENDER_EMAIL,
    signature: await loadSignature(db),
    connected: await hasSharedMailbox(db),
    canConnect: isSharedSenderPerson(user),
    blocked,
    ...(reply ? { reply: { receivedId: reply.receivedId, subject: replySubject(reply.subject) } } : {}),
    ...stepFields,
  };
}

/**
 * Gmail's `users.messages.send` from the shared mailbox, with one retry on a
 * refused access token (revoked early) with a fresh one. Shared by the
 * record's email and the dock's email to an address no lead has (unit 2.14).
 * Gmail refusing the token twice, or the scope, means the permission is gone:
 * GmailReconnectError naming the row (`rethrowFailedSend` forgets it).
 */
export async function sendThroughGmail(
  reader: Tx,
  client: GoogleClient,
  access: SharedAccess,
  raw: string,
  now: () => number,
  /** Unit 5.4: a reply goes into the Gmail thread of the email it answers. */
  threadId: string | null = null,
): Promise<{ id: string; threadId: string | null; mailboxId: string }> {
  // The row whose token actually sent it (after a retry, possibly a reconnected one): `mailboxId` in
  // the answer, so "last email" on Settings is marked on that row.
  let mailboxId = access.mailboxId;
  try {
    try {
      return { ...(await client.sendMessage(access.token, raw, threadId)), mailboxId };
    } catch (error) {
      if (!(error instanceof GoogleApiError) || error.kind !== "unauthorized") throw error;
      const fresh = await sharedAccessToken(reader, client, { force: true, now: now() });
      mailboxId = fresh.mailboxId;
      return { ...(await client.sendMessage(fresh.token, raw, threadId)), mailboxId };
    }
  } catch (error) {
    if (error instanceof GoogleApiError && ["unauthorized", "invalid_grant", "insufficient_scope"].includes(error.kind)) {
      throw new GmailReconnectError(undefined, mailboxId);
    }
    throw error;
  }
}

/**
 * Before the lead's transaction: an access token for the shared mailbox, or
 * the refusal (a permission Google no longer accepts is forgotten first).
 */
export async function accessForSending(db: Database, client: GoogleClient, now: number): Promise<SharedAccess> {
  try {
    return await sharedAccessToken(db, client, { now });
  } catch (error) {
    return rethrowFailedSend(db, error);
  }
}

/**
 * After a send failed (the transaction rolled back, nothing recorded): a
 * permission Google no longer accepts is forgotten (outside the transaction,
 * so it sticks) and everyone is told the shared mailbox is not connected; a
 * timeout says to check the Sent folder; anything else is thrown as it is.
 */
export async function rethrowFailedSend(db: Database, error: unknown): Promise<never> {
  if (error instanceof GmailReconnectError) {
    await forgetSharedMailbox(db, error.mailboxId);
    throw error;
  }
  if (error instanceof GoogleApiError && error.kind === "timeout") {
    throw new GoogleApiError(
      "timeout",
      `Gmail didn't answer in time, so the CRM didn't record this email. Check the Sent folder of ${SHARED_SENDER_EMAIL} before sending it again.`,
    );
  }
  throw error;
}

/**
 * R05-D (Run 3): one timeline entry for a send from a follow-up step that
 * Gmail refused or didn't answer (nothing was recorded as sent; the step is
 * still open and still due when it was). By "CRM (automatic)", naming who
 * pressed Send. Best effort: a failure to write it is logged, and the
 * original error is what the person sees.
 */
async function recordStepSendFailure(db: Database, user: CurrentUser, leadId: string, taskId: unknown, error: Error): Promise<void> {
  try {
    if (typeof taskId !== "string" || !isUuid(taskId)) return;
    const [row] = await db
      .select({ title: tasks.title, dueAt: tasks.dueAt, status: tasks.status, leadStatus: leads.status })
      .from(tasks)
      .innerJoin(leads, eq(tasks.leadId, leads.id))
      .where(and(eq(tasks.id, taskId), eq(tasks.leadId, leadId)))
      .limit(1);
    if (!row || row.status !== "open") return;
    const why =
      error instanceof GoogleApiError && error.kind === "timeout"
        ? `Gmail didn't answer in time, so it may or may not have gone: check the Sent folder of ${SHARED_SENDER_EMAIL} before sending again`
        : error instanceof GmailReconnectError
          ? "the shared mailbox needs connecting again"
          : `Gmail refused it (${error.message.replace(/\.$/, "")})`;
    await db.insert(leadStatusHistory).values({
      leadId,
      kind: "track_step",
      fromStatus: row.leadStatus,
      toStatus: row.leadStatus,
      source: "crm",
      changedById: null,
      actorLabel: CRM_ACTOR_LABEL,
      note: `Send failed: the email from “${row.title}” (sent by ${displayName(user) ?? user.email}) wasn't recorded as sent: ${why}. The step stays open, still due ${formatEasternMoment(row.dueAt)}.`,
    });
  } catch (failure) {
    console.error(`A failed send on lead ${leadId} couldn't be recorded on its timeline.`, failure);
  }
}

/**
 * Sends one email to the lead from the shared mailbox (see the module
 * comment). Throws NotFoundError, InvalidInputError, DoNotCallError (and
 * OutreachPausedError), DoNotEmailError (and AddressUnsubscribedError),
 * GmailNotConnectedError, GmailReconnectError, NotConfiguredError or
 * GoogleApiError; in every one of those cases nothing was sent.
 */
export async function sendLeadEmail(
  leadId: string,
  /** Unit 3.10: `contactId`, the contact picked in To (default: the primary, the lead's working email). */
  draft: { subject?: unknown; body?: unknown; contactId?: unknown },
  deps: Deps & {
    /**
     * Unit 5.4 (docs/done/email-replies.md rule 5): the id of an email on this
     * lead's timeline that this answers. To is its sender (its Reply-To if it
     * had one); the message carries `In-Reply-To` and `References` and goes
     * into the same Gmail thread. Every check below is the same, applied to
     * that address.
     */
    replyTo?: unknown;
    /**
     * Unit 3.7a-2 (done rule follow-up.md 7): written from this follow-up
     * step's compose panel. No template placeholder may be left in it, and
     * with `complete` the step is marked done in the same transaction as the
     * email's row (when it is still open and the person's to complete); the
     * follow-up engine then sets the next step.
     */
    step?: { taskId: unknown; complete: boolean } | null;
  } = {},
): Promise<EmailSent> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const checked = checkDraft(draft ?? {});
  if (!checked.ok) throw new InvalidInputError(checked.error);
  const { subject, body } = checked.draft;
  const fromStep = deps.step && deps.replyTo == null ? deps.step : null;
  // Rule 7: the rep edits the template before it goes; a placeholder the CRM couldn't fill never reaches a client.
  const unfilled = fromStep ? unfilledMessage(unfilledPlaceholders(subject, body)) : null;
  if (unfilled) throw new InvalidInputError(unfilled);
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) throw new NotConfiguredError(GOOGLE_NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const db = await getDb();
  const replying = deps.replyTo != null;

  // 2. A first look, so a lead that may not be emailed costs no Google call at all.
  const seen = await readLead(db, leadId, false);
  if (!seen || seen.deletedAt || seen.orgDeletedAt || !canEditLead(user, seen.assignedRepId)) throw new NotFoundError();
  await assertEmailAllowed(db, leadId);
  const firstTo = replying ? (await readReplyTarget(db, leadId, deps.replyTo)).toEmail : (await readRecipient(db, seen, draft?.contactId)).toEmail;
  if (!emailKey(firstTo)) throw new InvalidInputError(NO_EMAIL_MESSAGE);
  await assertAddressEmailable(db, firstTo!, { ignoreTrash: !replying });
  if (!replying) await assertAddressNotUnsubscribed(db, firstTo!);
  // Unit 8.3 (rep-workflow-fixes.md 3B): a replayed Send for an email step whose email went already sends nothing.
  if (fromStep) await assertStepNotSentAlready(db, leadId, fromStep.taskId);
  if (!(await hasSharedMailbox(db))) throw new GmailNotConnectedError();

  // 3. The access token, outside the transaction (a refresh is a Google call).
  let access: SharedAccess;
  try {
    access = await accessForSending(db, client, now());
  } catch (error) {
    // R05-D (Run 3): the mailbox needing reconnecting, found here, is a failed send from the step too.
    if (fromStep && (error instanceof GoogleApiError || error instanceof GmailReconnectError)) {
      await recordStepSendFailure(db, user, leadId, fromStep.taskId, error);
    }
    throw error;
  }

  // 4. Under the lead's lock: the checks that count, the timeline row, Gmail, Gmail's ids.
  let outcome;
  try {
    outcome = await db.transaction(async (tx) => {
      const row = await readLead(tx, leadId, true);
      if (!row || row.deletedAt || row.orgDeletedAt || !canEditLead(user, row.assignedRepId)) throw new NotFoundError();
      await assertEmailAllowed(tx, leadId);
      const reply = replying ? await readReplyTarget(tx, leadId, deps.replyTo) : null;
      // Unit 3.10 (several-contacts.md 3): the contact picked, else the primary (the lead's working email).
      const recipient = reply ? null : await readRecipient(tx, row, draft?.contactId);
      const toEmail = reply ? reply.toEmail : recipient!.toEmail;
      if (!toEmail) throw new InvalidInputError(NO_EMAIL_MESSAGE);
      // Unit 5.4: a reply's address may belong to other leads; any of them that may not be emailed refuses it.
      // Unit 3.10 (several-contacts.md 6): so may a contact's address, so a new email runs the same check.
      await assertAddressEmailable(tx, toEmail, { ignoreTrash: !reply });
      if (!reply) await assertAddressNotUnsubscribed(tx, toEmail);
      // The timeline names the contact when the lead has several (rule 3: which contact it was with).
      const contactLine =
        recipient?.contact && recipient.contacts.length > 1 ? `\nTo contact: ${contactWithRole(recipient.contact)}` : "";

      // Unit 3.23 (done rule sender-identity.md 2): Hunza Khan's signature, as Settings has it now, under
      // every email, whoever wrote it; the rep can't leave it off (the panel shows it read-only).
      const sentBody = appendSignature(body, await loadSignature(tx));

      let raw: string;
      try {
        raw = toBase64Url(
          buildMessage({
            toName: reply ? reply.toName : recipient!.toName,
            toEmail,
            subject,
            body: sentBody,
            date: new Date(now()),
            ...(reply
              ? {
                  inReplyTo: reply.rfcMessageId,
                  references: [reply.references, reply.rfcMessageId].filter(Boolean).join(" ") || null,
                }
              : {}),
          }),
        );
      } catch (error) {
        if (error instanceof InvalidAddressError) throw new InvalidInputError(error.message);
        throw error;
      }

      // Done rules email.md 4 and shared-sender.md 4: the rep who sent it (the row's author), when and
      // the subject, from the shared mailbox; nothing else about the lead changes.
      const applied = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
        set: {},
        history: {
          kind: "email_sent",
          fromStatus: lead.status,
          toStatus: lead.status,
          source: "manual",
          note: emailSentNote(subject, SHARED_SENDER_EMAIL, toEmail) + contactLine,
          contactId: recipient?.contactId ?? null,
        },
      }));

      // Unit 3.7a-2: the step this email was written from, locked after the lead and read before Gmail
      // is asked, so whether it can be completed is settled before anything is sent.
      const step = fromStep ? await readEmailStep(tx, user, leadId, fromStep.taskId, { lock: true }) : null;
      // Unit 8.3 (3B): under the step's lock, so two Sends at once deliver once: the second finds the step done.
      if (fromStep && step && !step.ok) await assertStepNotSentAlready(tx, leadId, fromStep.taskId);

      const sent = await sendThroughGmail(tx, client, access, raw, now, reply?.threadId ?? null);

      const sentAt = new Date(now());
      await tx.insert(leadEmails).values({
        leadId,
        historyId: applied.row?.id ?? null,
        sentById: user.id,
        fromEmail: SHARED_SENDER_EMAIL,
        toEmail,
        subject,
        // Unit 3.7b-2: the text as sent (since 3.23 with the signature), so a later AI draft for the lead
        // doesn't repeat it (done rule follow-up.md 9a).
        bodyText: sentBody,
        gmailMessageId: sent.id,
        gmailThreadId: sent.threadId,
        sentAt,
        // Unit 3.10: which contact it was to (null for a reply, or a lead with no contact).
        contactId: recipient?.contactId ?? null,
      });
      await markSharedMailboxUsed(tx, sent.mailboxId, sentAt);
      const stepOutcome = step ? await completeStepWithEmail(tx, user, leadId, step, fromStep!.complete, subject) : null;
      return { applied, toEmail, sentAt, stepOutcome };
    });
  } catch (error) {
    // R05-D (Run 3): an allowed send that failed at Gmail leaves the step open with its original deadline and
    // one failure entry on the timeline; a retry that succeeds completes the step once.
    if (fromStep && (error instanceof GoogleApiError || error instanceof GmailReconnectError)) {
      await recordStepSendFailure(db, user, leadId, fromStep.taskId, error);
    }
    return rethrowFailedSend(db, error);
  }

  // 5. Committed: sent and recorded. A failed publish only costs open screens the live update.
  try {
    await publishAppliedChange(db, user, leadId, outcome.applied);
  } catch (error) {
    console.error("Email sent and recorded, but the change wasn't published", error instanceof Error ? error.message : error);
  }
  const stepOutcome = outcome.stepOutcome;
  if (stepOutcome?.change) {
    publishTaskChange(stepOutcome.change);
    await publishFollowUpAfterTask(db, leadId, stepOutcome.followUp);
  }
  return {
    sentAt: outcome.sentAt.toISOString(),
    subject,
    toEmail: outcome.toEmail,
    fromEmail: SHARED_SENDER_EMAIL,
    ...(stepOutcome ? { step: stepOutcome.result } : {}),
  };
}

/** Why an email from a step didn't complete it, when the rep left "Mark the step done" unticked. */
const STEP_LEFT_OPEN = "The step was left open, as you chose.";
const STEP_NOT_COMPLETED = "The email was sent, but the step couldn't be marked done. Complete it under Tasks.";

/**
 * Unit 3.7a-2: after the email is sent and recorded, inside its transaction:
 * marks the step done ("Task completed by Sehar: … Done by sending the email
 * “…”.", then the engine's next step), when it was asked for and the step can
 * be. In a savepoint, so a failure here can't roll back the record of an
 * email Gmail has already sent; the rep is told to complete it by hand.
 */
async function completeStepWithEmail(
  tx: Tx,
  user: CurrentUser,
  leadId: string,
  step: EmailStep,
  complete: boolean,
  subject: string,
): Promise<{ result: NonNullable<EmailSent["step"]>; change: TaskChange | null; followUp: FollowUpResult | null }> {
  if (!step.ok) return { result: { title: "", completed: false, note: step.reason }, change: null, followUp: null };
  if (!complete) return { result: { title: step.title, completed: false, note: STEP_LEFT_OPEN }, change: null, followUp: null };
  try {
    const done = await tx.transaction(async (sp) => {
      const [lead] = await sp.select().from(leads).where(eq(leads.id, leadId)).limit(1);
      return completeTaskInTx(sp, user, lead, step.task, {
        extraLine: `Done by sending the email “${subject}”.`,
        why: `email sent by ${displayName(user) ?? user.email}`,
        // After the email's own row (written at the transaction's now()).
        createdAt: sql<Date>`now() + interval '2 milliseconds'` as SQL<Date>,
      });
    });
    return { result: { title: step.title, completed: true, note: null }, ...done };
  } catch (error) {
    console.error("An email was sent from a follow-up step, but the step wasn't completed", error instanceof Error ? error.name : "error");
    return { result: { title: step.title, completed: false, note: STEP_NOT_COMPLETED }, change: null, followUp: null };
  }
}
