import type { OrganizationCsvColumn } from "./csv";
import type { LeadStatus } from "./status-values";
import { EASTERN } from "./time";

/**
 * Shapes the CSV import sends to the browser (unit 1.4). Types and labels
 * only, safe in client components. Built by src/server/imports.ts.
 */

export type ReviewReason =
  | "rep_not_matched"
  | "duplicate_phone"
  | "missing_phone"
  | "csv_row_invalid"
  /** Unit 2.3b (in the enum since 1.4): a rep set "Wrong / Bad Number" on a call to the lead; someone fixes or removes the phone. */
  | "wrong_number"
  | "unmatched_call"
  | "multi_match_call"
  /** Unit 2.3c: added by hand with the same EIN, or the same name and domain, as an organization in the CRM. */
  | "possible_duplicate"
  /** Unit 2.3c: the lead's phone is also a do-not-call lead's number; outreach is paused while it is open. */
  | "dnc_phone"
  /** Unit 2.7: an Instantly event for an email address no lead has (no lead, so admins only). */
  | "instantly_unmatched"
  /** Unit 2.7: Instantly couldn't deliver a campaign email to the lead's address. */
  | "email_bounced"
  /**
   * Unit 2.11: JustCall reported a call with a do-not-call lead (dialled by
   * hand in JustCall, or an incoming call). Admins only see and resolve it.
   */
  | "dnc_call"
  /**
   * Unit 2.12: the CRM couldn't take a blocked lead out of JustCall or its
   * Instantly campaigns after its retries. Admins only, Trash included; a
   * later successful removal (Retry) resolves it.
   */
  | "removal_failed"
  /**
   * Unit 5.4: an email in the shared mailbox (hunza.k@properlypr.com) from an
   * address on no lead, or on several, outside a thread the CRM started. No
   * lead, so admins only; they attach it to a lead (which links its thread)
   * or dismiss it.
   */
  | "email_unmatched"
  /**
   * Unit 5.4: an email in the shared mailbox the inbox poll failed to store on
   * three runs, set aside so reading goes on. No lead, so admins only; they
   * deal with it in Gmail and mark it resolved.
   */
  | "email_set_aside";

/** What happens to one row of the file. */
export type ImportRowAction =
  /** A new organization with its lead. */
  | "create"
  /** Same EIN, or same name and domain, as an organization already in the CRM: its empty fields are filled in. */
  | "update"
  /** Same organization as an earlier row of this file: folded into that row. */
  | "merge"
  /** Invalid: not imported (listed in Review). */
  | "skip";

export interface ImportCounts {
  /** Rows under the header that have anything in them. */
  total: number;
  /** Organizations that import (new or updated) with nothing to review. Not `otherReps`. */
  clean: number;
  /** Organizations that import with at least one review item. */
  withReview: number;
  /** Rows skipped because they can't be read. */
  invalid: number;
  /** Rows folded into an earlier row of the same file. */
  merged: number;
  /** New organizations. */
  created: number;
  /** Organizations already in the CRM (matched by EIN, or by name and domain), not counting `otherReps`. */
  updated: number;
  /** Of `updated`, those with no empty field the file could fill. */
  unchanged: number;
  /** Review items the import creates (including one per skipped row). */
  reviewItems: number;
  /**
   * Organizations already in the CRM, and not otherwise updated, that a
   * skipped row marks do not call (the rest of the row isn't used).
   */
  doNotCallOnly: number;
  /**
   * A rep's import only: organizations already in the CRM that belong to
   * another rep. They are left as they are, except for do not call. Always 0
   * for admins.
   */
  otherReps: number;
  /** Of `otherReps`, those the file marks do not call (they weren't already). */
  otherRepsDoNotCall: number;
  /**
   * A rep's import only: organizations the file gives to another rep (new
   * ones, or unassigned ones already in the CRM). They leave the importer's
   * lists. Always 0 for admins.
   */
  assignedToOthers: number;
}

/** One line of "why" in the preview: `Rep "Sahar" not matched ×12`. */
export interface ImportReasonCount {
  reason: ReviewReason;
  label: string;
  count: number;
}

export interface ImportPreviewRow {
  line: number;
  action: ImportRowAction;
  organization: string;
  /** For "update": the organization it matched. For "merge": the line it was folded into. */
  matchedName: string | null;
  /**
   * For "update" in a rep's import: the organization belongs to another rep,
   * so it is left as it is (only do not call applies). `matchedName` is null.
   */
  otherRep: boolean;
  mergedIntoLine: number | null;
  ein: string | null;
  /** Ten digits, or null. */
  phone: string | null;
  personName: string | null;
  /** The approved user the rep cell matched, or null. */
  repName: string | null;
  /** The "Assigned rep" cell as written. */
  repCell: string;
  workTab: string | null;
  /** The file's Status, kept for reference; the lead starts as New. */
  importedStatus: string | null;
  doNotCall: boolean;
  /**
   * For a skipped row that says do not call: whether the same organization
   * was found (in this file or in the CRM) and will be marked do not call.
   */
  skippedDoNotCall: "in_file" | "in_crm" | "not_found" | null;
  nextStep: string | null;
  dueDate: string | null;
  /** ISO instant. */
  agreedTime: string | null;
  /** Review items this row creates, in words (for a rep, a shared phone gives a count, not names). */
  reviews: string[];
  /** Why the row is skipped (action "skip"). */
  errors: string[];
}

export interface ImportColumns {
  matched: { header: string; column: OrganizationCsvColumn }[];
  missingRequired: OrganizationCsvColumn[];
  missingOptional: OrganizationCsvColumn[];
  ignored: string[];
}

export interface ImportPreview {
  fileName: string;
  columns: ImportColumns;
  /** Why the file can't be imported at all, or null. */
  blocked: string | null;
  counts: ImportCounts;
  reasons: ImportReasonCount[];
  /** The first rows of the file as they will be stored. */
  rows: ImportPreviewRow[];
}

export interface ImportResult {
  batchId: string;
  fileName: string;
  counts: ImportCounts;
  reasons: ImportReasonCount[];
  /**
   * Unit 3.3 (done rule lead-assignment.md 1): new organizations that had no
   * rep in the file (or an empty "Assigned rep") and were given one by the
   * lead assignment rules (round-robin).
   */
  assignedByRules?: number;
}

/** One import, for the batch filter on Organizations. */
export interface ImportBatchOption {
  id: string;
  fileName: string;
  /** ISO instant. */
  createdAt: string;
  rowCount: number;
  importedCount: number;
}

/** One unresolved review item, as Review lists it (src/server/review.ts). */
export interface ReviewItemView {
  id: string;
  reason: ReviewReason;
  leadId: string | null;
  organizationId: string | null;
  organizationName: string | null;
  assignedRepName: string | null;
  details: Record<string, unknown>;
  /** ISO instant. */
  createdAt: string;
  canResolve: boolean;
  /**
   * For `unmatched_call` and `multi_match_call` (unit 2.2): the call, read
   * from `calls` (src/server/call-review.ts). Null when the call row is gone.
   */
  call?: CallReviewView | null;
  /**
   * Unit 2.3c. For `dnc_phone`: the do-not-call leads that have the number
   * now (outside Trash), read when the list is loaded. For
   * `possible_duplicate`: the organizations it matched when it was added.
   * Another rep's organization is listed with `visible: false` and no name or
   * id, for a rep.
   */
  matches?: ReviewMatchView[];
  /**
   * Unit 2.3c, `dnc_phone`: whether this person may mark the item's own lead
   * do not call from Review (admins, and reps on their own and unassigned
   * leads), which also resolves the item.
   */
  canMarkDoNotCall?: boolean;
  /**
   * Unit 2.4b, `dnc_phone`: set when the item was created because another
   * lead with the same phone was marked do not call, or (unit 2.4d) because a
   * lead that is already do not call was given this phone (not because this
   * lead's phone was set). Built per person on the server: another rep's lead
   * is never named to a rep.
   */
  dncMark?: DncMarkView;
  /** Unit 5.4, `email_unmatched`: the email, and the leads whose address it came from (admins only). */
  email?: EmailReviewView | null;
  /**
   * Unit 3.4a, a `possible_duplicate` item about one pair of organizations
   * (duplicate detection, src/server/duplicates.ts): the signals and both
   * organizations side by side, built per person on the server.
   */
  duplicate?: DuplicatePairView;
}

/** Unit 3.4a: one pair of possibly duplicate organizations on Review. */
export interface DuplicatePairView {
  /** Every signal that matched for the pair (`DuplicateSignal` in src/lib/duplicates.ts), strongest first. */
  signals: ("email" | "domain" | "name_state" | "name_city" | "ein")[];
  /**
   * Signals the pair had when someone last marked it "Not a duplicate"; the
   * item was raised again because of the others. Empty for a first item.
   */
  dismissedSignals: ("email" | "domain" | "name_state" | "name_city" | "ein")[];
  /** The organization whose save raised it first, then the other one. */
  organizations: [DuplicateSideView, DuplicateSideView];
  /**
   * "Not a duplicate": admins, and the rep the item's lead is assigned to
   * when they may also see the other organization.
   */
  canDismiss: boolean;
  /** Unit 3.4b: "Merge" (admins only, with both organizations in view); the server checks again. */
  canMerge?: boolean;
}

/** One side of a possible-duplicate pair. For a rep, another rep's organization is `visible: false` with every other field null. */
export interface DuplicateSideView {
  visible: boolean;
  organizationId: string | null;
  /** Its first lead outside Trash, for "Open" in the slide-over. */
  leadId: string | null;
  name: string | null;
  /** "Newark, NJ", "NJ", or null when the mailing address gives no state. */
  place: string | null;
  /** The website domain as compared ("properlypr.com"), or null. */
  domain: string | null;
  workingEmail: string | null;
  assignedRepName: string | null;
  status: LeadStatus | null;
  leadCount: number | null;
  doNotCall: boolean | null;
}

/** An email on Review (unit 5.4): who sent it, what it says, and the leads with that address. */
export interface EmailReviewView {
  receivedId: string;
  fromName: string | null;
  fromEmail: string;
  replyToEmail: string | null;
  subject: string;
  /** ISO instant. */
  receivedAt: string;
  /** The first 300 characters of its own words. */
  snippet: string;
  attachmentNames: string[];
  gmailMessageId: string;
  gmailThreadId: string;
  /** Leads outside Trash with the sender's (or Reply-To) address, when there are several. */
  candidates: { leadId: string; organizationName: string; assignedRepName: string | null }[];
}

/** The do-not-call lead behind a propagated `dnc_phone` item (units 2.4b and 2.4d). */
export interface DncMarkView {
  /** False when the do-not-call lead is another rep's, for a rep (whether or not it is in Trash now). */
  visible: boolean;
  /** The do-not-call lead's organization, when visible. */
  name: string | null;
  leadId: string | null;
  /** Who marked it or gave it the phone ("JustCall", "N8N (workflow)"), when visible. */
  byName: string | null;
  via: "manual" | "import" | "justcall" | "n8n";
  /** `mark`: it was marked do not call (2.4b). `phone_change`: already do not call, it was given this phone (2.4d). */
  cause: "mark" | "phone_change";
  /** ISO instant of the mark or the phone change. */
  at: string;
  /** "today" or "yesterday" in US Eastern when the list was read, else null (then show the date). */
  day: "today" | "yesterday" | null;
}

/** An organization a Review item points at (unit 2.3c). */
export interface ReviewMatchView {
  /** False for another rep's organization, for a rep: then every other field is null. */
  visible: boolean;
  organizationId: string | null;
  leadId: string | null;
  name: string | null;
  /** For `possible_duplicate`: why it matched. */
  reasons: ("ein" | "name_domain")[];
}

/** A call that matched no lead or several, as Review shows it (unit 2.2). Built by src/server/call-review.ts. */
export interface CallReviewView {
  callId: string;
  /** Ten digits when it is a US number, otherwise the number as JustCall sent it; null when unknown. */
  phone: string | null;
  /** Unit 2.17: the name JustCall had for the other party (`contact_name`), or null. */
  contactName: string | null;
  direction: "incoming" | "outgoing" | null;
  /** The CRM user who made or took it, or JustCall's agent email (or name) when no user matched. */
  agent: string | null;
  /** True when `agent` is a CRM user's name. */
  agentIsUser: boolean;
  /** ISO instant. */
  startedAt: string | null;
  durationSeconds: number | null;
  disposition: string | null;
  notes: string | null;
  /** JustCall's recording URL (http or https only), opened as it is; the CRM doesn't proxy it. */
  recordingUrl: string | null;
  /** Several matches: how many leads had the number when the call came in. 0 for no match. */
  candidateCount: number;
  /** Several matches: the leads still outside Trash. Another rep's are listed without a name. */
  candidates: CallCandidateView[];
}

export interface CallCandidateView {
  /** False for a lead the person may not see (another rep's): every other field is null. */
  visible: boolean;
  leadId: string | null;
  organizationId: string | null;
  organizationName: string | null;
  status: LeadStatus | null;
  assignedRepName: string | null;
  doNotCall: boolean | null;
}

export interface ReviewGroup {
  reason: ReviewReason;
  label: string;
  total: number;
  items: ReviewItemView[];
}

export const PREVIEW_ROW_LIMIT = 20;

const batchFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: EASTERN,
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** "Imported Dec 19, 2:02 PM ET": how an import is named on the batch chip. */
export function batchLabel(batch: Pick<ImportBatchOption, "createdAt"> | undefined): string {
  if (!batch) return "One import";
  return `Imported ${batchFormatter.format(new Date(batch.createdAt))} ET`;
}

/** In the order Review lists them: the one that stops outreach first. */
export const REVIEW_REASON_LABELS: Record<ReviewReason, string> = {
  dnc_phone: "Phone matches a do-not-call lead",
  dnc_call: "Calls with do-not-call leads",
  removal_failed: "Couldn't remove from JustCall or Instantly",
  possible_duplicate: "Possible duplicate organization",
  rep_not_matched: "Rep not matched",
  duplicate_phone: "Phone shared with another organization",
  missing_phone: "No usable phone number",
  csv_row_invalid: "CSV rows that weren't imported",
  wrong_number: "Wrong numbers reported from calls",
  unmatched_call: "Calls that matched no lead",
  multi_match_call: "Calls that matched several leads",
  email_bounced: "Emails that bounced",
  instantly_unmatched: "Instantly emails that matched no lead",
  email_unmatched: "Emails that matched no lead",
  email_set_aside: "Emails the CRM couldn't store",
};

/** What the person should do about each kind of item. */
export const REVIEW_REASON_HINTS: Record<ReviewReason, string> = {
  dnc_phone:
    "Their phone is also the number of a lead marked do not call. The CRM won't call, text, email or export them to JustCall until someone checks who the number belongs to and marks the item resolved, or marks the lead do not call too.",
  dnc_call:
    "JustCall reported a call with a lead that is marked do not call: dialled by hand in JustCall, or a call the lead made to us. The CRM's own Call button never calls them. Check with the rep, then mark it resolved. Only admins see these.",
  removal_failed:
    "The lead became do not call, paused, trashed, do not email or Email allowed No, and the CRM couldn't take it out of JustCall or its Instantly campaign after three tries. Remove it there by hand, or press Retry on the record or on Settings → Leaving outreach; a removal that works resolves the item. Only admins see these.",
  possible_duplicate:
    "Two organizations share an email address, a website domain, an EIN, or a name in the same state. Check whether they are the same; the CRM never merges or deletes them by itself. \"Not a duplicate\" closes the item and the pair isn't raised again unless a new match appears.",
  rep_not_matched: "The file named a rep that isn't exactly one approved user. Assign a rep, then mark it resolved.",
  duplicate_phone: "The same number belongs to more than one organization. Check who answers before calling.",
  missing_phone: "There is no 10-digit US number for these. Find one before calling.",
  csv_row_invalid: "These rows were skipped. Fix them in the file and import it again.",
  wrong_number:
    "A rep set \"Wrong / Bad Number\" on a JustCall call, and the lead was moved to Not connected. Fix or remove the phone on the organization's record, then mark it resolved.",
  unmatched_call:
    "Calls whose number isn't on any lead. Attach each to its organization, add the organization, or mark it a wrong number.",
  multi_match_call: "Calls whose number is on several leads. Pick the organization the call was with, or mark it a wrong number.",
  email_bounced:
    "Instantly couldn't deliver a campaign email to this address. Fix the email on the organization's record, then mark it resolved. Nothing else was changed.",
  instantly_unmatched:
    "Instantly reported an email event for an address that isn't the working or published email of any lead outside Trash. Add the address to the right organization, then mark it resolved.",
  email_unmatched:
    "Emails that arrived in hunza.k@properlypr.com from an address that is on no lead, or on several, outside a thread the CRM started. Attach each to its lead (later emails in the same thread then go there by themselves), or dismiss it. Only admins see these.",
  email_set_aside:
    "Emails in hunza.k@properlypr.com that the CRM tried to store three times and couldn't, so it set them aside and went on reading the inbox. They are not on any lead. Find each in Gmail (by sender, subject and date), deal with it by hand, then mark it resolved. Only admins see these.",
};
