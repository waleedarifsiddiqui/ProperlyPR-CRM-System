import type { EmailSent, SendRefusal } from "./email";
import type { LeadSummary } from "./lead-types";
import { formatPhone, normalizePhone } from "./phone";

/**
 * The always-on dock for calling and email (unit 2.14; docs/done/dock.md):
 * shapes and wording shared by the server (src/server/dock.ts) and the dock
 * (src/components/dock/, the dialer dock and the compose panel). Pure and
 * safe in the browser.
 *
 * On every signed-in page there is a "Call" pill (JustCall) and an "Email"
 * pill. From either, a person can type any number or address, with
 * suggestions from the leads they may see; what is typed is checked on the
 * server against every lead before anything goes out.
 */

export type DockChannel = "call" | "email";

/** Suggestions start at this many characters. */
export const DOCK_SEARCH_MIN = 2;
/** At most this many suggestions. */
export const DOCK_SEARCH_LIMIT = 8;
/** How long the dock waits after the last keystroke before it asks the server. */
export const DOCK_SEARCH_DEBOUNCE_MS = 200;
/** "My calls and emails" shows this many, newest first. */
export const OUTREACH_LOG_LIMIT = 200;

/**
 * The keys that open the dock, when not typing (Ctrl/Cmd+K is the command
 * palette). "c" opens the dialer's number field, "e" a new email.
 */
export const DOCK_KEYS = { call: "c", email: "e" } as const;

/** One suggestion under the dock's number or To field: a lead the person may see. */
export interface DockSuggestion {
  leadId: string;
  /** Unit 3.10: the contact this suggestion is (one per contact); null for a lead with no contact. */
  contactId?: string | null;
  organizationName: string;
  personName: string | null;
  /** Ten digits, or null. */
  phone: string | null;
  /** "(609) 520-0900", or null. */
  phoneDisplay: string | null;
  /** The lead's working email (never the published candidate, which isn't verified), or null. */
  workingEmail: string | null;
  /** Why it can't be called (or emailed) from the dock: shown with it, and it can't be picked. Null when it can. */
  blocked: string | null;
}

/** What the dock's Call gives back once the server has allowed it (and recorded it). */
export interface DockCallResult {
  /** `+1` and ten digits, for JustCall. */
  number: string;
  phoneDisplay: string;
  /** JustCall's web dialer with the number (the fallback link). */
  webDialerUrl: string;
  /** The JustCall app with the number (phones). */
  appUrl: string;
  /** The lead the number belongs to (the call is on its timeline), or null: saved to the person's own history. */
  matched: { leadId: string; organizationName: string } | null;
  /** That lead as it now is, when it could be read back. */
  lead: LeadSummary | null;
}

export interface DockEmailSent extends EmailSent {
  /** The lead the address belongs to (the email is on its timeline), or null: saved to the person's own history. */
  matched: { leadId: string; organizationName: string } | null;
}

export type DockEmailResult = { ok: true; data: DockEmailSent } | { ok: false; error: string; refusal: SendRefusal };

/** One row of "My calls and emails". */
export interface OutreachLogEntry {
  id: string;
  channel: DockChannel;
  /** "(609) 520-0900" for a call. */
  phoneDisplay: string | null;
  /** The address, for an email. */
  email: string | null;
  subject: string | null;
  /** ISO instant. */
  at: string;
  /** Who (shown to admins, who see everyone's). */
  byName: string;
  mine: boolean;
}

/** The ten digits of a number typed into the dock, or null when it isn't a US number. */
export function parseDialInput(value: string): string | null {
  return normalizePhone(value);
}

/** What the number field says is wrong. */
export const DIAL_INPUT_ERROR = "Enter a US phone number with 10 digits, or pick a lead.";

/** A typed address as the CRM compares them (trimmed, lower case), or null when it doesn't look like one. */
export function parseAddressInput(value: string): string | null {
  const key = value.trim().toLowerCase();
  if (!key || key.length > 254 || /\s/.test(key)) return null;
  return /^[^@]+@[^@]+\.[^@]+$/.test(key) ? key : null;
}

export const ADDRESS_INPUT_ERROR = "Enter an email address, or pick a lead.";

/** A suggestion's one-line description: the contact and what the dock would fill. */
export function suggestionDetail(s: DockSuggestion, channel: DockChannel): string {
  const parts = [s.personName, channel === "call" ? s.phoneDisplay : s.workingEmail].filter(Boolean);
  return parts.join(" · ");
}

/** Digits a phone search uses: a typed "+1" is dropped, so "+1 609 52" finds (609) 52…. */
export function dockPhoneDigits(q: string): string | null {
  if (!/^[\d\s()+.\-/]+$/.test(q)) return null;
  // "+1 609…", "1 (609)…", "1-609…": the country code, written apart from the number.
  let digits = q.trim().replace(/^\+?1(?=[\s().\-/])/, "").replace(/\D/g, "");
  if (digits.length >= 11 && digits.startsWith("1")) digits = digits.slice(1);
  return digits.length >= 3 ? digits : null;
}

// --- Why the server refuses (src/server/dock.ts) ------------------------------------------

export const DOCK_REFUSALS = {
  callDoNotCall: "That number belongs to a do-not-call lead. The CRM won't call it.",
  callPaused:
    "That number belongs to a lead whose outreach is paused (its phone matches a do-not-call lead). Resolve the item on Review first.",
  callTrash: "That number belongs to a lead in Trash. The CRM won't call it.",
  callOtherRep: "That number belongs to a lead assigned to another rep.",
  emailDoNotCall: "That address belongs to a do-not-call lead. The CRM won't email it.",
  emailPaused:
    "That address belongs to a lead whose outreach is paused (its phone matches a do-not-call lead). Resolve the item on Review first.",
  emailTrash: "That address belongs to a lead in Trash. The CRM won't email it.",
  emailDoNotEmail: "That address belongs to a lead marked do not email. The CRM won't email it.",
  emailNotAllowed: "That address belongs to a lead whose \"Email allowed\" is No. The CRM won't email it until someone records permission.",
  emailUnsubscribed: "That address unsubscribed. The CRM won't email it.",
  emailOtherRep: "That address belongs to a lead assigned to another rep.",
  emailCandidate:
    "That address is only a lead's published email candidate, which isn't verified. Use it as the working email on the record first, or pick the lead.",
} as const;

/** "(609) 520-0900" for ten digits. */
export function dockPhoneDisplay(phone: string): string {
  return formatPhone(phone);
}
