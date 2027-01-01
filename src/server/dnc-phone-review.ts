import { displayName } from "./lead-summary";
import type { CurrentUser } from "./auth";
import type { Tx } from "./leads";
import { insertReviewItemsInTx, personActor } from "./notifications";
import { doNotCallLeadsWithPhone, hasOpenDncPhoneItem } from "./outreach";
import { queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import { sharedPhoneReview } from "./record-checks";

/*
 * Unit 2.3c's check on a phone someone just gave a lead, moved here from
 * src/server/organizations.ts by unit 3.10 so the Contacts list
 * (src/server/lead-contacts.ts) runs the same check on a contact's phone
 * without importing the organization module.
 */

/**
 * After someone sets a lead's phone on the record: if do-not-call leads (not
 * in Trash) have that number, a `dnc_phone` Review item on this lead, unless
 * one is open already. Its details say who changed the phone and when.
 */
export async function reviewDoNotCallPhone(
  tx: Tx,
  user: CurrentUser,
  organizationId: string,
  leadId: string,
  phone: string,
): Promise<{ removals: number; notified: string[] }> {
  const dnc = await doNotCallLeadsWithPhone(tx, phone, { exceptLeadId: leadId });
  if (!dnc.length || (await hasOpenDncPhoneItem(tx, leadId))) return { removals: 0, notified: [] };
  const plan = sharedPhoneReview(
    phone,
    dnc.map((d) => ({ name: d.name, doNotCall: true })),
    { selfDoNotCall: false },
  );
  if (!plan) return { removals: 0, notified: [] };
  // Unit 3.2a (done rule notifications.md 1(b)): the lead's rep is told.
  const { notified } = await insertReviewItemsInTx(
    tx,
    [
      {
        organizationId,
        leadId,
        reason: plan.reason,
        details: {
          ...plan.details,
          editedById: user.id,
          editedByName: displayName(user),
          editedAt: new Date().toISOString(),
        },
      },
    ],
    personActor(user.id),
  );
  return { removals: await queueOutreachRemovalsInTx(tx, [leadId], "paused"), notified };
}

