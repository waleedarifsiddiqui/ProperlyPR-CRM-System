import { and, eq, isNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, reviewItems } from "@/db/schema";
import { deriveEmailBlock, type EmailBlock, type EmailPromise, type EmailSystem, type SenderState } from "@/lib/email-blockers";
import { isUuid } from "@/lib/lead-query";
import { outreachBlock } from "@/lib/outreach";
import { isSharedSenderPerson } from "@/lib/shared-sender";
import { requireUser, type CurrentUser } from "./auth";
import { companyCalendarState } from "./calendar-connect";
import { hasSharedMailbox } from "./gmail-connect";
import { currentGoogleClient } from "./google-api";
import { canEditLead } from "./lead-access";
import { DNC_PHONE_REASON } from "./outreach";
import type { Tx } from "./leads";

/**
 * Unit 8.3 (rep-workflow-fixes.md section 3): the server side of the one
 * derivation in src/lib/email-blockers.ts.
 *
 * - `loadEmailSystem`: what the screens can't know from a lead: whether the
 *   shared mailbox can send (the check `sendLeadEmail` makes,
 *   `hasSharedMailbox`, and Google being set up at all), whether the company
 *   calendar can take an invite (`companyCalendarState`, the booking path's
 *   check), and who is looking (an admin; the shared mailbox's owner, the
 *   only person who can connect it). No Google call.
 * - `leadEmailBlock`: the block for one lead, read from the same columns the
 *   send path's guards read (`assertEmailAllowed`: do not call, the open
 *   `dnc_phone` Review item, do not email, Email allowed; the rep for
 *   `canEditLead`; the working and published addresses). Tests compare it
 *   with the real refusals, so the screens and the server can't drift apart.
 *
 * Neither grants or refuses anything: the send and invite paths keep their
 * own checks at dispatch.
 */

type Reader = Database | Tx;

export async function loadEmailSystem(db: Reader, user: Pick<CurrentUser, "role" | "email">): Promise<EmailSystem> {
  const configured = currentGoogleClient() !== null;
  const sender: SenderState = !configured ? "not_configured" : (await hasSharedMailbox(db)) ? "connected" : "not_connected";
  return {
    sender,
    calendar: await companyCalendarState(db),
    viewer: { admin: user.role === "admin", sharedSender: isSharedSenderPerson(user) },
  };
}

/** `loadEmailSystem` for the signed-in person (GET /api/email-system). */
export async function getEmailSystem(): Promise<EmailSystem> {
  const user = await requireUser();
  return loadEmailSystem(await getDb(), user);
}

/**
 * The block for one lead and promise, as the screens derive it, from the
 * database. Null for a lead that isn't there or is in Trash (the send path
 * answers "not found" for those).
 */
export async function leadEmailBlock(
  db: Reader,
  user: CurrentUser,
  leadId: string,
  { promise, appointmentAt = null, now, system }: { promise: EmailPromise; appointmentAt?: string | null; now: Date; system?: EmailSystem },
): Promise<EmailBlock | null> {
  if (!isUuid(leadId)) return null;
  const [row] = await db
    .select({
      assignedRepId: leads.assignedRepId,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      workingEmail: leads.workingEmail,
      publishedEmailCandidate: leads.publishedEmailCandidate,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!row || row.deletedAt || row.orgDeletedAt) return null;
  const [paused] = await db
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, DNC_PHONE_REASON), isNull(reviewItems.resolvedAt)))
    .limit(1);
  return deriveEmailBlock({
    lead: {
      canEdit: canEditLead(user, row.assignedRepId),
      doNotCall: row.doNotCall,
      outreachBlock: outreachBlock({ doNotCall: row.doNotCall, dncPhoneReviewOpen: Boolean(paused) }),
      doNotEmail: row.doNotEmail,
      emailAllowed: row.emailAllowed,
      workingEmail: row.workingEmail,
      publishedEmailCandidate: row.publishedEmailCandidate,
    },
    promise,
    appointmentAt,
    now,
    system: system ?? (await loadEmailSystem(db, user)),
  });
}
