import type { LeadObligation } from "./obligation";
import type { LeadStatus } from "./status-values";

/**
 * Unit 3.9 (docs/done/inbound-calls.md): inbound calls in the CRM. Shapes
 * and small pure helpers shared by the server (src/server/caller-lookup.ts),
 * the lookup route (GET /api/dock/caller) and the dock's caller card
 * (src/components/dock/inbound-call-card.tsx). Safe in the browser.
 *
 * When JustCall's dialer in the dock reports an incoming call ringing, the
 * card looks the caller's number up the way JustCall's webhook matches calls
 * (`matchLeads` in src/server/justcall.ts: `leads.phone`, Trash left out) and
 * shows what the CRM knows. Nothing here calls, texts, emails or exports
 * anyone.
 */

/** A pick on the card counts for the webhook's several-leads path for this long (rule 3). */
export const INBOUND_PICK_MAX_AGE_MS = 2 * 60 * 60_000;

/** At most this many leads are listed on the card; the rest are counted ("and 3 more"). */
export const CALLER_LEADS_MAX = 10;

/**
 * The outcome prompt's anchor for an incoming call (`since`): the server's
 * clock when the card looked the number up. An anchor older than this, or
 * more than `INBOUND_SINCE_FUTURE_MS` ahead of the server, is ignored.
 */
export const INBOUND_SINCE_MAX_AGE_MS = 12 * 60 * 60_000;
export const INBOUND_SINCE_FUTURE_MS = 5 * 60_000;

/** The lead's last outcome: a status change that logged one, else the newest call's JustCall disposition. */
export type CallerLastOutcome =
  | { kind: "status"; status: LeadStatus; at: string; by: string | null }
  | { kind: "disposition"; disposition: string; at: string };

/** The newest email the CRM has with the lead: one sent from the CRM, or one received in the shared mailbox. */
export interface CallerLastEmail {
  direction: "sent" | "received";
  subject: string;
  at: string;
}

/** What the card shows only to someone who may open the lead (`canViewLead`). */
export interface CallerLeadDetails {
  lastOutcome: CallerLastOutcome | null;
  /** The lead's open step, as the record and the lists show it (Run 2's obligation). */
  obligation: LeadObligation;
  assignedRepId: string | null;
  lastEmail: CallerLastEmail | null;
}

/** One lead with the caller's number. */
export interface CallerLead {
  leadId: string;
  organizationId: string;
  organizationName: string;
  personName: string | null;
  repName: string | null;
  status: LeadStatus;
  doNotCall: boolean;
  /**
   * Whether the person may open the lead (`canViewLead`). False: the card
   * still names the organization, the person, the rep and the status (they
   * are on the phone with them; open question 360), with no link, no details,
   * no pick and no outcome form.
   */
  canOpen: boolean;
  details: CallerLeadDetails | null;
}

/** What GET /api/dock/caller answers. */
export interface CallerLookup {
  /** The number as ten US digits, or null when it isn't a US number the CRM stores (nothing can match it). */
  phone: string | null;
  leads: CallerLead[];
  /** How many leads have the number (may be more than `leads` lists). */
  total: number;
  /** The lead this person picked for this number on the card during this same call (the dialer's call id), if it is still listed and theirs to see. */
  pickedLeadId: string | null;
  /** The server's clock at the lookup (ISO): the outcome prompt's anchor for this call. */
  checkedAt: string;
}

/**
 * The lead the call's outcome is logged on from the card (rule 5): the one
 * lead with the number, or the one the rep picked among several; only a lead
 * the person may open. Null when there is none (unknown number, nothing
 * picked yet, or not theirs to see).
 */
export function promptLeadOf(lookup: CallerLookup, pickedLeadId: string | null): CallerLead | null {
  const lead =
    lookup.total === 1 && lookup.leads.length === 1
      ? lookup.leads[0]
      : pickedLeadId
        ? (lookup.leads.find((l) => l.leadId === pickedLeadId) ?? null)
        : null;
  return lead && lead.canOpen ? lead : null;
}

/**
 * The `since` anchor an outcome check may use, or null: an ISO instant no
 * older than `INBOUND_SINCE_MAX_AGE_MS` and at most `INBOUND_SINCE_FUTURE_MS`
 * ahead of `now`.
 */
export function parseInboundSince(value: string | null | undefined, now: Date = new Date()): Date | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const at = new Date(value);
  const t = at.getTime();
  if (!Number.isFinite(t)) return null;
  if (t < now.getTime() - INBOUND_SINCE_MAX_AGE_MS || t > now.getTime() + INBOUND_SINCE_FUTURE_MS) return null;
  return at;
}
