import { formatPhone, normalizePhone } from "./phone";

/**
 * Several contacts per organization (unit 3.10; done rules several-contacts.md
 * 1-6). Shapes and rules shared by the server and the browser: the four
 * roles, how a free-text role is read, the contact as screens show it, and
 * how a typed contact is checked. The table is `lead_contacts`
 * (src/db/schema.ts); the server side is src/server/lead-contacts.ts.
 */

export const CONTACT_ROLES = ["owner", "office_manager", "decision_maker", "other"] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

export const CONTACT_ROLE_LABELS: Record<ContactRole, string> = {
  owner: "Owner",
  office_manager: "Office manager",
  decision_maker: "Decision maker",
  other: "Other",
};

export function isContactRole(value: unknown): value is ContactRole {
  return typeof value === "string" && (CONTACT_ROLES as readonly string[]).includes(value);
}

/**
 * A free-text role ("Owner", "Co-owner", "Office Manager", "Executive
 * Director") as one of the four roles: the ones that obviously name a role
 * are mapped, anything else is `other`. The same rule as migration 0064's
 * backfill.
 */
export function roleFromText(text: string | null | undefined): ContactRole {
  const t = (text ?? "").toLowerCase();
  if (/decision[\s-]*maker/.test(t)) return "decision_maker";
  if (/office[\s-]*manager/.test(t)) return "office_manager";
  if (/(^|[^a-z])owner([^a-z]|$)/.test(t)) return "owner";
  return "other";
}

/**
 * The lead's `contactRole` text for a contact with this role (the lead's
 * columns mirror its primary contact): the role's label, or null for `other`
 * (whose own words, if any, are in the contact's notes).
 */
export function roleText(role: ContactRole): string | null {
  return role === "other" ? null : CONTACT_ROLE_LABELS[role];
}

/** One contact as screens show it. */
export interface ContactView {
  id: string;
  name: string | null;
  role: ContactRole;
  /** Ten digits or null. */
  phone: string | null;
  email: string | null;
  notes: string | null;
  isPrimary: boolean;
}

/** "Jane Doe", or "Unnamed contact" when the contact has no name. */
export function contactLabel(contact: Pick<ContactView, "name"> | null | undefined): string {
  return contact?.name?.trim() || "Unnamed contact";
}

/** "Jane Doe (Decision maker)": a contact as a timeline note names it. */
export function contactWithRole(contact: Pick<ContactView, "name" | "role">): string {
  return contact.role === "other" ? contactLabel(contact) : `${contactLabel(contact)} (${CONTACT_ROLE_LABELS[contact.role]})`;
}

/** "Jane Doe · (609) 555-0100": a contact in a Call picker. */
export function contactPhoneChoice(contact: Pick<ContactView, "name" | "phone" | "role">): string {
  return `${contactWithRole(contact)} · ${formatPhone(contact.phone)}`;
}

/** The contacts a Call picker offers: those with a phone, the primary first. */
export function callableContacts<T extends Pick<ContactView, "phone" | "isPrimary">>(contacts: T[]): T[] {
  return contacts.filter((c) => c.phone).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
}

/** The contacts an Email picker offers: those with an email, the primary first. */
export function emailableContacts<T extends Pick<ContactView, "email" | "isPrimary">>(contacts: T[]): T[] {
  return contacts.filter((c) => c.email?.trim()).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
}

/** What a person typed for a contact (the Contacts list's form, the "Who decides?" step). */
export interface ContactInput {
  name?: unknown;
  role?: unknown;
  phone?: unknown;
  email?: unknown;
  notes?: unknown;
}

/** A contact's fields, checked: what the server writes. */
export interface ContactValues {
  name: string | null;
  role: ContactRole;
  phone: string | null;
  email: string | null;
  notes: string | null;
}

const NAME_MAX = 300;
const NOTES_MAX = 2000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Reads a typed contact with the record's edit rules (the phone as ten US
 * digits, the email lower case): the values, or the first error to show.
 * A contact needs at least a name, a phone or an email.
 */
export function parseContactInput(input: ContactInput | null | undefined): { ok: true; values: ContactValues } | { ok: false; error: string } {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const name = text(input?.name);
  if (name.length > NAME_MAX) return { ok: false, error: `The name can be up to ${NAME_MAX} characters.` };
  const roleValue = text(input?.role) || "other";
  if (!isContactRole(roleValue)) return { ok: false, error: "Choose Owner, Office manager, Decision maker or Other for the role." };
  const phoneText = text(input?.phone);
  const phone = phoneText ? normalizePhone(phoneText) : null;
  if (phoneText && !phone) return { ok: false, error: "Phone must be a 10-digit US number, like (609) 555-0100." };
  const emailText = text(input?.email);
  if (emailText && (emailText.length > NAME_MAX || !EMAIL.test(emailText))) {
    return { ok: false, error: "Email must be an email address, like name@example.org." };
  }
  const notes = text(input?.notes);
  if (notes.length > NOTES_MAX) return { ok: false, error: `Notes can be up to ${NOTES_MAX} characters.` };
  if (!name && !phone && !emailText) return { ok: false, error: "Give the contact a name, a phone or an email." };
  return {
    ok: true,
    values: { name: name || null, role: roleValue, phone, email: emailText ? emailText.toLowerCase() : null, notes: notes || null },
  };
}

/**
 * Not connected's "Who decides?" answer (done rule several-contacts.md 4), as
 * the browser sends it: an existing contact of the lead, or a new contact
 * (name, phone and email optional, at least one), marked decision maker.
 */
export type DecisionMakerInput = { contactId: string } | { name?: string; phone?: string; email?: string };
