import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, receivedEmails, reviewItems, users } from "@/db/schema";
import type { EmailReviewView } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { receivedEmailNote, senderLabel, snippetOf, storedPauseExemptReason } from "@/lib/mailbox";
import { requireUser, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors";
import { displayName, loadSummary } from "./lead-summary";
import type { MailboxActor, Tx } from "./leads";
import { publishQuietly, recordOnLeadInTx } from "./mailbox-poll";

/**
 * Review for emails that matched no lead (unit 5.4; docs/done/email-replies.md
 * rule 3): the `email_unmatched` items the inbox poll adds
 * (src/server/mailbox-poll.ts). They have no lead, so only admins see them
 * (src/server/review.ts); only admins sort them out.
 *
 * - Attach to a lead (`attachEmailToLead`): the email goes on that lead's
 *   timeline as if it had matched ("Attached from Review by …"), the lead's
 *   rep is notified, the item is resolved, and the thread is linked: the
 *   `received_emails` row now has the lead, so later messages in the same
 *   Gmail thread match it on their own.
 * - Dismiss: Review's "Mark resolved" (`resolveReviewItem`), which also
 *   clears the email's text and attachment names; only its headers stay (so
 *   the same message is never brought back by a later read).
 */

export const EMAIL_UNMATCHED = "email_unmatched" as const;
const SORTED_OUT = "That email was already sorted out, or it is no longer on Review.";
const LEAD_GONE = "That lead no longer exists or is in Trash.";

function assertAdmin(user: CurrentUser) {
  if (user.role !== "admin") throw new ForbiddenError("Only admins can sort out emails that matched no lead.");
}

/** The email behind each `email_unmatched` row on Review, with the leads that share its address. */
export async function loadEmailReviewViews(
  db: Database,
  rows: { id: string; reason: string; details: Record<string, unknown> | null }[],
): Promise<Map<string, EmailReviewView>> {
  const out = new Map<string, EmailReviewView>();
  const items = rows.filter((r) => r.reason === EMAIL_UNMATCHED);
  if (!items.length) return out;
  const emails = await db
    .select()
    .from(receivedEmails)
    .where(inArray(receivedEmails.reviewItemId, items.map((i) => i.id)));
  const byItem = new Map(emails.map((e) => [e.reviewItemId!, e]));
  const candidateIds = [
    ...new Set(
      items.flatMap((i) => (Array.isArray(i.details?.candidateLeadIds) ? i.details!.candidateLeadIds : [])).filter(
        (x): x is string => typeof x === "string" && isUuid(x),
      ),
    ),
  ];
  const candidates = candidateIds.length
    ? await db
        .select({ leadId: leads.id, organizationName: organizations.name, repName: users.name, repEmail: users.email })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .leftJoin(users, eq(leads.assignedRepId, users.id))
        .where(and(inArray(leads.id, candidateIds), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    : [];
  const candidateById = new Map(candidates.map((c) => [c.leadId, c]));
  for (const item of items) {
    const email = byItem.get(item.id);
    if (!email) continue;
    const listed = (Array.isArray(item.details?.candidateLeadIds) ? item.details!.candidateLeadIds : []) as unknown[];
    out.set(item.id, {
      receivedId: email.id,
      fromName: email.fromName,
      fromEmail: email.fromEmail,
      replyToEmail: email.replyToEmail,
      subject: email.subject,
      receivedAt: email.receivedAt.toISOString(),
      snippet: snippetOf(email.bodyText ?? ""),
      attachmentNames: Array.isArray(email.attachmentNames) ? email.attachmentNames : [],
      gmailMessageId: email.gmailMessageId,
      gmailThreadId: email.gmailThreadId,
      candidates: listed.flatMap((id) => {
        const c = typeof id === "string" ? candidateById.get(id) : undefined;
        return c
          ? [{ leadId: c.leadId, organizationName: c.organizationName, assignedRepName: c.repEmail ? displayName({ name: c.repName, email: c.repEmail }) : null }]
          : [];
      }),
    });
  }
  return out;
}

/**
 * "Attach to lead" on Review (admins): see the module comment. Refused with
 * ConflictError when someone sorted it out first, NotFoundError for a lead
 * that doesn't exist or is in Trash.
 */
export interface AttachEmailResult {
  itemId: string;
  leadId: string;
  organizationName: string;
  /** The lead as it is now, for the person's own screen. */
  lead: LeadSummary | null;
}

export async function attachEmailToLead(itemId: unknown, leadId: unknown): Promise<AttachEmailResult> {
  const user = await requireUser();
  assertAdmin(user);
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new ConflictError(SORTED_OUT);
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError(LEAD_GONE);
  const db = await getDb();
  const attachedBy = displayName(user) ?? user.email;
  const outcome = await db.transaction(async (tx: Tx) => {
    // The lead first, the order every lead writer locks in.
    const [lead] = await tx
      .select({ id: leads.id, deletedAt: leads.deletedAt, organizationName: organizations.name, organizationDeletedAt: organizations.deletedAt })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, leadId))
      .for("update", { of: leads })
      .limit(1);
    if (!lead || lead.deletedAt || lead.organizationDeletedAt) throw new NotFoundError(LEAD_GONE);
    const [item] = await tx
      .select({ id: reviewItems.id, resolvedAt: reviewItems.resolvedAt })
      .from(reviewItems)
      .where(and(eq(reviewItems.id, itemId), eq(reviewItems.reason, EMAIL_UNMATCHED)))
      .for("update")
      .limit(1);
    if (!item || item.resolvedAt) throw new ConflictError(SORTED_OUT);
    const [email] = await tx.select().from(receivedEmails).where(eq(receivedEmails.reviewItemId, itemId)).for("update").limit(1);
    if (!email || email.leadId || email.dismissedAt) throw new ConflictError(SORTED_OUT);
    const at = new Date();
    await tx
      .update(receivedEmails)
      .set({ leadId, matchedBy: "attached", attachedById: user.id, attachedAt: at, updatedAt: at })
      .where(eq(receivedEmails.id, email.id));
    const actor: MailboxActor = { system: "mailbox", label: senderLabel(email.fromName, email.fromEmail).slice(0, 200) };
    // Unit 5.5a (cadences.md 2): a person's reply attached to the lead pauses its follow-up; an automated one doesn't.
    const applied = await recordOnLeadInTx(tx, actor, leadId, email.id, receivedEmailNote(email.subject, email.fromName, email.fromEmail, attachedBy), {
      automated: storedPauseExemptReason(email) !== null,
    });
    await tx.update(reviewItems).set({ resolvedAt: at, resolvedById: user.id, updatedAt: at }).where(eq(reviewItems.id, itemId));
    // Unit 6.3: the admin's own row (the lead's row, by the mailbox, was written with the change). The subject, never the text.
    await audit(tx, {
      actor: user,
      action: "received_email.attached",
      target: { type: "received_email", id: email.id, label: `${email.subject ?? "(no subject)"} (${lead.organizationName})` },
      before: { leadId: null },
      after: { leadId },
      details: { from: email.fromEmail, reviewItemId: itemId },
    });
    return { actor, applied, organizationName: lead.organizationName };
  });
  await publishQuietly(db, outcome.actor, leadId, outcome.applied);
  return { itemId, leadId, organizationName: outcome.organizationName, lead: await loadSummary(db, leadId) };
}

/**
 * Dismissing an `email_unmatched` item (inside `resolveReviewItem`'s
 * transaction): the email's text and attachment names are cleared; its
 * headers stay so a later read doesn't bring it back.
 */
export async function dismissEmailInTx(tx: Tx, itemId: string, userId: string): Promise<void> {
  const at = new Date();
  await tx
    .update(receivedEmails)
    .set({ bodyText: null, attachmentNames: [], dismissedAt: at, dismissedById: userId, updatedAt: at })
    .where(and(eq(receivedEmails.reviewItemId, itemId), isNull(receivedEmails.leadId)));
}
