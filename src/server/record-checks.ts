import type { ReviewReason } from "@/lib/import-types";

/**
 * The data checks a new organization's lead goes through, whether it came in
 * a CSV import (src/server/imports.ts) or was added by hand
 * (src/server/organizations.ts, unit 2.3c: "Manually added organizations
 * should undergo the same duplicate detection and data validation checks as
 * organizations imported through spreadsheets"). Pure: callers look up the
 * other organizations and write the items.
 *
 * Each check gives at most one Review item plan. The caller adds where it
 * came from to `details` (an import: batch, file and line; by hand: who and
 * when).
 */

export interface ReviewPlan {
  reason: ReviewReason;
  details: Record<string, unknown>;
  /** In words, for the import preview. */
  label: string;
}

/** How many other organizations' names an item stores (the import's limit). */
export const DUPLICATE_NAMES_SHOWN = 10;

/**
 * No usable phone: blank, or not a 10-digit US number (the import keeps the
 * row and lists it; the hand-add form refuses a number it can't read, so by
 * hand only "blank" happens).
 */
export function missingPhoneReview(invalidPhone: string | null): ReviewPlan {
  return invalidPhone
    ? { reason: "missing_phone", details: { phone: invalidPhone, problem: "not_us_number" }, label: "Phone isn't a 10-digit US number" }
    : { reason: "missing_phone", details: { problem: "blank" }, label: "No phone number" };
}

/** Another organization with the same phone number. */
export interface PhoneSharer {
  name: string;
  /** Its lead is do not call. */
  doNotCall: boolean;
}

/**
 * The same phone number on other organizations. When any of them is a
 * do-not-call lead (and this lead isn't one itself), the item is `dnc_phone`,
 * which pauses outreach to this lead until it is resolved (unit 2.3c, user
 * decision 2026-12-19); otherwise it is the import's `duplicate_phone`. One
 * item either way, naming up to ten of the others (Review shows names to
 * admins only).
 */
export function sharedPhoneReview(
  phone: string,
  others: PhoneSharer[],
  { selfDoNotCall }: { selfDoNotCall: boolean },
): ReviewPlan | null {
  if (!others.length) return null;
  const names = others.map((o) => o.name);
  const base = { phone, organizations: names.slice(0, DUPLICATE_NAMES_SHOWN), otherCount: names.length };
  const doNotCallCount = others.filter((o) => o.doNotCall).length;
  if (doNotCallCount && !selfDoNotCall) {
    return {
      reason: "dnc_phone",
      details: { ...base, doNotCallCount },
      label: "Phone matches a do-not-call lead",
    };
  }
  return { reason: "duplicate_phone", details: base, label: "Phone shared with another organization" };
}

/** An organization already in the CRM that is the same by the import's rule. */
export interface SameOrganization {
  organizationId: string;
  name: string;
  reasons: ("ein" | "name_domain")[];
}

/**
 * The same EIN, or the same name and domain, as organizations already in the
 * CRM. The import treats that as the same organization and fills it in (user
 * decision 2026-12-19, option "a"); something added by hand is never merged:
 * it is a possible duplicate for a person to check on Review.
 */
export function possibleDuplicateReview(matches: SameOrganization[]): ReviewPlan | null {
  if (!matches.length) return null;
  return {
    reason: "possible_duplicate",
    details: { matches: matches.slice(0, DUPLICATE_NAMES_SHOWN), matchCount: matches.length },
    label: "Same EIN, or same name and domain, as an organization in the CRM",
  };
}
