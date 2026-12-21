import { eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { gmailConnections, leadEmails, leads, organizations } from "@/db/schema";
import { checkDraft, emailSentNote, type ComposeInfo, type EmailSent } from "@/lib/email";
import { isUuid } from "@/lib/lead-query";
import { requireUser } from "./auth";
import { DoNotCallError, DoNotEmailError, InvalidInputError, NotConfiguredError, NotFoundError } from "./errors";
import { buildMessage, InvalidAddressError, toBase64Url } from "./email-message";
import {
  forgetGmailConnection,
  gmailAccessToken,
  GmailNotConnectedError,
  GmailReconnectError,
  hasGmailConnection,
} from "./gmail-connect";
import { currentGoogleClient, GOOGLE_NOT_CONFIGURED_MESSAGE, GoogleApiError, type GoogleClient } from "./google-api";
import { canEditLead } from "./lead-access";
import { displayName } from "./lead-summary";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";
import { assertAddressNotUnsubscribed, assertEmailAllowed, emailKey } from "./outreach";

/**
 * Email from the lead record (unit 2.10; docs/done/email.md rules 1 to 4 and
 * all-features.md 2 and 5; docs/architecture.md, "Email from the CRM").
 *
 * One email to one lead, from the person's own Google Workspace mailbox,
 * through the Gmail API with the permission they gave
 * (src/server/gmail-connect.ts). From is always the person's own address
 * (the account they signed in with, which the permission was checked
 * against); To is always the lead's working email, read on the server.
 *
 * `sendLeadEmail`, in order:
 *  1. `requireUser()`, the draft (subject and body), the Google client.
 *  2. A first look at the lead, outside any transaction (seen, outreach
 *     allowed, an address): a lead that may not be emailed is refused before
 *     Google is asked anything, not even for a fresh access token.
 *  3. An access token: the stored one, or a fresh one from the refresh token.
 *  4. One transaction: the lead row locked `FOR UPDATE`; who may email it
 *     (admins any lead, reps their own and unassigned ones, as for every
 *     change); `assertEmailAllowed` (do not call, outreach paused, Trash,
 *     do not email, Email allowed = No) and `assertAddressNotUnsubscribed`
 *     (the address unsubscribed on another lead: the conservative reading of
 *     rule 3); the `email_sent` timeline row (status, rep and do-not-call
 *     untouched); then Gmail's `users.messages.send`; then `lead_emails` with
 *     Gmail's message and thread ids. If Gmail refuses, the transaction rolls
 *     back and nothing is recorded. Gmail is asked with the lead locked, so it
 *     can't be marked do not call or do not email between the check and the
 *     send.
 *  5. `lead.changed` after the commit: open screens show the row at once.
 *
 * Gmail files the copy in the sender's Sent folder itself (rule 4).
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

/** What the compose panel shows when it opens: from, to, whether connected, and why the server would refuse. */
export async function getEmailComposeInfo(leadId: string): Promise<ComposeInfo> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const row = await readLead(db, leadId, false);
  if (!row || row.deletedAt || row.orgDeletedAt || !canEditLead(user, row.assignedRepId)) throw new NotFoundError();
  const toEmail = row.workingEmail?.trim() ?? "";
  if (!toEmail) throw new InvalidInputError(NO_EMAIL_MESSAGE);
  let blocked: string | null = null;
  try {
    await assertEmailAllowed(db, leadId);
    await assertAddressNotUnsubscribed(db, toEmail);
  } catch (error) {
    if (error instanceof DoNotCallError || error instanceof DoNotEmailError) blocked = error.message;
    else throw error;
  }
  return {
    leadId,
    organizationName: row.organizationName,
    toName: row.personName?.trim() || null,
    toEmail,
    fromName: displayName(user),
    fromEmail: user.email,
    connected: await hasGmailConnection(db, user.id),
    blocked,
  };
}

/** Gmail refused the access token twice, or the scope: the permission is gone. */
function reconnectFor(error: GoogleApiError): GmailReconnectError | null {
  if (error.kind === "insufficient_scope") {
    return new GmailReconnectError("Your Google permission no longer includes sending email. Connect again to send.");
  }
  if (error.kind === "unauthorized" || error.kind === "invalid_grant") return new GmailReconnectError();
  return null;
}

/**
 * Gmail's `users.messages.send` as `userId`, with one retry on a refused
 * access token (revoked early) with a fresh one. Shared by the record's email
 * and the dock's email to an address no lead has (unit 2.14).
 */
export async function sendThroughGmail(
  reader: Tx,
  userId: string,
  client: GoogleClient,
  accessToken: string,
  raw: string,
  now: () => number,
): Promise<{ id: string; threadId: string | null }> {
  try {
    return await client.sendMessage(accessToken, raw);
  } catch (error) {
    if (!(error instanceof GoogleApiError) || error.kind !== "unauthorized") throw error;
    const fresh = await gmailAccessToken(reader, userId, client, { force: true, now: now() });
    return client.sendMessage(fresh, raw);
  }
}

/**
 * After a send failed (the transaction rolled back, nothing recorded): a
 * permission Google no longer accepts is forgotten and the person is asked to
 * connect again; a timeout says to check the Sent folder; anything else is
 * thrown as it is.
 */
export async function rethrowFailedSend(db: Database, userId: string, error: unknown): Promise<never> {
  if (error instanceof GoogleApiError) {
    const reconnect = reconnectFor(error);
    if (reconnect) {
      await forgetGmailConnection(db, userId);
      throw reconnect;
    }
    if (error.kind === "timeout") {
      throw new GoogleApiError(
        "timeout",
        "Gmail didn't answer in time, so the CRM didn't record this email. Check your Gmail Sent folder before sending it again.",
      );
    }
  }
  if (error instanceof GmailReconnectError) await forgetGmailConnection(db, userId);
  throw error;
}

/**
 * Sends one email to the lead from the person's own Gmail (see the module
 * comment). Throws NotFoundError, InvalidInputError, DoNotCallError (and
 * OutreachPausedError), DoNotEmailError (and AddressUnsubscribedError),
 * GmailNotConnectedError, GmailReconnectError, NotConfiguredError or
 * GoogleApiError; in every one of those cases nothing was sent.
 */
export async function sendLeadEmail(leadId: string, draft: { subject?: unknown; body?: unknown }, deps: Deps = {}): Promise<EmailSent> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const checked = checkDraft(draft ?? {});
  if (!checked.ok) throw new InvalidInputError(checked.error);
  const { subject, body } = checked.draft;
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) throw new NotConfiguredError(GOOGLE_NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const db = await getDb();

  // 2. A first look, so a lead that may not be emailed costs no Google call at all.
  const seen = await readLead(db, leadId, false);
  if (!seen || seen.deletedAt || seen.orgDeletedAt || !canEditLead(user, seen.assignedRepId)) throw new NotFoundError();
  await assertEmailAllowed(db, leadId);
  if (!emailKey(seen.workingEmail)) throw new InvalidInputError(NO_EMAIL_MESSAGE);
  await assertAddressNotUnsubscribed(db, seen.workingEmail!);
  if (!(await hasGmailConnection(db, user.id))) throw new GmailNotConnectedError();

  // 3. The access token, outside the transaction (a refresh is a Google call).
  const accessToken = await gmailAccessToken(db, user.id, client, { now: now() });

  // 4. Under the lead's lock: the checks that count, the timeline row, Gmail, Gmail's ids.
  let outcome;
  try {
    outcome = await db.transaction(async (tx) => {
      const row = await readLead(tx, leadId, true);
      if (!row || row.deletedAt || row.orgDeletedAt || !canEditLead(user, row.assignedRepId)) throw new NotFoundError();
      await assertEmailAllowed(tx, leadId);
      const toEmail = row.workingEmail?.trim() ?? "";
      if (!toEmail) throw new InvalidInputError(NO_EMAIL_MESSAGE);
      await assertAddressNotUnsubscribed(tx, toEmail);

      let raw: string;
      try {
        raw = toBase64Url(
          buildMessage({
            fromName: displayName(user),
            fromEmail: user.email,
            toName: row.personName?.trim() || null,
            toEmail,
            subject,
            body,
            date: new Date(now()),
          }),
        );
      } catch (error) {
        if (error instanceof InvalidAddressError) throw new InvalidInputError(error.message);
        throw error;
      }

      // Done rule email.md 4: who, when and the subject; nothing else about the lead changes.
      const applied = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
        set: {},
        history: {
          kind: "email_sent",
          fromStatus: lead.status,
          toStatus: lead.status,
          source: "manual",
          note: emailSentNote(subject, user.email, toEmail),
        },
      }));

      const sent = await sendThroughGmail(tx, user.id, client, accessToken, raw, now);

      const sentAt = new Date(now());
      await tx.insert(leadEmails).values({
        leadId,
        historyId: applied.row?.id ?? null,
        sentById: user.id,
        fromEmail: user.email,
        toEmail,
        subject,
        gmailMessageId: sent.id,
        gmailThreadId: sent.threadId,
        sentAt,
      });
      await tx
        .update(gmailConnections)
        .set({ lastSentAt: sentAt, updatedAt: sentAt })
        .where(eq(gmailConnections.userId, user.id));
      return { applied, toEmail, sentAt };
    });
  } catch (error) {
    return rethrowFailedSend(db, user.id, error);
  }

  // 5. Committed: sent and recorded. A failed publish only costs open screens the live update.
  try {
    await publishAppliedChange(db, user, leadId, outcome.applied);
  } catch (error) {
    console.error("Email sent and recorded, but the change wasn't published", error instanceof Error ? error.message : error);
  }
  return { sentAt: outcome.sentAt.toISOString(), subject, toEmail: outcome.toEmail, fromEmail: user.email };
}
