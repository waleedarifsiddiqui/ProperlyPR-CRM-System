import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leads, organizations, users } from "@/db/schema";
import type { LeadSummary } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { requireUser } from "@/server/auth";
import { attachCallsMatchingLeads, callContactName, readUnmatchedCallItem } from "./call-review";
import { ConflictError, InvalidInputError } from "./errors";
import { displayName } from "./lead-summary";
import { createOrganization } from "./organizations";
import { leadHasPhone } from "./contact-store";

/**
 * "Create lead from this call" on Review (unit 2.17; done rules
 * docs/done/campaign-import.md 3 and 2, all-features.md 2 and 5;
 * docs/architecture.md, "Campaign contacts into the CRM").
 *
 * On a call that matched no lead (`unmatched_call`), an admin or the rep who
 * made or took the call (`canSortOutCall`, checked on the server by
 * `readUnmatchedCallItem` and again under the locks when the call is
 * attached) creates, in one click, an organization and its lead from the
 * call: the organization's and the person's name are the name JustCall had
 * for the other party (`contact_name`), or the number when it had none; the
 * phone is the call's number; status New; assigned to the rep who made or
 * took the call (an approved CRM user); when JustCall's agent isn't one, the
 * assignment rules give it to the next rep in the rotation (unit 3.3), or
 * nobody when the rotation is empty. It is "Add organization from this call" without the form:
 * `createOrganization` with `fromCallId`, so the new lead gets Add
 * organization's Review checks and notifications, the call is attached to it
 * exactly as "Attach to lead" does (its disposition applies) and the item is
 * resolved, all in one transaction. Then any other open "matched no lead"
 * items with the same number are attached to the new lead too
 * (`attachCallsMatchingLeads`, rule 2).
 *
 * Refused (nothing created): a call whose number isn't a US number the CRM
 * can store; a number on a do-not-call lead, in Trash or not (all-features
 * 2 and 5: nobody makes a callable lead of someone who asked not to be
 * called); a number an organization outside Trash has now (attach the call
 * to it instead; another rep's isn't named). Nothing here calls, texts,
 * emails or exports anyone.
 */

export interface LeadFromCallResult {
  itemId: string;
  organizationId: string;
  organizationName: string;
  /** The new lead as it is now (with the call applied), for the person's own screen. */
  lead: LeadSummary | null;
  /** Other calls to the same number that were attached to the new lead and left Review. */
  alsoAttached: number;
}

export async function createLeadFromCall(itemId: string): Promise<LeadFromCallResult> {
  const user = await requireUser();
  const db = await getDb();
  const { itemId: id, call } = await readUnmatchedCallItem(db, user, itemId);

  const phone = call.contactPhone;
  if (!phone) {
    throw new InvalidInputError("The call's number isn't a 10-digit US number, so the CRM can't make a lead from it. Use Add organization instead.");
  }
  const holders = await db
    .select({ doNotCall: leads.doNotCall, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    // Unit 3.10: any contact's number of a lead, not only its working phone.
    .where(leadHasPhone(phone));
  if (holders.some((h) => h.doNotCall)) {
    throw new InvalidInputError(
      `${formatPhone(phone)} is the number of a lead marked do not call, so no lead is made from this call. Mark it resolved or a wrong number.`,
    );
  }
  if (holders.some((h) => !h.deletedAt && !h.orgDeletedAt)) {
    throw new ConflictError(`An organization in the CRM has ${formatPhone(phone)} now. Use Attach to lead instead.`);
  }

  // The rep who made or took the call, when they are an approved CRM user; else nobody.
  let repId: string | null = null;
  if (call.agentUserId) {
    const [agent] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, call.agentUserId), eq(users.status, "approved")))
      .limit(1);
    repId = agent?.id ?? null;
  }

  const contactName = callContactName(call);
  const organizationName = contactName ?? formatPhone(phone);
  const name = displayName(user) ?? "someone";
  const created = await createOrganization(
    {
      values: { name: organizationName, personName: contactName ?? "", phone },
      assignedRepId: repId,
      // The number was checked above; a name alone never makes a duplicate.
      acknowledgeDuplicates: true,
      fromCallId: call.id,
    },
    { addedNote: `Created from a JustCall call to ${formatPhone(phone)} by ${name}.` },
  );
  if (created.state !== "created") throw new ConflictError("That lead wasn't created. Reload Review and try again.");

  // Rule 2: the other calls to this number that are still on Review go to the new lead.
  const sweep = await attachCallsMatchingLeads(db, user, {
    via: "lead_from_call",
    phones: [phone],
    attachedBy: `${name} (a lead was created from another call to this number)`,
    after: `${name} created a lead from another call to this number`,
  });
  return {
    itemId: id,
    organizationId: created.organizationId,
    organizationName: created.name,
    // Unit 3.3: not when the assignment rules gave it to a rep this person can't see.
    lead: created.visible === false ? null : created.lead,
    alsoAttached: sweep.attached,
  };
}
