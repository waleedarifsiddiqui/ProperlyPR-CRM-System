import type { LeadSummary } from "./lead-types";
import { parseCsvDate, parseEasternDateTime } from "./org-import";
import { easternParts, formatEasternMoment, formatLongDate } from "./time";

/**
 * A lead's working fields (unit 1.6): what the rep does next and when. Next
 * step, due date, agreed time and work tab, edited from the slide-over and the
 * organization record through one form (src/components/leads/lead-work.tsx)
 * and one server function (`updateLeadWork` in src/server/leads.ts).
 *
 * Pure and safe in the browser. The form runs these rules first so the
 * message can point at the field; the server runs them again, and that is the
 * check that counts.
 *
 * Times: the due date is a calendar date (YYYY-MM-DD). The agreed time is an
 * instant, stored in UTC and entered and shown as US Eastern wall-clock time
 * ("YYYY-MM-DDTHH:mm", what an <input type="datetime-local"> gives).
 */

export const LEAD_WORK_FIELDS = {
  nextStep: { label: "Next step", max: 500 },
  dueDate: { label: "Due date", max: 10 },
  agreedTime: { label: "Agreed time (ET)", max: 25 },
  workTab: { label: "Work tab", max: 80 },
} as const;

export type LeadWorkField = keyof typeof LEAD_WORK_FIELDS;

/** In the order the record shows them. */
export const LEAD_WORK_FIELD_NAMES: readonly LeadWorkField[] = ["nextStep", "dueDate", "agreedTime", "workTab"];

/** The form's values: every field as text ("" for none). */
export type LeadWorkValues = Record<LeadWorkField, string>;

/** What a valid edit stores: text or null, the due date as YYYY-MM-DD, the agreed time as an instant. */
export interface LeadWorkChanges {
  nextStep?: string | null;
  dueDate?: string | null;
  agreedTime?: Date | null;
  workTab?: string | null;
}

export type ParsedLeadWork =
  | { ok: true; changes: LeadWorkChanges }
  | { ok: false; field: LeadWorkField | null; error: string };

export function isLeadWorkField(key: string): key is LeadWorkField {
  return Object.prototype.hasOwnProperty.call(LEAD_WORK_FIELDS, key);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An instant as Eastern wall-clock "YYYY-MM-DDTHH:mm" (the datetime-local input's value). */
export function easternInputValue(instant: Date | string | null): string {
  if (!instant) return "";
  const p = easternParts(new Date(instant));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** The lead as the form's starting values. */
export function leadWorkFormValues(
  lead: Pick<LeadSummary, "nextStep" | "dueDate" | "agreedTime" | "workTab">,
): LeadWorkValues {
  return {
    nextStep: lead.nextStep ?? "",
    dueDate: lead.dueDate ?? "",
    agreedTime: easternInputValue(lead.agreedTime),
    workTab: lead.workTab ?? "",
  };
}

/** The fields whose values differ from the starting ones (what the form sends). */
export function changedWorkFields(initial: LeadWorkValues, current: LeadWorkValues): Partial<LeadWorkValues> {
  const out: Partial<LeadWorkValues> = {};
  for (const field of LEAD_WORK_FIELD_NAMES) {
    if (current[field].trim() !== initial[field].trim()) out[field] = current[field];
  }
  return out;
}

/**
 * Reads the changed fields of an edit (field → text). An empty value clears
 * the field. Unknown fields and values that don't fit are refused with a
 * message naming the field.
 */
export function parseLeadWorkEdit(input: unknown): ParsedLeadWork {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, field: null, error: "Nothing to save." };
  }
  const changes: LeadWorkChanges = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!isLeadWorkField(key)) return { ok: false, field: null, error: `"${key}" isn't a field that can be edited here.` };
    const { label, max } = LEAD_WORK_FIELDS[key];
    if (typeof raw !== "string") return { ok: false, field: key, error: `${label} must be text.` };
    // One line: runs of spaces (or pasted line breaks) become one space.
    const text = raw.replace(/\s+/g, " ").trim();
    switch (key) {
      case "nextStep":
      case "workTab":
        if (text.length > max) return { ok: false, field: key, error: `${label} can be up to ${max} characters.` };
        changes[key] = text || null;
        break;
      case "dueDate": {
        const date = /^\d{4}-\d{2}-\d{2}$/.test(text) || !text ? parseCsvDate(text) : undefined;
        if (date === undefined) return { ok: false, field: key, error: "Due date must be a date, like 2026-12-22." };
        changes.dueDate = date;
        break;
      }
      case "agreedTime": {
        const instant = /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(:\d{2})?$/.test(text) || !text ? parseEasternDateTime(text) : undefined;
        if (instant === undefined) {
          return { ok: false, field: key, error: "Agreed time must be a date and a time in Eastern time, like 2026-12-22 14:30." };
        }
        changes.agreedTime = instant;
        break;
      }
    }
  }
  return { ok: true, changes };
}

/** Whether a parsed value differs from what is stored. */
export function workValueDiffers(field: LeadWorkField, stored: string | Date | null, next: string | Date | null): boolean {
  if (field === "agreedTime") {
    const a = stored ? new Date(stored).getTime() : null;
    const b = next ? new Date(next).getTime() : null;
    return a !== b;
  }
  return (stored ?? null) !== (next ?? null);
}

const WORDS: Record<LeadWorkField, string> = {
  nextStep: "next step",
  dueDate: "due date",
  agreedTime: "agreed time",
  workTab: "work tab",
};

function listWords(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * The timeline line for an edit: which fields changed, then what they are
 * now, e.g. "Edited next step and due date. Next step: Send the case
 * studies. Due date: Dec 22, 2026."
 */
export function describeLeadWorkEdit(changes: LeadWorkChanges): string {
  const fields = LEAD_WORK_FIELD_NAMES.filter((f) => f in changes);
  const values = fields.map((field) => {
    const label = LEAD_WORK_FIELDS[field].label.replace(/\s*\(.*\)$/, "");
    let shown: string;
    if (field === "dueDate") shown = changes.dueDate ? formatLongDate(changes.dueDate) : "none";
    else if (field === "agreedTime") shown = changes.agreedTime ? formatEasternMoment(changes.agreedTime) : "none";
    else shown = (changes[field] as string | null) ?? "none";
    return `${label}: ${shown}.`;
  });
  return [`Edited ${listWords(fields.map((f) => WORDS[f]))}.`, ...values].join(" ");
}
