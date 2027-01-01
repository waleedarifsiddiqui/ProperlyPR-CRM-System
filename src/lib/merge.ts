import type { EmailAllowed } from "./lead-types";
import type { LeadStatus } from "./status-values";
import type { TagChip } from "./tags";

/**
 * Merge of a possible-duplicate pair (unit 3.4b; done rules duplicates.md 4
 * and 5): which fields a merge fills, and the shapes the merge view and its
 * result screen get. Pure, safe in the browser: the merge view shows the
 * fields a choice of survivor would fill with `fieldsToFill`, and the server
 * (src/server/merge.ts) fills exactly those, read again under its locks.
 *
 * "The survivor's filled fields win; its blank fields are filled from the
 * other." Blank means null, empty or only spaces; for "Email allowed?",
 * "Not known yet" is blank. The organization's name is never blank, so it is
 * never filled: the survivor keeps its own.
 */

/** Organization fields a merge fills (everything the record shows except the name). */
export const MERGE_ORGANIZATION_FIELDS = [
  "industry",
  "website",
  "domain",
  "mailingAddress",
  "mission",
  "ein",
  "focusArea",
  "reportedRevenueUsd",
  "taxPeriod",
  "researchNotes",
  "researchSource",
] as const;

/**
 * Lead fields a merge fills: the contact fields of the record, the two
 * reference fields from the CSV, and the JustCall link (the contact id with
 * when and by whom it was exported, as one). Status, next step, due date and
 * agreed time are the lead's work, not its details: the survivor keeps its
 * own (the status rule below). Do not call and do not email aren't "filled":
 * either side's mark makes the survivor marked. Unit 4.1's deal value and
 * expected close date are details too (filled like the others, each on its
 * own); the probability is never stored, so it follows the survivor's status.
 * Unit 4.3b's source (with its detail, as one) is kept from the survivor and
 * filled from the other only when the survivor's is Unknown (its blank).
 */
export const MERGE_LEAD_FIELDS = [
  "personName",
  "contactRole",
  "phone",
  "workingEmail",
  "publishedEmailCandidate",
  "emailAllowed",
  "permissionEvidence",
  "workTab",
  "importedStatus",
  "justcallContactId",
  "dealValueCents",
  "expectedCloseDate",
  "source",
] as const;

export type MergeOrganizationField = (typeof MERGE_ORGANIZATION_FIELDS)[number];
export type MergeLeadField = (typeof MERGE_LEAD_FIELDS)[number];
/** `assignedRepId`: the rep, filled when the survivor has nobody. */
export type MergeField = MergeOrganizationField | MergeLeadField | "assignedRepId";

export const MERGE_FIELD_LABELS: Record<MergeField, string> = {
  industry: "Industry or category",
  website: "Website",
  domain: "Domain",
  mailingAddress: "Mailing address",
  mission: "Mission / programs",
  ein: "EIN",
  focusArea: "Focus area",
  reportedRevenueUsd: "Reported revenue",
  taxPeriod: "Tax period",
  researchNotes: "Research notes",
  researchSource: "Research source",
  personName: "Person name",
  contactRole: "Contact role",
  phone: "Phone",
  workingEmail: "Working email",
  publishedEmailCandidate: "Published email candidate",
  emailAllowed: "Email allowed?",
  permissionEvidence: "Permission evidence",
  workTab: "Work tab (imported)",
  importedStatus: "Status in CSV",
  justcallContactId: "JustCall contact",
  dealValueCents: "Deal value",
  expectedCloseDate: "Expected close date",
  source: "Source",
  assignedRepId: "Rep",
};

/** Every field the merge view compares, in the order it lists them. */
export const MERGE_FIELDS: readonly MergeField[] = [...MERGE_ORGANIZATION_FIELDS, "assignedRepId", ...MERGE_LEAD_FIELDS];

export type MergeValue = string | number | null;
export type MergeValues = Record<MergeField, MergeValue>;

export function isBlankMergeValue(field: MergeField, value: MergeValue | undefined): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "number") return false;
  const text = value.trim();
  if (!text) return true;
  // "Not known yet" and (unit 4.3b) an Unknown source are blank.
  return (field === "emailAllowed" && (text as EmailAllowed) === "unknown") || (field === "source" && text === "unknown");
}

/**
 * The fields the survivor gets from the other side: blank on the survivor,
 * filled on the other. `hasLead`: lead fields only count when both sides
 * have a lead (a survivor with no lead takes the other's leads whole).
 */
export function fieldsToFill(survivor: MergeValues, other: MergeValues, { hasLead }: { hasLead: boolean }): MergeField[] {
  const lead = new Set<string>(MERGE_LEAD_FIELDS);
  return MERGE_FIELDS.filter((f) => {
    if (lead.has(f) && !hasLead) return false;
    return isBlankMergeValue(f, survivor[f]) && !isBlankMergeValue(f, other[f]);
  });
}

/** "website, phone and rep": the filled fields for the timeline row and the result screen. */
export function describeMergeFields(fields: readonly MergeField[]): string {
  const words = fields.map((f) =>
    f === "ein" ? "EIN" : f === "justcallContactId" ? "JustCall contact" : MERGE_FIELD_LABELS[f].replace(/\?$/, "").toLowerCase(),
  );
  if (words.length === 0) return "none";
  if (words.length === 1) return words[0];
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The first line of the survivor's timeline row (the rest lists the filled fields). */
export const MERGED_FROM_PREFIX = "Merged from ";
/** The note on the other record's "moved to Trash" row. */
export const MERGED_INTO_PREFIX = "Merged into ";

/** What is attached to one side (its leads outside Trash), shown in the merge view as what will move. */
export interface MergeCounts {
  leads: number;
  calls: number;
  tasks: number;
  emails: number;
  timeline: number;
  reviewItems: number;
}

/** One organization in the merge view, read now (admins only). */
export interface MergeSideView {
  organizationId: string;
  name: string;
  /** Its first lead outside Trash; null when it has none. */
  leadId: string | null;
  /** Every compared field, as stored (the rep as its id; `repName` names it). */
  values: MergeValues;
  repName: string | null;
  status: LeadStatus | null;
  doNotCall: boolean;
  doNotEmail: boolean;
  /** Outreach paused by an open "phone of a do-not-call lead" Review item. */
  paused: boolean;
  tags: TagChip[];
  counts: MergeCounts;
}

export interface MergePreview {
  itemId: string;
  /** The item's own organization first, then the other (the pair item's order). */
  sides: [MergeSideView, MergeSideView];
}

/** What a merge did, for the result screen. */
export interface MergeResult {
  survivorOrganizationId: string;
  survivorName: string;
  survivorLeadId: string | null;
  otherOrganizationId: string;
  otherName: string;
  /** The survivor's blank fields that were filled from the other, in the view's order. */
  filled: MergeField[];
  /** Rows moved to the survivor. */
  moved: { calls: number; tasks: number; emails: number; timeline: number; reviewItems: number; leads: number };
  /** Rows dropped because the survivor already had the same one (one per lead and campaign). */
  dropped: { instantlyCampaigns: number; dialerCampaigns: number; overdueNotices: number; tracksStopped: number };
  /** Either side's do not call / do not email, now on the survivor. */
  madeDoNotCall: boolean;
  madeDoNotEmail: boolean;
  /**
   * Rule 4's status question: the survivor keeps its status; when it is New
   * and the other was further along, the result screen offers the status box.
   */
  survivorStatus: LeadStatus | null;
  otherStatus: LeadStatus | null;
  offerStatusChange: boolean;
  /** The survivor's version after the merge (for the status box's optimistic update). */
  survivorVersion: number | null;
}

/**
 * Rule 4: whether to offer the status change: the survivor is New and the
 * other is further along (any status but New). Do not call isn't a step along
 * the way: the merge already carries the do-not-call mark over.
 */
export function offersStatusChange(survivor: LeadStatus | null, other: LeadStatus | null): boolean {
  return survivor === "new" && other !== null && other !== "new" && other !== "do_not_call";
}
