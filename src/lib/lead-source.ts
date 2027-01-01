/**
 * Lead source and attribution (unit 4.3b; done rules docs/done/lead-source.md
 * 1-4). Where a lead came from, as `leads.source` stores it (text with a
 * CHECK, migration `0067_lead_source`), the words the screens use for each,
 * and the rules for the hand-add choice and an admin's correction. Pure and
 * safe in the browser; src/server/lead-source.ts writes it.
 *
 * Who sets what (rule 4, "set by the system; only admins can correct it"):
 * - `csv`: the CSV import (src/server/imports.ts); detail = the file name.
 * - `n8n`: an N8N push that created the organization (src/server/n8n.ts →
 *   `importN8nOrganizationInTx`); detail = the workflow name.
 * - `campaign_import`: the Sales Dialer campaign import
 *   (src/server/campaign-import.ts); detail = the campaign name.
 * - `hand_add`: Add organization (src/server/organizations.ts,
 *   `createOrganization`); detail "from call" when it was made from a call
 *   on Review ("Add organization from this call", and "Create lead from
 *   this call", src/server/lead-from-call.ts). The dock's caller card opens
 *   Add organization with the number filled in: that is a plain hand-add.
 * - `referral`: Add organization when the person picks Referral; detail =
 *   "referred by", required.
 * - `api`: reserved for a write API; nothing sets it yet (the 6.2 API is
 *   read-only; open question 872).
 * - `unknown`: leads from before 4.3b the backfill couldn't place.
 */

export const LEAD_SOURCES = ["csv", "n8n", "campaign_import", "hand_add", "referral", "api", "unknown"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

/** The name of each source on screen, in the filter and in the CSV. */
export const LEAD_SOURCE_LABELS: Record<LeadSource, string> = {
  csv: "CSV import",
  n8n: "N8N",
  campaign_import: "Campaign import",
  hand_add: "Added by hand",
  referral: "Referral",
  api: "API",
  unknown: "Unknown",
};

/** The short prefix shown before a detail ("CSV: organizations.csv", "Referral: Jane Doe"). */
const DETAIL_PREFIX: Record<LeadSource, string> = {
  csv: "CSV",
  n8n: "N8N",
  campaign_import: "Campaign import",
  hand_add: "Added by hand",
  referral: "Referral",
  api: "API",
  unknown: "Unknown",
};

export function isLeadSource(value: unknown): value is LeadSource {
  return typeof value === "string" && (LEAD_SOURCES as readonly string[]).includes(value);
}

/** The detail hand-add writes for a lead made from a call. */
export const FROM_CALL_DETAIL = "from call";

/** How long a source detail (a file, campaign or workflow name, "referred by") may be. */
export const SOURCE_DETAIL_MAX = 200;

/** One line, trimmed, at most `SOURCE_DETAIL_MAX` characters; null when empty. */
export function cleanSourceDetail(detail: string | null | undefined): string | null {
  if (typeof detail !== "string") return null;
  const text = detail.replace(/\s+/g, " ").trim().slice(0, SOURCE_DETAIL_MAX);
  return text || null;
}

/** "CSV: organizations.csv", "Referral: Jane Doe", "Added by hand", "Unknown". */
export function sourceText(source: LeadSource, detail: string | null | undefined): string {
  const clean = cleanSourceDetail(detail);
  return clean ? `${DETAIL_PREFIX[source]}: ${clean}` : LEAD_SOURCE_LABELS[source];
}

/**
 * The detail is a file, campaign or workflow name for these sources. Those
 * names follow the Came-from rule of the CSV import (unit 1.4): admins see
 * every one, a rep only the ones they set (imported) themselves.
 */
export const SOURCES_WITH_BATCH_DETAIL: ReadonlySet<LeadSource> = new Set<LeadSource>(["csv", "n8n", "campaign_import"]);

/** The detail as a viewer may see it (see `SOURCES_WITH_BATCH_DETAIL`). */
export function visibleSourceDetail(
  viewer: { id: string; role: "admin" | "rep" },
  lead: { source: LeadSource; sourceDetail: string | null; sourceSetById: string | null },
): string | null {
  if (!lead.sourceDetail) return null;
  if (!SOURCES_WITH_BATCH_DETAIL.has(lead.source)) return lead.sourceDetail;
  return viewer.role === "admin" || (lead.sourceSetById !== null && lead.sourceSetById === viewer.id) ? lead.sourceDetail : null;
}

// --- Add organization: "How did this lead come to us?" (rule 2) --------------------

export type HandAddSourceChoice = "hand_add" | "referral";

export interface HandAddSourceInput {
  kind: HandAddSourceChoice;
  /** Required for a referral: who referred the lead (free text). */
  referredBy?: string;
}

export type ParsedHandAddSource = { ok: true; source: HandAddSourceChoice; detail: string | null } | { ok: false; error: string };

/** Reads the hand-add choice; a referral needs a "Referred by". Left out means Added by hand. */
export function parseHandAddSource(input: unknown): ParsedHandAddSource {
  if (input === undefined || input === null) return { ok: true, source: "hand_add", detail: null };
  if (typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Choose how the lead came to us." };
  const { kind, referredBy } = input as Record<string, unknown>;
  if (kind === "hand_add") return { ok: true, source: "hand_add", detail: null };
  if (kind !== "referral") return { ok: false, error: "Choose how the lead came to us: added by hand or a referral." };
  if (referredBy !== undefined && typeof referredBy !== "string") return { ok: false, error: "Referred by must be text." };
  const text = (referredBy ?? "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: "Say who referred this lead, or choose Added by hand." };
  if (text.length > SOURCE_DETAIL_MAX) return { ok: false, error: `Referred by can be up to ${SOURCE_DETAIL_MAX} characters.` };
  return { ok: true, source: "referral", detail: text };
}

// --- An admin's correction (rule 4) ---------------------------------------------------

export type ParsedSourceCorrection = { ok: true; source: LeadSource; detail: string | null } | { ok: false; error: string };

/** Reads an admin's correction: one of the sources, and an optional detail (required for a referral). */
export function parseSourceCorrection(input: unknown): ParsedSourceCorrection {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Choose a source." };
  const { source, detail } = input as Record<string, unknown>;
  if (!isLeadSource(source)) return { ok: false, error: "Choose one of the sources in the list." };
  if (detail !== undefined && detail !== null && typeof detail !== "string") return { ok: false, error: "The source detail must be text." };
  const text = typeof detail === "string" ? detail.replace(/\s+/g, " ").trim() : "";
  if (text.length > SOURCE_DETAIL_MAX) return { ok: false, error: `The source detail can be up to ${SOURCE_DETAIL_MAX} characters.` };
  if (source === "referral" && !text) return { ok: false, error: "Say who referred this lead in the source detail." };
  return { ok: true, source, detail: text || null };
}

const CHANGED_PREFIX = "Source changed from ";
const DETAIL_CHANGED_PREFIX = "Source detail changed";

/**
 * The timeline row's note for a correction, shown as "… by <admin>". Names
 * the sources only: a file name stays on the record, where the Came-from
 * rule applies, not in a timeline every viewer of the lead reads.
 */
export function sourceChangedNote(from: LeadSource, to: LeadSource): string {
  return from === to
    ? `${DETAIL_CHANGED_PREFIX} (${LEAD_SOURCE_LABELS[to]})`
    : `${CHANGED_PREFIX}${LEAD_SOURCE_LABELS[from]} to ${LEAD_SOURCE_LABELS[to]}`;
}

/** Whether an "edit" row's note is a source correction (the timeline adds "by <admin>"). */
export function isSourceChangedNote(note: string | null | undefined): note is string {
  return Boolean(note && (note.startsWith(CHANGED_PREFIX) || note.startsWith(DETAIL_CHANGED_PREFIX)));
}

// --- The Source filter (`?source=csv,referral`) -----------------------------------------

/** The filter's options, in this order (Unknown last). */
export const SOURCE_FILTER_OPTIONS: readonly LeadSource[] = LEAD_SOURCES;
