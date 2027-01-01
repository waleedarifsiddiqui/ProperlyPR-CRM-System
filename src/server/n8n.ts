import { createHash } from "node:crypto";
import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, n8nKeys, n8nPushLog, organizations } from "@/db/schema";
import type { OrganizationCsvColumn } from "@/lib/csv";
import { isUuid } from "@/lib/lead-query";
import { domainKey, nameKey, normalizeEin } from "@/lib/org-import";
import { checkForDuplicates, type DuplicateCheckResult } from "./duplicates";
import { InvalidInputError, NotFoundError } from "./errors";
import { publishLeadsImported, publishNotificationsChanged } from "./events";
import { importN8nOrganizationInTx, takeImportLock, type N8nImportOutcome, type N8nOrganizationRow } from "./imports";
import { applyLeadChangeInTx, publishAppliedChange, type AppliedLeadChange, type N8nActor, type Tx } from "./leads";
import { kickOutreachRemovals } from "./outreach-removal-queue";

/**
 * The N8N endpoint (unit 2.5; docs/architecture.md, "N8N endpoint"; how to
 * set up a workflow: docs/n8n.md).
 *
 * `POST /api/n8n/push` with `Authorization: Bearer <key>` and one JSON
 * message. N8N may only add information (done rules, docs/done/n8n.md):
 *
 *  - `note`: a research note on an organization's timeline.
 *  - `signal`: the same, prefixed with a short signal type ("Funding round").
 *  - `organization`: a new organization, through the CSV import's own path
 *    (`importN8nOrganizationInTx`): New, with no rep from N8N (unit 3.3: the
 *    assignment rules then give it the next rep in the rotation, as the
 *    rules' own change, never N8N's), the same checks and Review items; the same EIN, or the same name and domain, fills in the
 *    organization already in the CRM instead (empty fields only).
 *  - `fill`: empty fields of an existing organization, by the import's rules.
 *
 * Rule 1 ("never change status, assign or reassign reps, clear do-not-call,
 * delete anything, or trigger any email/SMS/call") is enforced twice: any
 * message naming such a field or action is refused with 422 and the field
 * names (`readN8nMessage`), and the writes go through `applyLeadChangeInTx` as
 * an `N8nActor`, which refuses anything but notes and the contact's empty
 * fields. Nothing here calls, texts, emails or exports anyone, and nothing
 * here can lift an outreach pause.
 *
 * Keys (one per workflow, src/server/n8n-keys.ts) are stored as SHA-256
 * hashes. Every request is logged in `n8n_push_log` with the workflow's
 * name, refused ones included, except that only the first request an IP sends
 * while it is throttled for bad keys is logged (so a flood of guesses can't
 * fill the table). Limits are kept in this server instance's memory: with
 * several instances each has its own count.
 */

/** Bodies over this are refused with 413 without being read further. */
export const N8N_MAX_BODY_BYTES = 64 * 1024;
/** Pushes one key may make per minute (per server instance). */
export const N8N_PUSHES_PER_MINUTE = 60;
/**
 * Requests with a missing or unknown key one IP may make per window; after
 * that, requests from it without a valid key are refused with 429 until the
 * window ends. A valid key is never refused by this.
 */
export const N8N_BAD_KEY_ATTEMPTS = 10;
export const N8N_BAD_KEY_WINDOW_MS = 10 * 60_000;
/** A repeat with the same idempotency key within this time gets the first answer. */
export const N8N_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60_000;
export const N8N_NOTE_MAX = 4000;
export const N8N_TITLE_MAX = 200;
export const N8N_SIGNAL_MAX = 60;
export const N8N_URL_MAX = 2000;
export const N8N_FIELD_MAX = 4000;
export const N8N_IDEMPOTENCY_KEY_MAX = 200;

export type N8nKind = "note" | "signal" | "organization" | "fill";

/** The organization a `note`, `signal` or `fill` is for. Exact matches only. */
export type N8nMatch = { id: string } | { ein: string } | { name: string; domain: string };

/**
 * The fields `organization` and `fill` may carry, by the name N8N uses, and
 * the import's column each one is read as (src/lib/org-import.ts). `name` is
 * for `organization` only. Left out on purpose: the rep, the status and the
 * work tab (Rule 1: they assign, change the status or can mark do not call),
 * "Email allowed?" (permission to email, which N8N can't grant), and the
 * rep's own working fields (next step, due date, agreed time, permission
 * evidence).
 */
export const N8N_FIELDS = {
  name: "Organization",
  ein: "EIN",
  website: "Website",
  domain: "Domain",
  mailingAddress: "Mailing address",
  focusArea: "Focus area",
  mission: "Mission / programs",
  reportedRevenueUsd: "Reported revenue (USD)",
  taxPeriod: "Tax period",
  researchNotes: "Research notes",
  researchSource: "Research source",
  personName: "Person name",
  contactRole: "Contact role",
  phone: "Phone",
  workingEmail: "Working email",
  publishedEmailCandidate: "Published email candidate",
} as const satisfies Record<string, OrganizationCsvColumn>;

export type N8nField = keyof typeof N8N_FIELDS;
const FIELD_NAMES = Object.keys(N8N_FIELDS) as N8nField[];

export type N8nMessage =
  | { kind: "note"; organization: N8nMatch; text: string; title: string | null; idempotencyKey: string | null }
  | { kind: "signal"; organization: N8nMatch; signal: string; text: string; url: string | null; idempotencyKey: string | null }
  | { kind: "organization"; fields: Partial<Record<N8nField, string>>; idempotencyKey: string | null }
  | { kind: "fill"; organization: N8nMatch; fields: Partial<Record<N8nField, string>>; idempotencyKey: string | null };

const TOP_LEVEL: Record<N8nKind, readonly string[]> = {
  note: ["kind", "organization", "text", "title", "idempotencyKey"],
  signal: ["kind", "organization", "signal", "text", "url", "idempotencyKey"],
  organization: ["kind", "fields", "idempotencyKey"],
  fill: ["kind", "organization", "fields", "idempotencyKey"],
};

// --- Rule 1: what N8N may never ask for -------------------------------------------

/** How a field name is compared: lower case, letters and digits only ("do_not_call" → "donotcall"). */
function keyOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

type Rule1Category = "status" | "rep" | "do_not_call" | "delete" | "outreach";

const RULE1_KEYS: Record<string, Rule1Category> = Object.fromEntries(
  (
    [
      ["status", ["status", "leadstatus", "newstatus", "setstatus", "changestatus", "stage", "pipelinestage", "disposition"]],
      [
        "rep",
        [
          "rep", "repid", "repname", "repemail", "assignedrep", "assignedrepid", "assignedto", "assignee", "assigneeid",
          "assign", "assignto", "reassign", "unassign", "owner", "ownerid", "salesrep", "agent",
        ],
      ],
      [
        "do_not_call",
        ["donotcall", "dnc", "donotcontact", "dontcall", "cleardonotcall", "cleardnc", "nocallback", "callable", "optout", "optin"],
      ],
      [
        "delete",
        [
          "delete", "deleted", "deletedat", "trash", "trashed", "movetotrash", "remove", "removed", "archive", "archived",
          "purge", "destroy", "restore",
        ],
      ],
      [
        "outreach",
        [
          "call", "calls", "dial", "placecall", "callnow", "startcall", "clicktocall", "sms", "textmessage", "sendsms",
          "sendtext", "sendemail", "emailbody", "emailsubject", "emailtemplate", "emailallowed", "export",
          "exporttojustcall", "outreach", "sequence", "campaign",
        ],
      ],
    ] as const
  ).flatMap(([category, keys]) => keys.map((k) => [k, category] as const)),
);

const RULE1_KINDS = new Set([
  "status", "changestatus", "assign", "reassign", "unassign", "delete", "trash", "remove", "archive", "restore",
  "donotcall", "dnc", "cleardonotcall", "call", "dial", "sms", "text", "textmessage", "email", "sendemail", "sendsms",
  "export", "exporttojustcall",
]);

/**
 * Parts that mark a name as a Rule 1 field wherever they appear in it
 * ("leadStatus", "markDoNotCall", "workTab", "assignedRepEmail"). None is part
 * of a field N8N may send.
 */
const RULE1_PARTS: [string, Rule1Category][] = [
  ["status", "status"],
  ["worktab", "status"],
  ["assign", "rep"],
  ["donotcall", "do_not_call"],
  ["optout", "do_not_call"],
  ["delete", "delete"],
  ["trash", "delete"],
  ["archive", "delete"],
  ["restore", "delete"],
  ["justcall", "outreach"],
];

/** Further parts that mark a `kind` (never a field: "workingEmail" is allowed) as outreach. */
const RULE1_KIND_PARTS = ["call", "dial", "sms", "text", "email", "export"];

function rule1Category(name: string): Rule1Category | null {
  const key = keyOf(name);
  if (RULE1_KEYS[key]) return RULE1_KEYS[key];
  if (key.startsWith("justcall") || key.startsWith("send")) return "outreach";
  return RULE1_PARTS.find(([part]) => key.includes(part))?.[1] ?? null;
}

function rule1KindCategory(kind: string): Rule1Category | null {
  const key = keyOf(kind);
  if (!key || key === "note" || key === "signal" || key === "organization" || key === "fill") return null;
  if (RULE1_KINDS.has(key)) {
    if (["status", "changestatus"].includes(key)) return "status";
    if (["assign", "reassign", "unassign"].includes(key)) return "rep";
    if (["delete", "trash", "remove", "archive", "restore"].includes(key)) return "delete";
    if (["donotcall", "dnc", "cleardonotcall"].includes(key)) return "do_not_call";
    return "outreach";
  }
  return rule1Category(kind) ?? (RULE1_KIND_PARTS.some((part) => key.includes(part)) ? "outreach" : null);
}

const RULE1_WORDS: Record<Rule1Category, string> = {
  status: "change a lead's status",
  rep: "assign or reassign reps",
  do_not_call: "set or clear do-not-call",
  delete: "delete or trash anything",
  outreach: "send email or SMS, place calls or export to JustCall",
};

// --- Reading a message (pure) -----------------------------------------------------

/** Why a request was refused: the HTTP status and the JSON answer. */
export class N8nRefusal extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
    this.name = "N8nRefusal";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown, field: string, { max, required }: { max: number; required: boolean }): string | null {
  if (value === undefined || value === null) {
    if (required) throw new N8nRefusal(400, "bad_request", `"${field}" is required.`, { fields: [field] });
    return null;
  }
  if (typeof value !== "string") throw new N8nRefusal(400, "bad_request", `"${field}" must be text.`, { fields: [field] });
  const trimmed = value.replace(/\u0000/g, "").trim();
  if (!trimmed) {
    if (required) throw new N8nRefusal(400, "bad_request", `"${field}" is empty.`, { fields: [field] });
    return null;
  }
  if (trimmed.length > max) {
    throw new N8nRefusal(400, "bad_request", `"${field}" is longer than ${max} characters.`, { fields: [field] });
  }
  return trimmed;
}

function readMatch(value: unknown): N8nMatch {
  if (!isRecord(value)) {
    throw new N8nRefusal(400, "bad_request", 'Name the organization: "organization": { "id" } or { "ein" } or { "name", "domain" }.', {
      fields: ["organization"],
    });
  }
  const keys = Object.keys(value).sort().join(",");
  if (keys === "id") {
    const id = text(value.id, "organization.id", { max: 100, required: true })!;
    if (!isUuid(id)) throw new N8nRefusal(404, "not_found", "No organization in the CRM has that id.");
    return { id };
  }
  if (keys === "ein") {
    const raw = text(value.ein, "organization.ein", { max: 40, required: true })!;
    const ein = normalizeEin(raw);
    if (!ein || !/^\d{9}$/.test(ein)) {
      throw new N8nRefusal(400, "bad_request", "organization.ein must have nine digits.", { fields: ["organization.ein"] });
    }
    return { ein };
  }
  if (keys === "domain,name") {
    const name = text(value.name, "organization.name", { max: 500, required: true })!;
    const domain = text(value.domain, "organization.domain", { max: 500, required: true })!;
    if (!domainKey(domain)) {
      throw new N8nRefusal(400, "bad_request", "organization.domain isn't a domain.", { fields: ["organization.domain"] });
    }
    return { name, domain };
  }
  throw new N8nRefusal(
    400,
    "bad_request",
    'Name the organization with exactly one of: { "id" }, { "ein" }, or { "name", "domain" }.',
    { fields: Object.keys(value).map((k) => `organization.${k}`) },
  );
}

function readFields(value: unknown, kind: "organization" | "fill"): Partial<Record<N8nField, string>> {
  if (!isRecord(value)) throw new N8nRefusal(400, "bad_request", '"fields" must be an object.', { fields: ["fields"] });
  const out: Partial<Record<N8nField, string>> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (raw === null || raw === undefined) continue;
    let textValue: string;
    if (typeof raw === "number" && Number.isFinite(raw)) textValue = String(raw);
    else if (typeof raw === "string") textValue = raw;
    else throw new N8nRefusal(400, "bad_request", `fields.${name} must be text or a number.`, { fields: [`fields.${name}`] });
    const trimmed = textValue.replace(/\u0000/g, "").trim();
    if (!trimmed) continue;
    if (trimmed.length > N8N_FIELD_MAX) {
      throw new N8nRefusal(400, "bad_request", `fields.${name} is longer than ${N8N_FIELD_MAX} characters.`, {
        fields: [`fields.${name}`],
      });
    }
    out[name as N8nField] = trimmed;
  }
  if (kind === "organization" && !out.name) {
    throw new N8nRefusal(400, "bad_request", "A new organization needs fields.name.", { fields: ["fields.name"] });
  }
  if (Object.keys(out).length === 0) {
    throw new N8nRefusal(400, "bad_request", "There are no fields with a value to fill in.", { fields: ["fields"] });
  }
  return out;
}

/**
 * Reads one message. Throws `N8nRefusal`: 422 when it asks for anything Rule 1
 * forbids (the fields are named), 400 when it is malformed or has fields the
 * endpoint doesn't take (so a misconfigured workflow is noticed, never
 * silently half-applied).
 */
export function readN8nMessage(value: unknown): N8nMessage {
  if (!isRecord(value)) throw new N8nRefusal(400, "bad_request", "The body must be one JSON object.");

  // Rule 1 first, wherever it appears: at the top, in "organization", in "fields".
  const forbidden: string[] = [];
  const categories = new Set<Rule1Category>();
  const scan = (obj: Record<string, unknown>, prefix: string) => {
    for (const name of Object.keys(obj)) {
      const category = rule1Category(name);
      if (category) {
        forbidden.push(`${prefix}${name}`);
        categories.add(category);
      }
    }
  };
  scan(value, "");
  if (isRecord(value.organization)) scan(value.organization, "organization.");
  if (isRecord(value.fields)) scan(value.fields, "fields.");
  const kindCategory = typeof value.kind === "string" ? rule1KindCategory(value.kind) : null;
  if (kindCategory) {
    forbidden.unshift("kind");
    categories.add(kindCategory);
  }
  if (forbidden.length) {
    throw new N8nRefusal(
      422,
      "not_allowed",
      `N8N can't ${[...categories].map((c) => RULE1_WORDS[c]).join(", or ")}. Remove ${forbidden.join(", ")} from the message; nothing was saved.`,
      { fields: forbidden },
    );
  }

  const kind = value.kind;
  if (kind !== "note" && kind !== "signal" && kind !== "organization" && kind !== "fill") {
    throw new N8nRefusal(400, "bad_request", '"kind" must be "note", "signal", "organization" or "fill".', { fields: ["kind"] });
  }
  const unknown = Object.keys(value).filter((k) => !TOP_LEVEL[kind].includes(k));
  if ((kind === "organization" || kind === "fill") && isRecord(value.fields)) {
    for (const name of Object.keys(value.fields)) {
      if (!FIELD_NAMES.includes(name as N8nField) || (kind === "fill" && name === "name")) unknown.push(`fields.${name}`);
    }
  }
  if (unknown.length) {
    throw new N8nRefusal(400, "bad_request", `Unknown field${unknown.length > 1 ? "s" : ""} for "${kind}": ${unknown.join(", ")}. Nothing was saved.`, {
      fields: unknown,
    });
  }

  const idempotencyKey = text(value.idempotencyKey, "idempotencyKey", { max: N8N_IDEMPOTENCY_KEY_MAX, required: false });
  switch (kind) {
    case "note":
      return {
        kind,
        organization: readMatch(value.organization),
        text: text(value.text, "text", { max: N8N_NOTE_MAX, required: true })!,
        title: text(value.title, "title", { max: N8N_TITLE_MAX, required: false }),
        idempotencyKey,
      };
    case "signal": {
      const url = text(value.url, "url", { max: N8N_URL_MAX, required: false });
      if (url && !/^https?:\/\/\S+$/i.test(url)) {
        throw new N8nRefusal(400, "bad_request", '"url" must start with http:// or https://.', { fields: ["url"] });
      }
      return {
        kind,
        organization: readMatch(value.organization),
        signal: text(value.signal, "signal", { max: N8N_SIGNAL_MAX, required: true })!.replace(/\s+/g, " "),
        text: text(value.text, "text", { max: N8N_NOTE_MAX, required: true })!,
        url,
        idempotencyKey,
      };
    }
    case "organization":
      return { kind, fields: readFields(value.fields, kind), idempotencyKey };
    case "fill":
      return { kind, organization: readMatch(value.organization), fields: readFields(value.fields, kind), idempotencyKey };
  }
}

/** The timeline note a `note` or `signal` writes. */
export function n8nNoteText(message: Extract<N8nMessage, { kind: "note" | "signal" }>): string {
  if (message.kind === "note") return message.title ? `${message.title}\n\n${message.text}` : message.text;
  return `Signal: ${message.signal}. ${message.text}${message.url ? `\nSource: ${message.url}` : ""}`;
}

// --- Keys and limits -------------------------------------------------------------

export function hashN8nKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** "N8N (Prospect research)": the author of everything a workflow's pushes change. */
export function n8nLabel(workflowName: string): string {
  return `N8N (${workflowName})`;
}

interface Window {
  start: number;
  count: number;
  logged: boolean;
}

const keyWindows = new Map<string, Window>();
const badKeyWindows = new Map<string, Window>();

/** Forgets every rate-limit count (tests). */
export function resetN8nLimits(): void {
  keyWindows.clear();
  badKeyWindows.clear();
}

function prune(map: Map<string, Window>, now: number, length: number) {
  if (map.size < 10_000) return;
  for (const [k, w] of map) if (now - w.start >= length) map.delete(k);
}

function windowFor(map: Map<string, Window>, id: string, now: number, length: number): Window {
  prune(map, now, length);
  let w = map.get(id);
  if (!w || now - w.start >= length) {
    w = { start: now, count: 0, logged: false };
    map.set(id, w);
  }
  return w;
}

// --- Matching ---------------------------------------------------------------------

const normalisedName = sql<string>`lower(regexp_replace(btrim(${organizations.name}), '\\s+', ' ', 'g'))`;

/**
 * The one organization (not in Trash) the message names, by the import's own
 * normalisation (src/lib/org-import.ts): the id; the EIN as nine digits; or
 * the name ignoring case and spacing with the domain ignoring scheme, `www.`
 * and path. No fuzzy matching: none → 404, several → 409 with a count only.
 */
export async function findN8nOrganization(reader: Database | Tx, match: N8nMatch): Promise<{ id: string; name: string }> {
  let found: { id: string; name: string; domain: string | null }[];
  if ("id" in match) {
    found = await reader
      .select({ id: organizations.id, name: organizations.name, domain: organizations.domain })
      .from(organizations)
      .where(and(eq(organizations.id, match.id), isNull(organizations.deletedAt)))
      .limit(1);
  } else if ("ein" in match) {
    found = await reader
      .select({ id: organizations.id, name: organizations.name, domain: organizations.domain })
      .from(organizations)
      .where(and(eq(organizations.ein, match.ein), isNull(organizations.deletedAt)))
      .limit(50);
  } else {
    const domain = domainKey(match.domain);
    found = (
      await reader
        .select({ id: organizations.id, name: organizations.name, domain: organizations.domain })
        .from(organizations)
        .where(and(eq(normalisedName, nameKey(match.name)), isNull(organizations.deletedAt)))
        .limit(200)
    ).filter((o) => domainKey(o.domain) === domain);
  }
  if (found.length === 0) {
    throw new N8nRefusal(404, "not_found", "No organization in the CRM (outside Trash) matches. Nothing was saved.");
  }
  if (found.length > 1) {
    throw new N8nRefusal(
      409,
      "ambiguous",
      `${found.length} organizations in the CRM match, so it isn't clear which one is meant. Send its id instead. Nothing was saved.`,
      { matchCount: found.length },
    );
  }
  return { id: found[0].id, name: found[0].name };
}

async function firstLeadId(reader: Database | Tx, organizationId: string): Promise<string> {
  const [lead] = await reader
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id))
    .limit(1);
  if (!lead) throw new N8nRefusal(404, "not_found", "That organization has no lead to add the note to. Nothing was saved.");
  return lead.id;
}

/**
 * A `fill` names its organization, so the import's matching on EIN or name
 * and domain doesn't run. It mustn't give the organization the EIN of
 * another one, or the domain that makes its name and domain another's: the
 * two would then share the key that tells organizations apart, and N8N's own
 * `{ein}` matching would answer 409 for both. Such a fill is refused whole
 * (409 `key_conflict`, nothing saved). Fields the organization already has
 * aren't checked, as they aren't written.
 */
async function assertFillKeepsKeys(
  tx: Tx,
  organizationId: string,
  fields: Partial<Record<N8nField, string>>,
): Promise<void> {
  const [org] = await tx
    .select({ name: organizations.name, ein: organizations.ein, domain: organizations.domain })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!org) return;
  const others = and(isNull(organizations.deletedAt), sql`${organizations.id} <> ${organizationId}`);
  const conflicts: N8nField[] = [];
  let matchCount = 0;
  const ein = !org.ein && fields.ein ? normalizeEin(fields.ein.trim()) : null;
  if (ein) {
    const rows = await tx.select({ id: organizations.id }).from(organizations).where(and(others, eq(organizations.ein, ein))).limit(50);
    if (rows.length) {
      conflicts.push("ein");
      matchCount = Math.max(matchCount, rows.length);
    }
  }
  const domain = !org.domain && fields.domain ? domainKey(fields.domain) : null;
  if (domain) {
    const rows = (
      await tx
        .select({ domain: organizations.domain })
        .from(organizations)
        .where(and(others, eq(normalisedName, nameKey(org.name))))
        .limit(200)
    ).filter((o) => domainKey(o.domain) === domain);
    if (rows.length) {
      conflicts.push("domain");
      matchCount = Math.max(matchCount, rows.length);
    }
  }
  if (conflicts.length) {
    throw new N8nRefusal(
      409,
      "key_conflict",
      `${conflicts.includes("ein") ? "That EIN belongs" : "That name and domain belong"} to another organization in the CRM, so filling ${conflicts.join(" and ")} would make the two look like one. Leave ${conflicts.length > 1 ? "them" : "it"} out, or check which organization is meant. Nothing was saved.`,
      { fields: conflicts, matchCount },
    );
  }
}

// --- The request ------------------------------------------------------------------

export interface N8nHeaderReader {
  get(name: string): string | null;
}

export interface N8nRequest {
  headers: N8nHeaderReader;
  /** The body as text, or null when it was larger than `N8N_MAX_BODY_BYTES` (not read further). */
  body: string | null;
  /** Bytes read (at most the cap plus one chunk). */
  bodyBytes: number;
  /** The caller's address (x-forwarded-for's first entry), if known. */
  ip: string | null;
}

export interface N8nResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

interface LogEntry {
  keyId: string | null;
  workflowName: string | null;
  kind: string | null;
  outcome: "processed" | "refused" | "error";
  status: number;
  detail: string;
  bodyBytes: number | null;
  idempotencyKey: string | null;
  organizationId?: string | null;
  response?: Record<string, unknown> | null;
  ip: string | null;
  /** The key was revoked: the attempt is logged under it, but it isn't "used". */
  revokedKey?: boolean;
}

async function writeLog(reader: Database | Tx, entry: LogEntry, now: Date): Promise<void> {
  await reader.insert(n8nPushLog).values({
    keyId: entry.keyId,
    workflowName: entry.workflowName,
    kind: entry.kind?.slice(0, 40) ?? null,
    outcome: entry.outcome,
    httpStatus: entry.status,
    detail: entry.detail.slice(0, 2000),
    bodyBytes: entry.bodyBytes,
    idempotencyKey: entry.idempotencyKey,
    organizationId: entry.organizationId ?? null,
    response: entry.response ?? null,
    ip: entry.ip?.slice(0, 100) ?? null,
    createdAt: now,
    updatedAt: now,
  });
  // "Last used" is a working key's last request; a revoked key's attempts are only in the log.
  if (entry.keyId && !entry.revokedKey) {
    await reader.update(n8nKeys).set({ lastUsedAt: now }).where(eq(n8nKeys.id, entry.keyId));
  }
}

export interface N8nLog {
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

function refusalBody(r: N8nRefusal): Record<string, unknown> {
  return { ok: false, error: r.error, detail: r.detail, ...r.extra };
}

/** What a push did, after its commit, to publish. */
type Published =
  | { type: "lead"; leadId: string; outcome: AppliedLeadChange }
  /** `notified`: unit 3.2a, reps told of a Review item the push added on a lead of theirs. */
  | { type: "import"; batchId: string; notified: string[] };

/**
 * One request to `POST /api/n8n/push`. No session: the caller is a machine,
 * authenticated by its key. In order:
 *
 *  1. No valid key, from an IP that sent too many missing or unknown keys
 *     lately → 429 (only the first is logged). A valid key goes on.
 *  2. No `Authorization: Bearer`, an unknown or a revoked key → 401, logged.
 *  3. The key's rate → 429 with Retry-After.
 *  4. The body over the cap → 413; not JSON → 400; the message → 422/400.
 *  5. The work, in one transaction with its log row. Matching → 404/409.
 *  6. After the commit, open screens are told.
 */
export async function handleN8nPush(
  request: N8nRequest,
  {
    db = getDb,
    now = new Date(),
    log = console,
  }: { db?: () => Promise<Database>; now?: Date; log?: N8nLog } = {},
): Promise<N8nResponse> {
  const database = await db();
  const ip = request.ip?.trim() || null;
  const ipKey = ip ?? "unknown";
  const at = now.getTime();
  const base = { bodyBytes: request.bodyBytes, ip };

  const safeLog = async (entry: LogEntry) => {
    try {
      await writeLog(database, entry, now);
    } catch (error) {
      log.error(`N8N push: couldn't write the log row (${entry.status} ${entry.detail}).`, error);
    }
  };

  // The key, read first so a valid one is never held back by the address's
  // throttle: every workflow on one N8N server shares its address, and one
  // workflow with a mistyped key mustn't stop the others.
  const authorization = request.headers.get("authorization") ?? "";
  const presented = /^Bearer\s+(\S+)\s*$/i.exec(authorization)?.[1] ?? null;
  const [key] = presented
    ? await database
        .select({ id: n8nKeys.id, workflowName: n8nKeys.workflowName, revokedAt: n8nKeys.revokedAt })
        .from(n8nKeys)
        .where(eq(n8nKeys.keyHash, hashN8nKey(presented)))
        .limit(1)
    : [];

  // 1. Bad-key throttle per IP, for requests without a valid key.
  const bad = badKeyWindows.get(ipKey);
  if ((!key || key.revokedAt) && bad && at - bad.start < N8N_BAD_KEY_WINDOW_MS && bad.count >= N8N_BAD_KEY_ATTEMPTS) {
    const retry = Math.max(1, Math.ceil((bad.start + N8N_BAD_KEY_WINDOW_MS - at) / 1000));
    const body = {
      ok: false,
      error: "rate_limited",
      detail: "Too many requests with a missing or wrong key from this address. Wait and check the key in Settings → N8N.",
    };
    if (!bad.logged) {
      bad.logged = true;
      await safeLog({ ...base, keyId: null, workflowName: null, kind: null, outcome: "refused", status: 429, detail: `Throttled after ${bad.count} requests with a bad key; further requests from this address until the window ends aren't logged.`, idempotencyKey: null });
    }
    return { status: 429, body, headers: { "Retry-After": String(retry) } };
  }
  const noteBadKey = () => {
    windowFor(badKeyWindows, ipKey, at, N8N_BAD_KEY_WINDOW_MS).count++;
  };

  // 2. The key.
  if (!presented) {
    noteBadKey();
    await safeLog({ ...base, keyId: null, workflowName: null, kind: null, outcome: "refused", status: 401, detail: "No key: the Authorization header must be \"Bearer <key>\".", idempotencyKey: null });
    return { status: 401, body: { ok: false, error: "unauthorized", detail: 'Send the key as "Authorization: Bearer <key>".' } };
  }
  if (!key) {
    noteBadKey();
    await safeLog({ ...base, keyId: null, workflowName: null, kind: null, outcome: "refused", status: 401, detail: "Unknown key.", idempotencyKey: null });
    return { status: 401, body: { ok: false, error: "unauthorized", detail: "That key isn't one of the CRM's N8N keys." } };
  }
  const keyBase = { ...base, keyId: key.id, workflowName: key.workflowName };
  if (key.revokedAt) {
    // A revoked key is one of the CRM's own (a workflow nobody updated yet),
    // not a guess, so it doesn't count towards the address's throttle.
    await safeLog({ ...keyBase, kind: null, outcome: "refused", status: 401, detail: "Revoked key.", idempotencyKey: null, revokedKey: true });
    return { status: 401, body: { ok: false, error: "unauthorized", detail: "That key was revoked. An admin can create a new one in Settings → N8N." } };
  }

  // 3. The key's rate.
  const win = windowFor(keyWindows, key.id, at, 60_000);
  win.count++;
  if (win.count > N8N_PUSHES_PER_MINUTE) {
    const retry = Math.max(1, Math.ceil((win.start + 60_000 - at) / 1000));
    await safeLog({ ...keyBase, kind: null, outcome: "refused", status: 429, detail: `More than ${N8N_PUSHES_PER_MINUTE} pushes in a minute.`, idempotencyKey: null });
    return {
      status: 429,
      body: { ok: false, error: "rate_limited", detail: `At most ${N8N_PUSHES_PER_MINUTE} pushes a minute per key. Try again in ${retry} s.` },
      headers: { "Retry-After": String(retry) },
    };
  }

  // 4. The body and the message.
  if (request.body === null) {
    await safeLog({ ...keyBase, kind: null, outcome: "refused", status: 413, detail: `Body over ${N8N_MAX_BODY_BYTES} bytes.`, idempotencyKey: null });
    return { status: 413, body: { ok: false, error: "too_large", detail: `The body is larger than ${N8N_MAX_BODY_BYTES / 1024} KB.` } };
  }
  let json: unknown;
  try {
    json = JSON.parse(request.body);
  } catch {
    await safeLog({ ...keyBase, kind: null, outcome: "refused", status: 400, detail: "Body isn't JSON.", idempotencyKey: null });
    return { status: 400, body: { ok: false, error: "bad_request", detail: "The body isn't JSON." } };
  }
  const claimedKind = isRecord(json) && typeof json.kind === "string" ? json.kind : null;
  const claimedIdem = isRecord(json) && typeof json.idempotencyKey === "string" ? json.idempotencyKey.slice(0, N8N_IDEMPOTENCY_KEY_MAX) : null;
  let message: N8nMessage;
  try {
    message = readN8nMessage(json);
  } catch (error) {
    if (!(error instanceof N8nRefusal)) throw error;
    await safeLog({ ...keyBase, kind: claimedKind, outcome: "refused", status: error.status, detail: error.detail, idempotencyKey: claimedIdem });
    return { status: error.status, body: refusalBody(error) };
  }

  // 5. The work.
  const actor: N8nActor = { system: "n8n", keyId: key.id, label: n8nLabel(key.workflowName) };
  const idem = message.idempotencyKey;
  let published: Published | null = null;
  try {
    const answer = await database.transaction(async (tx) => {
      if (idem) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`properlypr:n8n:${key.id}:${idem}`}))`);
        const [earlier] = await tx
          .select({ response: n8nPushLog.response, organizationId: n8nPushLog.organizationId })
          .from(n8nPushLog)
          .where(
            and(
              eq(n8nPushLog.keyId, key.id),
              eq(n8nPushLog.idempotencyKey, idem),
              eq(n8nPushLog.outcome, "processed"),
              gte(n8nPushLog.createdAt, new Date(at - N8N_IDEMPOTENCY_WINDOW_MS)),
            ),
          )
          .orderBy(desc(n8nPushLog.createdAt))
          .limit(1);
        if (earlier?.response) {
          const replay = { ...earlier.response, replayed: true };
          await writeLog(tx, { ...keyBase, kind: message.kind, outcome: "processed", status: 200, detail: "Repeat of an earlier push with the same idempotency key; nothing was written again.", idempotencyKey: idem, organizationId: earlier.organizationId, response: earlier.response }, now);
          return replay;
        }
      }
      const done = await runPush(tx, actor, key.workflowName, message);
      published = done.published;
      const body = { ok: true, kind: message.kind, organizationId: done.organizationId, result: done.result, review: done.review };
      await writeLog(tx, { ...keyBase, kind: message.kind, outcome: "processed", status: 200, detail: done.detail, idempotencyKey: idem, organizationId: done.organizationId, response: body }, now);
      return body;
    });

    // 6. Open screens.
    const toPublish = published as Published | null;
    if (toPublish) {
      try {
        if (toPublish.type === "lead") await publishAppliedChange(database, actor, toPublish.leadId, toPublish.outcome);
        else {
          publishLeadsImported({ batchId: toPublish.batchId, reassigned: [] });
          // Unit 3.2a: reps told of a Review item on a lead of theirs count their bell again.
          publishNotificationsChanged(toPublish.notified);
          // Unit 2.12: a lead the push paused (a phone that is a do-not-call lead's) leaves JustCall and Instantly.
          kickOutreachRemovals();
        }
      } catch (error) {
        log.error("N8N push: saved, but the live update couldn't be published.", error);
      }
    }
    return { status: 200, body: answer };
  } catch (error) {
    if (error instanceof N8nRefusal) {
      await safeLog({ ...keyBase, kind: message.kind, outcome: "refused", status: error.status, detail: error.detail, idempotencyKey: idem });
      return { status: error.status, body: refusalBody(error) };
    }
    if (error instanceof NotFoundError) {
      await safeLog({ ...keyBase, kind: message.kind, outcome: "refused", status: 404, detail: error.message, idempotencyKey: idem });
      return { status: 404, body: { ok: false, error: "not_found", detail: error.message } };
    }
    if (error instanceof InvalidInputError) {
      await safeLog({ ...keyBase, kind: message.kind, outcome: "refused", status: 400, detail: error.message, idempotencyKey: idem });
      return { status: 400, body: { ok: false, error: "bad_request", detail: error.message } };
    }
    log.error(`N8N push: a ${message.kind} from "${key.workflowName}" failed; nothing was saved.`, error);
    await safeLog({ ...keyBase, kind: message.kind, outcome: "error", status: 500, detail: `Failed: ${error instanceof Error ? error.message : String(error)}`, idempotencyKey: idem });
    return { status: 500, body: { ok: false, error: "server_error", detail: "Something went wrong; nothing was saved. Try again later." } };
  }
}

interface Done {
  organizationId: string;
  result: Record<string, unknown>;
  review: string[];
  detail: string;
  published: Published | null;
}

async function runPush(tx: Tx, actor: N8nActor, workflowName: string, message: N8nMessage): Promise<Done> {
  switch (message.kind) {
    case "note":
    case "signal": {
      const org = await findN8nOrganization(tx, message.organization);
      const leadId = await firstLeadId(tx, org.id);
      const note = n8nNoteText(message);
      // A note on a do-not-call or paused lead is allowed (done rule n8n.md 5):
      // it changes nothing but the timeline, so the flag and the pause stay.
      const outcome = await applyLeadChangeInTx(tx, actor, leadId, (lead) => ({
        set: {},
        history: { kind: "note", fromStatus: lead.status, toStatus: lead.status, source: "n8n", note },
      }));
      return {
        organizationId: org.id,
        result: { leadId, timelineEntryId: outcome.row?.id ?? null },
        review: [],
        detail: `${message.kind === "note" ? "Note" : `Signal "${message.signal}"`} added to ${org.name}.`,
        published: { type: "lead", leadId, outcome },
      };
    }
    case "organization":
    case "fill": {
      let organizationId: string | null = null;
      if (message.kind === "fill") {
        organizationId = (await findN8nOrganization(tx, message.organization)).id;
        // Under the import lock, so an import or another push can't add the
        // same EIN between this check and the write.
        await takeImportLock(tx);
        await assertFillKeepsKeys(tx, organizationId, message.fields);
      }
      const row: N8nOrganizationRow = {};
      for (const [field, value] of Object.entries(message.fields)) row[N8N_FIELDS[field as N8nField]] = value;
      const outcome = await importN8nOrganizationInTx(tx, actor, workflowName, row, { organizationId });
      if (!outcome) throw new N8nRefusal(404, "not_found", "No organization in the CRM (outside Trash) matches. Nothing was saved.");
      // Unit 3.4a (duplicates.md 1): a fill is compared with every other organization outside Trash.
      if (outcome.created || outcome.filled.length) mergeDuplicateCheck(outcome, await checkForDuplicates(tx, outcome.organizationId, actor));
      const report = fieldReport(message.fields, outcome);
      const action = outcome.created ? "created" : "updated";
      return {
        organizationId: outcome.organizationId,
        result: message.kind === "organization" ? { action, ...report } : report,
        review: outcome.reviewReasons,
        detail: `${message.kind === "organization" ? `Organization ${action}` : "Filled in"}: ${report.filled.length ? report.filled.join(", ") : "nothing new"}${report.skipped.length ? `; kept: ${report.skipped.join(", ")}` : ""}${outcome.reviewReasons.length ? `; Review: ${outcome.reviewReasons.join(", ")}` : ""}.`,
        published:
          outcome.filled.length || outcome.created || outcome.reviewReasons.length || outcome.notified.length
            ? { type: "import", batchId: outcome.batchId, notified: outcome.notified }
            : null,
      };
    }
  }
}

/** Unit 3.4a: duplicate detection's items join the push's own Review report and notifications. */
function mergeDuplicateCheck(outcome: N8nImportOutcome, check: DuplicateCheckResult): void {
  outcome.reviewReasons.push(...check.reasons);
  outcome.notified.push(...check.notified.filter((id) => !outcome.notified.includes(id)));
}

/**
 * Which of the fields sent were written, which were left alone because the
 * CRM already had a value (done rule n8n.md 4: nothing a person typed is
 * overwritten), and which couldn't be read (a phone that isn't a 10-digit US
 * number, a revenue that isn't a number), as the import reads them.
 */
function fieldReport(
  sent: Partial<Record<N8nField, string>>,
  outcome: N8nImportOutcome,
): { filled: N8nField[]; skipped: N8nField[]; unreadable: N8nField[] } {
  const filled: N8nField[] = [];
  const skipped: N8nField[] = [];
  const unreadable: N8nField[] = [];
  const parsed: Record<string, unknown> = { ...outcome.parsed.organization, ...outcome.parsed.lead };
  for (const field of Object.keys(sent) as N8nField[]) {
    if (outcome.filled.includes(field)) filled.push(field);
    else if (field === "name" && outcome.created) filled.push(field);
    else if (parsed[field] === null || parsed[field] === undefined) unreadable.push(field);
    else skipped.push(field);
  }
  return { filled, skipped, unreadable };
}
