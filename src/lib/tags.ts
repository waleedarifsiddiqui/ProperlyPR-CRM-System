/**
 * Tags (unit 3.4b; done rule duplicates.md 6): the fixed colour palette, the
 * shapes the browser gets, and the name rule. Pure, safe in the browser. The
 * server (src/server/tags.ts) checks the same rules again; the database's
 * CHECK on `tags.color` lists the same keys.
 */

export const TAG_COLOR_KEYS = ["slate", "red", "orange", "amber", "green", "teal", "blue", "indigo", "purple", "pink"] as const;
export type TagColor = (typeof TAG_COLOR_KEYS)[number];

export interface TagColorSpec {
  label: string;
  /** Chip background, text and border (light fill, dark text: readable on the page's white). */
  background: string;
  text: string;
  border: string;
}

export const TAG_COLORS: Record<TagColor, TagColorSpec> = {
  slate: { label: "Slate", background: "#eef0f4", text: "#2f3645", border: "#c9ced9" },
  red: { label: "Red", background: "#fdecec", text: "#8f1d1d", border: "#f2b8b8" },
  orange: { label: "Orange", background: "#fff0e3", text: "#8a3b0c", border: "#f6c9a3" },
  amber: { label: "Amber", background: "#fff7db", text: "#72500a", border: "#ecd68c" },
  green: { label: "Green", background: "#e8f6ec", text: "#1d5c31", border: "#a9dcb8" },
  teal: { label: "Teal", background: "#e3f6f5", text: "#135a57", border: "#a0d9d5" },
  blue: { label: "Blue", background: "#e8f0fd", text: "#1c4488", border: "#b0c8f0" },
  indigo: { label: "Indigo", background: "#eceefd", text: "#2e3483", border: "#bcc1f1" },
  purple: { label: "Purple", background: "#f4ecfc", text: "#5b2386", border: "#d6bcef" },
  pink: { label: "Pink", background: "#fdebf4", text: "#87204f", border: "#f1b8d3" },
};

export function isTagColor(value: unknown): value is TagColor {
  return typeof value === "string" && (TAG_COLOR_KEYS as readonly string[]).includes(value);
}

/** A tag as a chip: on lead summaries, in the picker, in the filter. */
export interface TagChip {
  id: string;
  name: string;
  color: TagColor;
}

/** A tag on Settings: the chip plus how many leads carry it (what deleting it would remove). */
export interface TagAdminView extends TagChip {
  leadCount: number;
}

export const TAG_NAME_MAX = 40;

/** A tag name as saved: one line, runs of spaces made one, trimmed; or an error to show. */
export function parseTagName(value: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name) return { ok: false, error: "Give the tag a name." };
  if (name.length > TAG_NAME_MAX) return { ok: false, error: `A tag name can be up to ${TAG_NAME_MAX} characters.` };
  return { ok: true, name };
}

/** Chips from stored JSON (the summary's subquery), known colours only, in name order. */
export function readTagChips(value: unknown): TagChip[] {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: TagChip[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || typeof t.name !== "string") continue;
    out.push({ id: t.id, name: t.name, color: isTagColor(t.color) ? t.color : "slate" });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}

/** Most tags one list filter takes ("any of"). */
export const TAG_FILTER_MAX = 20;
