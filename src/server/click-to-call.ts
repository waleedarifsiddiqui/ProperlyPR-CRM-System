import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leads, organizations } from "@/db/schema";
import { contactWithRole } from "@/lib/contacts";
import { callStartedNote, justCallDialTargets, type ClickToCallResult } from "@/lib/click-to-call";
import type { LeadSummary } from "@/lib/lead-types";
import { isUuid } from "@/lib/lead-query";
import { formatPhone } from "@/lib/phone";
import { requireUser } from "@/server/auth";
import { InvalidInputError, NotFoundError } from "./errors";
import { canViewLead } from "./lead-access";
import { applyLeadChangeInTx, claimLeadByCallInTx, publishAppliedChange } from "./leads";
import { assertOutreachAllowed } from "./outreach";
import { areTestRoutesEnabled } from "./test-routes";
import { loadContacts } from "./contact-store";

/**
 * Click-to-call through JustCall (unit 2.6): the "Call" button on the
 * organization record, the lead slide-over and Today's Next up.
 *
 * JustCall's REST API (v2.1) has no endpoint that starts a call for a person,
 * so the CRM opens JustCall with the number filled in (src/lib/click-to-call.ts:
 * the web dialer on a computer, the JustCall app on a phone). The server is
 * still the one that decides: the browser gets the links only from this
 * function, after the checks below, and screens never build them themselves.
 *
 * In one transaction:
 *  1. the person is an approved user (`requireUser()`; others are redirected);
 *  2. the lead row is locked (`FOR UPDATE`), and must exist outside Trash and
 *     be one the person may see (`canViewLead`: admins any, reps their own and
 *     unassigned), else NotFoundError;
 *  3. the outreach guard (done rules 2 and 5), under that lock:
 *     `assertOutreachAllowed` refuses a do-not-call lead (DoNotCallError) and a
 *     lead paused by an open `dnc_phone` Review item (OutreachPausedError).
 *     Because the row stays locked until the commit, a lead can't be marked do
 *     not call between the check and the links being handed out;
 *  4. a lead with no phone is refused (InvalidInputError);
 *  5. a `justcall_call` timeline row "Call started by Sehar through JustCall"
 *     is written and the lead's version bumped (`applyLeadChangeInTx`, which
 *     checks `canEditLead` again: the same scope);
 *  6. unit 2.11: when the person is a rep and the lead has no rep, the lead
 *     (and its organization) becomes theirs, with an "Assigned to Sehar by
 *     their call" row (`claimLeadByCallInTx`; an admin's call never claims).
 * After the commit `lead.changed` is published (open timelines show the row),
 * and only then are the links returned. A refused lead gets an error and no
 * links, and nothing is written or published.
 *
 * Nothing here talks to JustCall: no API request is made and no contact is
 * created. The call itself is placed by the rep in JustCall, and comes back
 * through the webhook (unit 2.1), which matches it to the lead by phone and
 * applies the disposition as before (done rule justcall-sync 1, unchanged).
 */

type Env = Partial<Record<string, string | undefined>>;

/**
 * Where JustCall is opened. `JUSTCALL_DIALER_URL` and `JUSTCALL_APP_CALL_URL`
 * replace JustCall's addresses only where the test-only routes are on (never
 * in a production build): the Playwright server points them at a fake that
 * records what was opened (src/app/api/test/justcall).
 */
export function dialBases(env: Env = process.env): { webDialerUrl?: string; appUrl?: string } {
  if (!areTestRoutesEnabled(env)) return {};
  const web = env.JUSTCALL_DIALER_URL?.trim();
  const app = env.JUSTCALL_APP_CALL_URL?.trim();
  return { ...(web ? { webDialerUrl: web } : {}), ...(app ? { appUrl: app } : {}) };
}

export async function startJustCallCall(
  leadId: string,
  /**
   * Unit 3.10 (done rule several-contacts.md 3): who to call. `contactId`: that
   * contact of the lead (it must have a phone); `phone`: the contact with that
   * number (the dock's typed number); neither: the lead's working phone, its
   * primary contact's. The guard is the lead's, unchanged: do not call blocks
   * every contact (rule 6).
   */
  target: { contactId?: unknown; phone?: string | null } = {},
): Promise<ClickToCallResult> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();

  const { outcome, claim, organizationName, phone } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        organizationName: organizations.name,
        phone: leads.phone,
        assignedRepId: leads.assignedRepId,
        deletedAt: leads.deletedAt,
        orgDeletedAt: organizations.deletedAt,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, leadId))
      .for("update", { of: leads })
      .limit(1);
    if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) throw new NotFoundError();
    // The guard (done rules 2 and 5), under the lead's lock, before any link exists.
    await assertOutreachAllowed(tx, leadId);
    // Unit 3.10: the contact picked, the contact with the typed number, or the primary (the lead's phone).
    const contacts = await loadContacts(tx, leadId);
    let phone: string | null = row.phone;
    let contact = null as (typeof contacts)[number] | null;
    if (target.contactId != null && target.contactId !== "") {
      contact = contacts.find((c) => c.id === target.contactId) ?? null;
      if (!contact || !contact.phone) {
        throw new InvalidInputError("That contact is no longer on this lead, or has no phone. Pick another.");
      }
      phone = contact.phone;
    } else if (target.phone) {
      phone = target.phone;
      contact = contacts.find((c) => c.phone === phone && c.isPrimary) ?? contacts.find((c) => c.phone === phone) ?? null;
      if (!contact && row.phone !== phone) throw new InvalidInputError("That number isn't this lead's any more.");
    } else {
      contact = phone ? (contacts.find((c) => c.isPrimary && c.phone === phone) ?? contacts.find((c) => c.phone === phone) ?? null) : null;
    }
    if (!phone) throw new InvalidInputError("This lead has no phone number to call. Add one on the record first.");
    const dialled = phone;
    // Rule 3: the row records which contact; its note names them when the lead has several.
    const named = contact && contacts.length > 1 ? contact : null;

    const outcome = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
      set: {},
      history: {
        kind: "justcall_call",
        fromStatus: lead.status,
        toStatus: lead.status,
        source: "manual",
        note: callStartedNote(formatPhone(dialled), named ? contactWithRole(named) : null),
        contactId: contact?.id ?? null,
      },
    }));
    // Unit 2.11: a rep's call to an unassigned lead claims it for them, in
    // this transaction (an admin's call doesn't; see `claimLeadByCallInTx`).
    const claim = await claimLeadByCallInTx(tx, user, leadId, user.id, { source: "manual" });
    return { outcome, claim, organizationName: row.organizationName, phone: dialled };
  });

  // Committed. If the lead can't be read back (moved to Trash a moment later),
  // the call may still go ahead: it was allowed and recorded.
  let lead: LeadSummary | null = null;
  for (const applied of [outcome, claim]) {
    if (!applied) continue;
    try {
      lead = (await publishAppliedChange(db, user, leadId, applied)).lead;
    } catch (error) {
      console.error("Click-to-call: recorded, but the change wasn't published", error instanceof Error ? error.message : error);
    }
  }

  return {
    leadId,
    organizationName,
    phoneDisplay: formatPhone(phone),
    lead,
    ...justCallDialTargets(phone, dialBases()),
  };
}
