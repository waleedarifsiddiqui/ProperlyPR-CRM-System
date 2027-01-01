import type { ReviewReason } from "./import-types";
import type { LeadSummary } from "./lead-types";
import type { LeadStatus } from "./status-values";

/**
 * Shapes the Trash and Do Not Call sections and the "Add organization" form
 * receive from the server (unit 1.7). Types only, safe in client components.
 * Built by src/server/trash.ts, src/server/do-not-call.ts and
 * src/server/organizations.ts.
 */

/** One organization in Trash. */
export interface TrashItem {
  organizationId: string;
  name: string;
  /** ISO instant. */
  deletedAt: string;
  /** Who moved it to Trash (null if that account was removed since). */
  deletedByName: string | null;
  /** True when the viewer moved it there themselves. */
  deletedByYou: boolean;
  assignedRepName: string | null;
  /** Its first lead's status and flag, so Trash shows what comes back. */
  status: LeadStatus | null;
  doNotCall: boolean;
  /** Admins restore anything; a rep restores what they moved to Trash themselves. */
  canRestore: boolean;
}

export interface TrashPage {
  items: TrashItem[];
  total: number;
  /** How many items one page lists (the newest first). */
  limit: number;
}

/** What moving one organization to Trash, or restoring it, did. */
export interface TrashChange {
  organizationId: string;
  name: string;
  /** Its leads that moved with it (ids). */
  leadIds: string[];
  /** For a restore: the leads as they are again, for the live store. */
  leads: LeadSummary[];
}

/** One lead on the Do Not Call list. */
export interface DoNotCallItem {
  leadId: string;
  organizationId: string;
  organizationName: string;
  personName: string | null;
  contactRole: string | null;
  /** Ten digits or null. Shown as plain text, never as a tel: link. */
  phone: string | null;
  /** Shown as plain text, never as a mailto: link. */
  workingEmail: string | null;
  publishedEmailCandidate: string | null;
  status: LeadStatus;
  assignedRepName: string | null;
  /** When it was marked (ISO instant), from the timeline entry that set the flag; null if not recorded. */
  markedAt: string | null;
  /** Who marked it: a person's name, "Import" or "JustCall"; null if not recorded. */
  markedBy: string | null;
  /** The note on that entry: the reason, or what the import said. */
  reason: string | null;
}

export interface DoNotCallPage {
  items: DoNotCallItem[];
  total: number;
  limit: number;
  /** Admins only: may clear the flag. */
  canClear: boolean;
}

// --- Add organization -----------------------------------------------------------------

/** Why a new organization looks like one already in the CRM. */
export type DuplicateReason = "ein" | "name_domain" | "phone";

export const DUPLICATE_REASON_LABELS: Record<DuplicateReason, string> = {
  ein: "same EIN",
  name_domain: "same name and domain",
  phone: "same phone number",
};

export interface DuplicateMatch {
  /**
   * Null when the viewer can't open it (a rep, and another rep's
   * organization): then neither its id nor its name is sent.
   */
  organizationId: string | null;
  name: string | null;
  reasons: DuplicateReason[];
  /**
   * The match is by phone and its lead is do not call (unit 2.3c): adding it
   * anyway puts the new lead on Review and pauses outreach to it.
   */
  doNotCall: boolean;
}

export type CreateOrganizationResult =
  | {
      state: "created";
      organizationId: string;
      name: string;
      lead: LeadSummary;
      /** Added from a call on Review (unit 2.2): the call was attached to the new lead and its item resolved. */
      attachedCall?: boolean;
      /** The Review items the import's checks gave it (unit 2.3c), by reason; empty when there was nothing to review. */
      reviewReasons: ReviewReason[];
      /** Unit 3.3: added with nobody picked, the assignment rules gave it to this rep (their name). */
      assignedByRules?: string;
      /** Unit 3.3: with `assignedByRules`, false when the person who added it can no longer see it (another rep's lead). */
      visible?: boolean;
    }
  /** Not created yet: these look the same; send again with `acknowledgeDuplicates` to add it anyway. */
  | { state: "duplicates"; duplicates: DuplicateMatch[] };

/**
 * Unit 3.3: `CreateOrganizationResult` as "Add organization" sends it to the
 * browser: `lead` is null when the assignment rules gave the new lead to a
 * rep the person who added it can't see (`visible: false`).
 */
export type CreateOrganizationBrowserResult =
  | (Omit<Extract<CreateOrganizationResult, { state: "created" }>, "lead"> & { lead: LeadSummary | null })
  | Extract<CreateOrganizationResult, { state: "duplicates" }>;
