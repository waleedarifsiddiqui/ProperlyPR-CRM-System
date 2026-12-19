import type { ReviewItemView } from "./import-types";
import type { EmailAllowed, LeadDetail } from "./lead-types";
import { domainKey, normalizeEin, parseRevenue } from "./org-import";
import { normalizePhone } from "./phone";

/**
 * The organization record (`/organizations/[id]`, unit 1.5): the shapes the
 * server sends, and the rules for editing an organization's details. Pure and
 * safe in the browser; src/server/organizations.ts applies the same rules on
 * the server, which is the check that counts.
 */

export interface OrganizationDetails {
  id: string;
  name: string;
  industry: string | null;
  ein: string | null;
  website: string | null;
  domain: string | null;
  mailingAddress: string | null;
  focusArea: string | null;
  mission: string | null;
  reportedRevenueUsd: number | null;
  taxPeriod: string | null;
  researchNotes: string | null;
  researchSource: string | null;
  assignedRepId: string | null;
  assignedRepName: string | null;
  /** ISO instant. */
  createdAt: string;
}

export interface OrganizationImportSource {
  id: string;
  fileName: string;
  /** ISO instant. */
  createdAt: string;
}

export type OrganizationRecord =
  | {
      /** Soft-deleted: shown as "in Trash", read-only, with Restore for those who may (unit 1.7). */
      state: "trash";
      id: string;
      name: string;
      /** ISO instant. */
      deletedAt: string;
      /** Who moved it to Trash, or null if not recorded. */
      deletedByName: string | null;
      /** Admins, and the rep who moved it to Trash. */
      canRestore: boolean;
    }
  | {
      state: "ready";
      organization: OrganizationDetails;
      /** The organization's first lead (one per organization today), or null if it has none. */
      lead: LeadDetail | null;
      /** Unresolved review items on this organization or its lead that the viewer may see. */
      reviewItems: ReviewItemView[];
      /** The CSV import that created it (admins, and the rep who imported it; otherwise null). */
      importBatch: OrganizationImportSource | null;
      /**
       * Whether the viewer may edit the details, and move it to Trash (unit
       * 1.7): admins, and reps on their own and unassigned leads.
       */
      canEdit: boolean;
    };

// --- Editing --------------------------------------------------------------------

type FieldKind = "text" | "long" | "required" | "ein" | "revenue" | "taxPeriod" | "domain" | "phone" | "email" | "emailAllowed";

interface FieldSpec {
  label: string;
  /** Which row it lives on. */
  on: "organization" | "lead";
  kind: FieldKind;
  /** Nonprofit-only: optional, and labelled as such (decisions.md). */
  nonprofit?: boolean;
}

/** Every field from the 24-column CSV that the record shows and lets people edit, plus the category. */
export const ORGANIZATION_FIELDS = {
  name: { label: "Organization name", on: "organization", kind: "required" },
  industry: { label: "Industry or category", on: "organization", kind: "text" },
  website: { label: "Website", on: "organization", kind: "text" },
  domain: { label: "Domain", on: "organization", kind: "domain" },
  mailingAddress: { label: "Mailing address", on: "organization", kind: "text" },
  mission: { label: "Mission / programs", on: "organization", kind: "long" },
  ein: { label: "EIN", on: "organization", kind: "ein", nonprofit: true },
  focusArea: { label: "Focus area (IRS code)", on: "organization", kind: "text", nonprofit: true },
  reportedRevenueUsd: { label: "Reported revenue (USD)", on: "organization", kind: "revenue", nonprofit: true },
  taxPeriod: { label: "Tax period", on: "organization", kind: "taxPeriod", nonprofit: true },
  researchNotes: { label: "Research notes", on: "organization", kind: "long" },
  researchSource: { label: "Research source", on: "organization", kind: "text" },
  personName: { label: "Person name", on: "lead", kind: "text" },
  contactRole: { label: "Contact role", on: "lead", kind: "text" },
  phone: { label: "Phone", on: "lead", kind: "phone" },
  workingEmail: { label: "Working email", on: "lead", kind: "email" },
  publishedEmailCandidate: { label: "Published email candidate", on: "lead", kind: "email" },
  emailAllowed: { label: "Email allowed?", on: "lead", kind: "emailAllowed" },
  permissionEvidence: { label: "Permission evidence", on: "lead", kind: "long" },
} as const satisfies Record<string, FieldSpec>;

export type OrganizationField = keyof typeof ORGANIZATION_FIELDS;
export const ORGANIZATION_FIELD_NAMES = Object.keys(ORGANIZATION_FIELDS) as OrganizationField[];

/** The form's values: every field as text. */
export type OrganizationFormValues = Record<OrganizationField, string>;

const TEXT_MAX = 300;
const LONG_MAX = 5000;

export function isOrganizationField(key: string): key is OrganizationField {
  return Object.prototype.hasOwnProperty.call(ORGANIZATION_FIELDS, key);
}

/** The record as the edit form's starting values. */
export function organizationFormValues(organization: OrganizationDetails, lead: LeadDetail | null): OrganizationFormValues {
  const values = {} as OrganizationFormValues;
  for (const field of ORGANIZATION_FIELD_NAMES) {
    const spec = ORGANIZATION_FIELDS[field];
    const source = (spec.on === "organization" ? organization : lead) as Record<string, unknown> | null;
    const value = source?.[field];
    values[field] = value === null || value === undefined ? "" : String(value);
  }
  if (!lead) values.emailAllowed = "unknown";
  return values;
}

/** The fields whose values differ from the starting ones (what the form sends). */
export function changedFields(
  initial: OrganizationFormValues,
  current: OrganizationFormValues,
): Partial<OrganizationFormValues> {
  const out: Partial<OrganizationFormValues> = {};
  for (const field of ORGANIZATION_FIELD_NAMES) {
    if (current[field].trim() !== initial[field].trim()) out[field] = current[field];
  }
  return out;
}

export type ParsedValue = string | number | null;

export type ParsedEdit =
  | {
      ok: true;
      organization: Partial<Record<OrganizationField, ParsedValue>>;
      lead: Partial<Record<OrganizationField, ParsedValue>>;
    }
  | { ok: false; field: OrganizationField | null; error: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseOne(field: OrganizationField, raw: string): { value: ParsedValue } | { error: string } {
  const spec: FieldSpec = ORGANIZATION_FIELDS[field];
  // One line: runs of spaces (or pasted line breaks) become one space.
  const text = raw.replace(/\s+/g, " ").trim();
  const label = spec.label;
  switch (spec.kind) {
    case "required":
      if (!text) return { error: `${label} can't be empty.` };
      if (text.length > 200) return { error: `${label} can be up to 200 characters.` };
      return { value: text };
    case "text":
      if (text.length > TEXT_MAX) return { error: `${label} can be up to ${TEXT_MAX} characters.` };
      return { value: text || null };
    case "long": {
      const long = raw.trim();
      if (long.length > LONG_MAX) return { error: `${label} can be up to ${LONG_MAX} characters.` };
      return { value: long || null };
    }
    case "ein": {
      if (!text) return { value: null };
      const ein = normalizeEin(text);
      if (!ein || !/^\d{9}$/.test(ein)) return { error: "EIN must have 9 digits, like 12-3456789. Leave it empty if there isn't one." };
      return { value: ein };
    }
    case "revenue": {
      const revenue = parseRevenue(text);
      if (revenue === undefined || (revenue !== null && revenue < 0)) {
        return { error: "Reported revenue must be a whole number of dollars, like 250000. Leave it empty if unknown." };
      }
      return { value: revenue };
    }
    case "taxPeriod": {
      if (!text) return { value: null };
      const m = /^(\d{4})-(\d{2})$/.exec(text);
      if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return { error: "Tax period must be a year and month, like 2025-06." };
      return { value: text };
    }
    case "domain": {
      if (!text) return { value: null };
      const domain = domainKey(text);
      if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return { error: "Domain must look like example.org." };
      return { value: domain };
    }
    case "phone": {
      if (!text) return { value: null };
      const phone = normalizePhone(text);
      if (!phone) return { error: "Phone must be a 10-digit US number, like (609) 555-0100." };
      return { value: phone };
    }
    case "email": {
      if (!text) return { value: null };
      if (text.length > TEXT_MAX || !EMAIL.test(text)) return { error: `${label} must be an email address, like name@example.org.` };
      return { value: text.toLowerCase() };
    }
    case "emailAllowed":
      if (text !== "yes" && text !== "no" && text !== "unknown") return { error: "Choose Yes, No or Not known yet for Email allowed." };
      return { value: text satisfies EmailAllowed };
  }
}

/**
 * Reads the changed fields of an edit (field → text). Unknown fields and
 * values that don't fit are refused with a message naming the field.
 */
export function parseOrganizationEdit(input: unknown): ParsedEdit {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, field: null, error: "Nothing to save." };
  }
  const organization: Partial<Record<OrganizationField, ParsedValue>> = {};
  const lead: Partial<Record<OrganizationField, ParsedValue>> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!isOrganizationField(key)) return { ok: false, field: null, error: `"${key}" isn't a field that can be edited.` };
    if (typeof raw !== "string") return { ok: false, field: key, error: `${ORGANIZATION_FIELDS[key].label} must be text.` };
    const parsed = parseOne(key, raw);
    if ("error" in parsed) return { ok: false, field: key, error: parsed.error };
    if (ORGANIZATION_FIELDS[key].on === "organization") organization[key] = parsed.value;
    else lead[key] = parsed.value;
  }
  return { ok: true, organization, lead };
}

/** An empty "Add organization" form (unit 1.7). */
export function emptyOrganizationForm(): OrganizationFormValues {
  const values = {} as OrganizationFormValues;
  for (const field of ORGANIZATION_FIELD_NAMES) values[field] = "";
  values.emailAllowed = "unknown";
  return values;
}

/**
 * Reads a new organization (unit 1.7): the same fields and rules as editing
 * one, with the name required. The phone goes through `normalizePhone`, as on
 * import and edit. Empty fields are stored empty.
 */
export function parseNewOrganization(input: unknown): ParsedEdit {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, field: null, error: "Fill in the organization's name first." };
  }
  const name = (input as Record<string, unknown>).name;
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, field: "name", error: "Organization name can't be empty." };
  }
  return parseOrganizationEdit(input);
}

/** "name, phone and working email": the fields an edit changed, for the timeline. */
export function describeFields(fields: OrganizationField[]): string {
  const words = fields.map((f) =>
    ORGANIZATION_FIELDS[f].label
      .replace(/\s*\(.*\)$/, "")
      .replace(/\?$/, "")
      .toLowerCase()
      .replace(/^ein$/, "EIN"),
  );
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * Websites come from imported CSVs, so only http(s) addresses become links
 * (never javascript: or data: URLs). A bare domain gets https:// added.
 */
export function webLink(website: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(website) ? website : `https://${website}`;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
