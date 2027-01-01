import { parseAddressState } from "./lead-zone";

/**
 * Duplicate detection (unit 3.4a; done rules `docs/done/duplicates.md` 1–3):
 * how two organizations are compared, pure and safe in the browser. The
 * server (src/server/duplicates.ts) finds the other organizations with
 * indexed SQL and raises the Review items; this module says what counts as
 * "the same".
 *
 * Every normaliser returns null for an empty value (missing, blank, or
 * nothing left once normalised), and **an empty value never matches**
 * anything, not even another empty one.
 *
 * `organizationNameKey` and `websiteDomainKey` have SQL twins in
 * src/db/schema.ts (`organizationNameKeySql`, `websiteDomainKeySql`), which
 * the expression indexes are built on: the server looks the JavaScript key up
 * against the SQL one, so the two must give the same text for every input.
 * Both only ever look at ASCII letters and digits (lower-casing is ASCII-only
 * on both sides, with `translate` in SQL), so the database's locale can't make
 * them differ. Change one, change the other, with a migration.
 */

/** Why two organizations look like one (rule 2; EIN from unit 2.3c's hand-add check). */
export type DuplicateSignal = "email" | "domain" | "name_state" | "name_city" | "ein";

/** In the order the item lists them, strongest first. */
export const DUPLICATE_SIGNALS: readonly DuplicateSignal[] = ["ein", "email", "domain", "name_city", "name_state"];

export const DUPLICATE_SIGNAL_LABELS: Record<DuplicateSignal, string> = {
  ein: "Same EIN",
  email: "Same email address",
  domain: "Same website domain",
  name_city: "Same name and city (stronger match)",
  name_state: "Same name and state",
};

export function isDuplicateSignal(value: unknown): value is DuplicateSignal {
  return typeof value === "string" && (DUPLICATE_SIGNALS as readonly string[]).includes(value);
}

/** Known signals from stored JSON, deduplicated, in `DUPLICATE_SIGNALS` order. */
export function readSignals(value: unknown): DuplicateSignal[] {
  const list = Array.isArray(value) ? value : [];
  return DUPLICATE_SIGNALS.filter((s) => list.includes(s));
}

/**
 * The signals that count when deciding whether a pair marked "Not a
 * duplicate" is raised again: name + city is "covered by the state rule"
 * (rule 2), so it is never new by itself once name + state was seen.
 */
export function newSignals(found: readonly DuplicateSignal[], dismissed: readonly DuplicateSignal[]): DuplicateSignal[] {
  const seen = new Set<DuplicateSignal>(dismissed);
  if (seen.has("name_city")) seen.add("name_state");
  return readSignals(found).filter((s) => !seen.has(s) && !(s === "name_city" && seen.has("name_state")));
}

const SUFFIXES = /( (llc|inc|corp|corporation|co|company|ltd|limited))+$/;

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * An email address as compared: surrounding spaces dropped, lower-cased
 * (the same as the `lower(btrim(…))` indexes on `leads`' two email columns).
 * The server reads the keys straight from the database's `lower(btrim(…))`,
 * so they match its indexes exactly even for a non-ASCII address (where
 * JavaScript's and the database locale's lower-casing can differ); this is
 * the same rule for the browser.
 */
export function emailAddressKey(value: string | null | undefined): string | null {
  const key = (value ?? "").replace(/^ +| +$/g, "").toLowerCase();
  return key || null;
}

/**
 * A website or domain as compared: the host only. Surrounding spaces, the
 * scheme ("https://"), everything from the first "/", "?" or "#" (path,
 * query, fragment), a port (":8080") and a leading "www." are dropped, and
 * ASCII letters lower-cased. Punycode ("xn--…") is left as it is. So
 * "properlypr.com", "https://www.ProperlyPR.com/about" and
 * "www.properlypr.com:443?x=1" all give "properlypr.com".
 */
export function websiteDomainKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const key = asciiLower(value.replace(/^ +| +$/g, ""))
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#][\s\S]*$/, "")
    .replace(/:[0-9]*$/, "")
    .replace(/^www[.]/, "");
  return key || null;
}

/**
 * Hosts many unrelated organizations use as their "website" (a Facebook page,
 * a link page, a free site builder). Sharing one of them says nothing, so it
 * is never a "same website domain" signal.
 */
export const SHARED_HOSTS: ReadonlySet<string> = new Set([
  "facebook.com",
  "m.facebook.com",
  "fb.com",
  "instagram.com",
  "linkedin.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "tiktok.com",
  "linktr.ee",
  "sites.google.com",
  "google.com",
  "yelp.com",
  "guidestar.org",
  "candid.org",
  "wixsite.com",
  "squarespace.com",
  "wordpress.com",
  "blogspot.com",
  "godaddysites.com",
]);

/** `websiteDomainKey`, or null when it is one of the `SHARED_HOSTS`. */
export function matchableDomainKey(value: string | null | undefined): string | null {
  const key = websiteDomainKey(value);
  return key && !SHARED_HOSTS.has(key) ? key : null;
}

/**
 * An organization's name as compared: apostrophes and dots dropped (so
 * "L.L.C." is "LLC" and "St. Mary's" is "St Marys"), every other run of
 * characters that aren't ASCII letters or digits (punctuation, whitespace,
 * accented letters) made one space, lower-cased, trimmed, and the trailing
 * company suffixes LLC, L.L.C., Inc, Inc., Corp, Corporation, Co, Company,
 * Ltd and Limited removed (several in a row too: "Acme Co., Ltd." → "acme").
 * A suffix is only removed after another word, so "Company" alone stays.
 */
export function organizationNameKey(name: string | null | undefined): string | null {
  if (!name) return null;
  const key = asciiLower(name.replace(/['\u2019.]/g, "").replace(/[^A-Za-z0-9]+/g, " "))
    .replace(/^ +| +$/g, "")
    .replace(SUFFIXES, "");
  return key || null;
}

/**
 * Where an organization is, from its free-text mailing address, with the
 * lead record's reader (`parseAddressState`, src/lib/lead-zone.ts): the
 * two-letter state code the records use ("NJ"), and the city lower-cased
 * with its spaces collapsed, or null when the address gives none. No state,
 * no place: an address the reader can't place never matches.
 */
export function organizationPlace(address: string | null | undefined): { state: string; city: string | null } | null {
  const parsed = parseAddressState(address);
  if (!parsed) return null;
  const city = parsed.city ? parsed.city.toLowerCase().replace(/\s+/g, " ").trim() : "";
  return { state: parsed.state.toUpperCase(), city: city || null };
}

/** A two-letter state code, upper-cased, or null. */
export function stateKey(value: string | null | undefined): string | null {
  const key = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(key) ? key : null;
}

/**
 * Name + state (and name + city, the stronger match) between two
 * organizations whose `organizationNameKey`s are already known to be equal.
 */
export function placeSignals(
  a: { state: string; city: string | null } | null,
  b: { state: string; city: string | null } | null,
): DuplicateSignal[] {
  const sa = stateKey(a?.state);
  if (!sa || sa !== stateKey(b?.state)) return [];
  return a!.city && a!.city === b!.city ? ["name_city", "name_state"] : ["name_state"];
}

/** The pair as stored: the smaller id first (`review_items.pair_low_id`, `duplicate_dismissals.low_organization_id`). */
export function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}
