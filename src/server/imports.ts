import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  importBatches,
  leadStatusHistory,
  leads,
  organizations,
  reviewItems,
  users,
} from "@/db/schema";
import type {
  ImportBatchOption,
  ImportCounts,
  ImportPreview,
  ImportPreviewRow,
  ImportReasonCount,
  ImportResult,
  ImportRowAction,
  ReviewReason,
} from "@/lib/import-types";
import { PREVIEW_ROW_LIMIT } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import {
  domainKey,
  IMPORT_MAX_BYTES,
  matchRep,
  nameKey,
  parseOrganizationsCsv,
  ROW_ERROR_LABELS,
  type ParsedLead,
  type ParsedOrganization,
  type ParsedRow,
  type RepMatch,
  type TeamCandidate,
} from "@/lib/org-import";
import { formatPhone } from "@/lib/phone";
import { requireUser, type CurrentUser } from "@/server/auth";
import { InvalidInputError } from "./errors";
import { publishLeadsImported, type ReassignedLead } from "./events";
import { canEditLead, type Viewer } from "./lead-access";
import { applyLeadChangeInTx, displayName, type Tx } from "./leads";
import { pauseLeadsSharingPhone } from "./outreach";
import { missingPhoneReview, sharedPhoneReview, type PhoneSharer, type ReviewPlan } from "./record-checks";

/**
 * CSV import of organizations (unit 1.4). Every approved user may import
 * (user decision 2026-12-19, unit 1.6): every exported function starts with
 * `requireUser()`, which refuses anyone not signed in and approved.
 *
 * What a rep's import may touch follows the leads' rules (lead-access.ts):
 *  - New organizations are created and assigned to whichever rep the file
 *    names, as for an admin. Those given to another rep leave the importer's
 *    lists; the result says how many (`assignedToOthers`).
 *  - An organization already in the CRM that is the importer's own or
 *    unassigned is filled in (and, if unassigned, given to the rep the file
 *    names), as for an admin.
 *  - One that belongs to another rep is left as it is (`otherRep`): no field
 *    is filled in, no rep is assigned, no review item is added. Only a "do
 *    not call" in the file still marks it (done rules 2 and 5), through
 *    `applyLeadChangeInTx`'s `doNotCallOnly` change. The preview doesn't show
 *    its name in the CRM, and a shared phone is described by a count, not by
 *    other organizations' names.
 *  - Review items follow Review's own visibility rules (src/server/review.ts).
 *
 * Batches: admins see every import in the batch filter; a rep sees the ones
 * they uploaded (`listImportBatches`).
 *
 * Pipeline (docs/architecture.md, "CSV import"):
 *  1. Parse (src/lib/org-import.ts): map headers, read each row; unreadable
 *     rows are skipped and listed in Review (`csv_row_invalid`).
 *  2. Fold rows of the same file that are the same organization into the
 *     first one (same EIN, or same name and domain).
 *  3. Match against the CRM: an organization with the same EIN, or the same
 *     name and domain (and no different EIN), is updated, not duplicated, and
 *     only its empty fields are filled in. Nothing already in the CRM is
 *     overwritten, a lead's status never changes, and the do-not-call flag can
 *     only be set, never cleared.
 *  4. Reps: the "Assigned rep" first name must match exactly one approved
 *     user; otherwise the lead stays unassigned (`rep_not_matched`).
 *  5. Phones: none or unusable → `missing_phone`; the same number on another
 *     organization (in the file or the CRM) → `duplicate_phone`.
 *  6. Write everything in one transaction, inserts in chunks: the batch, new
 *     organizations and leads (status New, a timeline row with source
 *     `import`), filled-in fields of existing leads (through
 *     `applyLeadChangeInTx`, so they get a version bump and a timeline row
 *     too) and review items. A lead the file marks do not call, new or
 *     existing, pauses the other leads in the CRM with its phone (unit 2.4b,
 *     `pauseLeadsSharingPhone`). Then one `leads.imported` event for open
 *     screens.
 *
 * Importing never contacts anyone: no call, text or email is sent.
 */

const CHUNK = 500;
const LOOKUP_CHUNK = 1000;
/** Serialises imports, so two at once can't both create the same organization. */
const IMPORT_LOCK = sql`select pg_advisory_xact_lock(hashtext('properlypr:organization-import'))`;

type Reader = Database | Tx;

export interface ImportInput {
  fileName: string;
  text: string;
}

interface ExistingOrg {
  id: string;
  name: string;
  ein: string | null;
  domain: string | null;
  assignedRepId: string | null;
  row: typeof organizations.$inferSelect;
  lead: typeof leads.$inferSelect | null;
}

/** One organization the file will create or update (possibly several rows folded together). */
interface Target {
  line: number;
  mergedLines: number[];
  org: ParsedOrganization;
  lead: ParsedLead;
  repName: string;
  invalidPhone: string | null;
  existing: ExistingOrg | null;
  /**
   * `existing` belongs to another rep and the importer isn't an admin: it is
   * left as it is, except that a "do not call" in the file still marks it.
   */
  otherRep: boolean;
  rep: RepMatch;
  reviews: ReviewPlan[];
}

/** A skipped row that says do not call, for an organization already in the CRM. */
interface DncOnly {
  row: ParsedRow;
  existing: ExistingOrg;
}

interface Plan {
  rows: ParsedRow[];
  dncOnly: DncOnly[];
  /** Skipped rows that say do not call → where that went. */
  skippedDoNotCall: Map<number, NonNullable<ImportPreviewRow["skippedDoNotCall"]>>;
  /** Line → what happens to it. */
  actions: Map<number, { action: ImportRowAction; target: Target | null }>;
  targets: Target[];
  invalid: ParsedRow[];
  counts: ImportCounts;
  reasons: ImportReasonCount[];
}

function cleanFileName(name: string): string {
  const base = (name || "").split(/[\\/]/).pop()!.trim().slice(0, 200);
  return base || "upload.csv";
}

/**
 * The route refuses files over 10 MB by their bytes. This second check counts
 * characters: each one came from at least one byte of the file, so a file the
 * route let through always passes, even a Windows-1252 file whose accented
 * letters take more bytes once decoded.
 */
function checkSize(text: string) {
  if (text.length > IMPORT_MAX_BYTES) {
    throw new InvalidInputError("The file is larger than 10 MB. Split it into smaller files and import them one at a time.");
  }
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const einKey = (ein: string | null) => (ein && /^\d{9}$/.test(ein) ? ein : null);

/** Fills `into`'s empty fields from `from`. */
function fillEmpty<T extends object>(into: T, from: T) {
  for (const key of Object.keys(from) as (keyof T)[]) {
    if ((into[key] === null || into[key] === "") && from[key] !== null && from[key] !== "") into[key] = from[key];
  }
}

async function loadTeam(db: Reader): Promise<TeamCandidate[]> {
  return db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.status, "approved"));
}

/** Organizations in the CRM (not deleted) with any of these EINs or names, with their first lead. */
async function loadExisting(db: Reader, keys: OrgKeys[]): Promise<ExistingOrg[]> {
  const eins = [...new Set(keys.map((k) => einKey(k.ein)).filter((e): e is string => Boolean(e)))];
  const names = [...new Set(keys.map((k) => nameKey(k.name)))];
  const found = new Map<string, typeof organizations.$inferSelect>();
  for (const part of chunks(eins, LOOKUP_CHUNK)) {
    const rows = await db
      .select()
      .from(organizations)
      .where(and(isNull(organizations.deletedAt), inArray(organizations.ein, part)));
    for (const r of rows) found.set(r.id, r);
  }
  const normalisedName = sql`lower(regexp_replace(btrim(${organizations.name}), '\\s+', ' ', 'g'))`;
  for (const part of chunks(names, LOOKUP_CHUNK)) {
    const rows = await db
      .select()
      .from(organizations)
      .where(and(isNull(organizations.deletedAt), inArray(normalisedName, part)));
    for (const r of rows) found.set(r.id, r);
  }
  const orgs = [...found.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));

  const leadByOrg = new Map<string, typeof leads.$inferSelect>();
  for (const part of chunks(orgs.map((o) => o.id), LOOKUP_CHUNK)) {
    const rows = await db
      .select()
      .from(leads)
      .where(and(inArray(leads.organizationId, part), isNull(leads.deletedAt)))
      .orderBy(asc(leads.createdAt), asc(leads.id));
    for (const l of rows) if (!leadByOrg.has(l.organizationId)) leadByOrg.set(l.organizationId, l);
  }
  return orgs.map((o) => ({
    id: o.id,
    name: o.name,
    ein: o.ein,
    domain: o.domain,
    assignedRepId: o.assignedRepId,
    row: o,
    lead: leadByOrg.get(o.id) ?? null,
  }));
}

/**
 * Same organization? Same EIN; or same name and domain, unless both have
 * (different) EINs. Name alone is never enough: two "First Baptist Church"es
 * in different towns are different organizations.
 */
function sameOrganization(
  a: { name: string; ein: string | null; domain: string | null; website?: string | null },
  b: { name: string; ein: string | null; domain: string | null; website?: string | null },
): boolean {
  const ea = einKey(a.ein);
  const eb = einKey(b.ein);
  if (ea && eb) return ea === eb;
  const da = domainKey(a.domain);
  const db = domainKey(b.domain);
  return Boolean(da && da === db && nameKey(a.name) === nameKey(b.name));
}

type OrgKeys = { name: string; ein: string | null; domain: string | null };

/** Finds "the same organization" (as `sameOrganization` defines it) by lookup, not by scanning. */
class OrgIndex<T extends OrgKeys> {
  private byEin = new Map<string, T>();
  private byNameDomain = new Map<string, T[]>();

  add(item: T) {
    const ein = einKey(item.ein);
    if (ein && !this.byEin.has(ein)) this.byEin.set(ein, item);
    const domain = domainKey(item.domain);
    if (domain) {
      const key = `${nameKey(item.name)}|${domain}`;
      const list = this.byNameDomain.get(key) ?? [];
      if (!list.includes(item)) list.push(item);
      this.byNameDomain.set(key, list);
    }
  }

  find(query: OrgKeys): T | undefined {
    const ein = einKey(query.ein);
    if (ein) {
      const hit = this.byEin.get(ein);
      if (hit) return hit;
    }
    const domain = domainKey(query.domain);
    if (!domain) return undefined;
    return (this.byNameDomain.get(`${nameKey(query.name)}|${domain}`) ?? []).find((c) => sameOrganization(c, query));
  }
}

const repLabel = (repName: string, rep: RepMatch) =>
  rep.kind === "unmatched" && rep.candidates > 1
    ? `Rep "${repName}" matches ${rep.candidates} people`
    : `Rep "${repName}" not matched`;

/** Works out what the file will do, without writing anything. */
async function planImport(
  db: Reader,
  text: string,
  opts: { team: TeamCandidate[]; viewer: Viewer },
): Promise<Plan & { parsed: ReturnType<typeof parseOrganizationsCsv> }> {
  const parsed = parseOrganizationsCsv(text);
  const actions: Plan["actions"] = new Map();
  const targets: Target[] = [];
  const invalid: ParsedRow[] = [];
  const index = new OrgIndex<OrgKeys & { target: Target }>();
  const indexTarget = (target: Target) => index.add({ ...target.org, target });

  // 1-2. Valid rows become targets; later rows of the same organization fold in.
  for (const row of parsed.rows) {
    if (row.errors.length) {
      invalid.push(row);
      actions.set(row.line, { action: "skip", target: null });
      continue;
    }
    const earlier = index.find(row.organization)?.target;
    if (earlier) {
      fillEmpty(earlier.org, row.organization);
      const { doNotCall, ...rest } = row.lead;
      fillEmpty(earlier.lead as Omit<ParsedLead, "doNotCall">, rest);
      if (earlier.lead.emailAllowed === "unknown") earlier.lead.emailAllowed = row.lead.emailAllowed;
      earlier.lead.doNotCall ||= doNotCall;
      if (!earlier.repName) earlier.repName = row.repName;
      if (!earlier.lead.phone && !earlier.invalidPhone) earlier.invalidPhone = row.invalidPhone;
      earlier.mergedLines.push(row.line);
      actions.set(row.line, { action: "merge", target: earlier });
      // It may have gained an EIN or a domain to be found by.
      indexTarget(earlier);
      continue;
    }
    const target: Target = {
      line: row.line,
      mergedLines: [],
      org: { ...row.organization },
      lead: { ...row.lead },
      repName: row.repName,
      invalidPhone: row.invalidPhone,
      existing: null,
      otherRep: false,
      rep: { kind: "none" },
      reviews: [],
    };
    targets.push(target);
    indexTarget(target);
    actions.set(row.line, { action: "create", target });
  }

  // Skipped rows that say do not call still count for that (done rules 2 and
  // 5): the flag is kept even though the rest of the row isn't imported.
  // A row skipped for having no name can still be found by its EIN.
  const skippedDnc = invalid.filter((row) => row.lead.doNotCall && (row.organization.name || einKey(row.organization.ein)));

  // 3. Organizations already in the CRM (oldest first, so the oldest wins).
  const existingIndex = new OrgIndex<ExistingOrg>();
  const lookup: OrgKeys[] = [...targets.map((t) => t.org), ...skippedDnc.map((row) => row.organization)];
  for (const org of parsed.blocked ? [] : await loadExisting(db, lookup)) existingIndex.add(org);
  for (const target of targets) {
    const match = existingIndex.find(target.org);
    if (match) {
      target.existing = match;
      // Another rep's organization (by its rep or its lead's): a rep's import
      // leaves it as it is, apart from do not call.
      target.otherRep =
        !canEditLead(opts.viewer, match.assignedRepId) || !canEditLead(opts.viewer, match.lead?.assignedRepId ?? null);
      actions.set(target.line, { action: "update", target });
    }
  }

  // 3b. Do not call from skipped rows: onto the same organization in this
  // file, else onto the one already in the CRM.
  const dncOnly: DncOnly[] = [];
  const skippedDoNotCall = new Map<number, NonNullable<ImportPreviewRow["skippedDoNotCall"]>>();
  for (const row of invalid) if (row.lead.doNotCall) skippedDoNotCall.set(row.line, "not_found");
  for (const row of skippedDnc) {
    const inFile = index.find(row.organization)?.target;
    if (inFile) {
      inFile.lead.doNotCall = true;
      skippedDoNotCall.set(row.line, "in_file");
      continue;
    }
    const existing = existingIndex.find(row.organization);
    // An organization whose leads are all deleted has nobody to call.
    if (!existing?.lead) continue;
    skippedDoNotCall.set(row.line, "in_crm");
    const viaTarget = targets.find((t) => t.existing?.id === existing.id);
    if (viaTarget) viaTarget.lead.doNotCall = true;
    else if (!dncOnly.some((d) => d.existing.id === existing.id)) dncOnly.push({ row, existing });
  }

  // Unresolved items already open on those leads, so a re-import doesn't repeat them.
  const openItems = new Set<string>();
  const existingLeadIds = targets.map((t) => t.existing?.lead?.id).filter((id): id is string => Boolean(id));
  for (const part of chunks(existingLeadIds, LOOKUP_CHUNK)) {
    const rows = await db
      .select({ leadId: reviewItems.leadId, reason: reviewItems.reason })
      .from(reviewItems)
      .where(and(inArray(reviewItems.leadId, part), isNull(reviewItems.resolvedAt)));
    for (const r of rows) openItems.add(`${r.leadId}|${r.reason}`);
  }
  const alreadyOpen = (t: Target, reason: ReviewReason) =>
    Boolean(t.existing?.lead && openItems.has(`${t.existing.lead.id}|${reason}`));

  // 4. Reps.
  for (const target of targets) {
    if (target.otherRep) continue;
    target.rep = matchRep(target.repName, opts.team);
    const unassigned = !target.existing || (!target.existing.assignedRepId && !target.existing.lead?.assignedRepId);
    if (target.rep.kind === "unmatched" && unassigned && !alreadyOpen(target, "rep_not_matched")) {
      target.reviews.push({
        reason: "rep_not_matched",
        details: { repName: target.repName, candidates: target.rep.candidates },
        label: repLabel(target.repName, target.rep),
      });
    }
  }

  // 5. Phones. The phone the lead ends up with: the CRM's if it had one, else the file's.
  const finalPhone = (t: Target) => (t.otherRep ? (t.existing?.lead?.phone ?? null) : (t.existing?.lead?.phone ?? t.lead.phone));
  // Another rep's organization keeps its own phone (or none): the file's isn't written.
  const phoneIsNew = (t: Target) => !t.otherRep && Boolean(t.lead.phone) && !t.existing?.lead?.phone;
  const inFile = new Map<string, Target[]>();
  for (const t of targets) {
    const phone = finalPhone(t);
    if (phone) inFile.set(phone, [...(inFile.get(phone) ?? []), t]);
  }
  const newPhones = [...new Set(targets.filter(phoneIsNew).map((t) => t.lead.phone!))];
  const inCrm = new Map<string, { leadId: string; organizationId: string; name: string; doNotCall: boolean }[]>();
  for (const part of chunks(newPhones, LOOKUP_CHUNK)) {
    const rows = await db
      .select({
        phone: leads.phone,
        leadId: leads.id,
        organizationId: organizations.id,
        name: organizations.name,
        doNotCall: leads.doNotCall,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(inArray(leads.phone, part), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
      .orderBy(asc(organizations.name));
    for (const r of rows) inCrm.set(r.phone!, [...(inCrm.get(r.phone!) ?? []), r]);
  }
  // Do not call as it will be once this file is in: the CRM's flag, the
  // file's (it can set the flag, never clear it), and skipped rows' (3b).
  const markedByFile = new Set(dncOnly.map((d) => d.existing.lead!.id));
  const willBeDoNotCall = (t: Target) => Boolean(t.existing?.lead?.doNotCall) || t.lead.doNotCall;
  for (const target of targets) {
    if (target.otherRep) continue;
    const phone = finalPhone(target);
    if (!phone) {
      if (!alreadyOpen(target, "missing_phone")) target.reviews.push(missingPhoneReview(target.invalidPhone));
      continue;
    }
    if (!phoneIsNew(target)) continue;
    // A phone that is also a do-not-call lead's number becomes `dnc_phone`
    // instead (unit 2.3c), which pauses outreach until someone resolves it.
    const others = new Map<string, PhoneSharer>();
    const add = (key: string, name: string, doNotCall: boolean) =>
      others.set(key, { name: others.get(key)?.name ?? name, doNotCall: Boolean(others.get(key)?.doNotCall) || doNotCall });
    for (const t of inFile.get(phone) ?? []) {
      if (t !== target) add(t.existing?.id ?? `line:${t.line}`, t.existing?.name ?? t.org.name, willBeDoNotCall(t));
    }
    for (const r of inCrm.get(phone) ?? []) {
      if (r.organizationId !== target.existing?.id) add(r.organizationId, r.name, r.doNotCall || markedByFile.has(r.leadId));
    }
    const shared = sharedPhoneReview(phone, [...others.values()], { selfDoNotCall: willBeDoNotCall(target) });
    if (shared && !alreadyOpen(target, shared.reason)) target.reviews.push(shared);
  }

  // Counts and reasons.
  const reasonCounts = new Map<string, ImportReasonCount>();
  const bump = (reason: ReviewReason, label: string) => {
    const key = `${reason}|${label.toLowerCase()}`;
    const current = reasonCounts.get(key) ?? { reason, label, count: 0 };
    current.count++;
    reasonCounts.set(key, current);
  };
  for (const t of targets) for (const r of t.reviews) bump(r.reason, r.label);
  for (const row of invalid) for (const e of row.errors) bump("csv_row_invalid", ROW_ERROR_LABELS[e.code]);

  const withReview = targets.filter((t) => t.reviews.length).length;
  const otherReps = targets.filter((t) => t.otherRep);
  const updated = targets.filter((t) => t.existing && !t.otherRep);
  const created = targets.filter((t) => !t.existing);
  // Rows a rep's import gives to someone else: they leave the importer's lists.
  const goesTo = (t: Target) =>
    t.existing ? repToAssign(t, t.existing, t.existing.lead) : t.rep.kind === "matched" ? t.rep.user.id : null;
  const assignedToOthers =
    opts.viewer.role === "admin"
      ? 0
      : [...created, ...updated].filter((t) => {
          const to = goesTo(t);
          return to !== null && to !== opts.viewer.id;
        }).length;
  const counts: ImportCounts = {
    total: parsed.rows.length,
    clean: targets.length - otherReps.length - withReview,
    withReview,
    invalid: invalid.length,
    merged: parsed.rows.length - invalid.length - targets.length,
    created: created.length,
    updated: updated.length,
    unchanged: updated.filter((t) => !hasChanges(t)).length,
    reviewItems: targets.reduce((n, t) => n + t.reviews.length, 0) + invalid.length,
    doNotCallOnly: dncOnly.filter((d) => !d.existing.lead!.doNotCall).length,
    otherReps: otherReps.length,
    otherRepsDoNotCall: otherReps.filter((t) => t.lead.doNotCall && t.existing?.lead && !t.existing.lead.doNotCall).length,
    assignedToOthers,
  };
  return {
    parsed,
    rows: parsed.rows,
    dncOnly,
    skippedDoNotCall,
    actions,
    targets,
    invalid,
    counts,
    reasons: [...reasonCounts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
  };
}

// --- Filling in existing organizations ------------------------------------------

const ORG_FILL_FIELDS = [
  "ein",
  "website",
  "domain",
  "mailingAddress",
  "focusArea",
  "mission",
  "reportedRevenueUsd",
  "taxPeriod",
  "researchNotes",
  "researchSource",
] as const satisfies readonly (keyof ParsedOrganization)[];

const LEAD_FILL_FIELDS = [
  "personName",
  "contactRole",
  "phone",
  "workingEmail",
  "publishedEmailCandidate",
  "permissionEvidence",
  "workTab",
  "nextStep",
  "dueDate",
  "agreedTime",
] as const satisfies readonly (keyof ParsedLead)[];
// Not "importedStatus": it records the Status of the file a lead first came
// from. A later file (or a Download CSV, whose Status is the CRM's own status)
// doesn't change it.

const FIELD_WORDS: Record<string, string> = {
  ein: "EIN",
  website: "website",
  domain: "domain",
  mailingAddress: "address",
  focusArea: "focus area",
  mission: "mission",
  reportedRevenueUsd: "revenue",
  taxPeriod: "tax period",
  researchNotes: "research notes",
  researchSource: "research source",
  personName: "contact name",
  contactRole: "contact role",
  phone: "phone",
  workingEmail: "working email",
  publishedEmailCandidate: "published email",
  emailAllowed: "email allowed",
  permissionEvidence: "permission evidence",
  workTab: "work tab",
  nextStep: "next step",
  dueDate: "due date",
  agreedTime: "agreed time",
};

function orgFill(t: Target, current: typeof organizations.$inferSelect): Partial<typeof organizations.$inferInsert> {
  const set: Record<string, unknown> = {};
  for (const field of ORG_FILL_FIELDS) {
    if (current[field] === null && t.org[field] !== null) set[field] = t.org[field];
  }
  return set as Partial<typeof organizations.$inferInsert>;
}

function leadFill(t: Target, current: typeof leads.$inferSelect): Partial<typeof leads.$inferInsert> {
  const set: Record<string, unknown> = {};
  for (const field of LEAD_FILL_FIELDS) {
    if (current[field] === null && t.lead[field] !== null) set[field] = t.lead[field];
  }
  if (current.emailAllowed === "unknown" && t.lead.emailAllowed !== "unknown") set.emailAllowed = t.lead.emailAllowed;
  if (t.lead.doNotCall && !current.doNotCall) set.doNotCall = true;
  return set as Partial<typeof leads.$inferInsert>;
}

function repToAssign(t: Target, org: { assignedRepId: string | null }, lead: { assignedRepId: string | null } | null) {
  if (t.rep.kind !== "matched" || org.assignedRepId || lead?.assignedRepId) return null;
  return t.rep.user.id;
}

function hasChanges(t: Target): boolean {
  const e = t.existing;
  if (!e) return true;
  if (!e.lead) return true;
  return (
    Object.keys(orgFill(t, e.row)).length > 0 ||
    Object.keys(leadFill(t, e.lead)).length > 0 ||
    repToAssign(t, e, e.lead) !== null
  );
}

// --- Preview --------------------------------------------------------------------

function previewRow(row: ParsedRow, plan: Plan, team: TeamCandidate[], viewer: Viewer): ImportPreviewRow {
  const entry = plan.actions.get(row.line) ?? { action: "skip" as const, target: null };
  const t = entry.target;
  const rep = matchRep(row.repName, team);
  const own = entry.action === "create" || entry.action === "update";
  const otherRep = Boolean(own && t?.otherRep);
  // Reps learn how many other organizations share a phone, never which (as in Review).
  const sharedWith = (details: Record<string, unknown>) =>
    viewer.role === "admin" ? describeOthers(details) : describeCount(details);
  return {
    line: row.line,
    action: entry.action,
    organization: row.organization.name,
    // Another rep's organization isn't named: the importer can't open it.
    matchedName: entry.action === "update" && !otherRep ? t?.existing?.name ?? null : null,
    otherRep,
    mergedIntoLine: entry.action === "merge" ? t?.line ?? null : null,
    ein: row.organization.ein,
    phone: row.lead.phone,
    personName: row.lead.personName,
    repName: rep.kind === "matched" ? displayName(rep.user) : null,
    repCell: row.repName,
    workTab: row.lead.workTab,
    importedStatus: row.lead.importedStatus,
    // The combined flag: a later or skipped row of the same organization may have said do not call.
    doNotCall: own && t ? t.lead.doNotCall : row.lead.doNotCall,
    skippedDoNotCall: plan.skippedDoNotCall.get(row.line) ?? null,
    nextStep: row.lead.nextStep,
    dueDate: row.lead.dueDate,
    agreedTime: row.lead.agreedTime ? row.lead.agreedTime.toISOString() : null,
    reviews:
      own && t
        ? t.reviews.map((r) =>
            r.reason === "duplicate_phone"
              ? `${formatPhone(String(r.details.phone))} is also on ${sharedWith(r.details)}`
              : r.reason === "dnc_phone"
                ? `${formatPhone(String(r.details.phone))} is also on ${sharedWith(r.details)}, including a do-not-call lead: outreach is paused until someone resolves it on Review`
                : r.label,
          )
        : [],
    errors: row.errors.map((e) => e.message),
  };
}

function describeOthers(details: Record<string, unknown>): string {
  const names = (details.organizations as string[] | undefined) ?? [];
  const total = Number(details.otherCount ?? names.length);
  const shown = names.slice(0, 2).join(" and ");
  return total > 2 ? `${shown} and ${total - 2} more` : shown;
}

function describeCount(details: Record<string, unknown>): string {
  const names = (details.organizations as string[] | undefined) ?? [];
  const total = Number(details.otherCount ?? names.length);
  return total === 1 ? "1 other organization" : `${total} other organizations`;
}

/**
 * Reads the file and reports what importing it would do: counts, reasons for
 * review items, the column mapping and the first rows as they'd be stored.
 * Writes nothing.
 */
export async function previewOrganizationImport(input: ImportInput): Promise<ImportPreview> {
  const user = await requireUser();
  const db = await getDb();
  checkSize(input.text);
  const team = await loadTeam(db);
  const plan = await planImport(db, input.text, { team, viewer: user });
  const { mapping, blocked } = plan.parsed;
  return {
    fileName: cleanFileName(input.fileName),
    columns: {
      matched: mapping.matched,
      missingRequired: mapping.missingRequired,
      missingOptional: mapping.missingOptional,
      ignored: mapping.ignored,
    },
    blocked,
    counts: plan.counts,
    reasons: plan.reasons,
    rows: plan.rows.slice(0, PREVIEW_ROW_LIMIT).map((row) => previewRow(row, plan, team, user)),
  };
}

// --- Import ---------------------------------------------------------------------

function importNote(fileName: string, t: Target): string {
  const lines = [t.line, ...t.mergedLines];
  const parts = [`Imported from ${fileName} (${lines.length > 1 ? `rows ${lines.join(", ")}` : `row ${t.line}`}).`];
  if (t.lead.importedStatus) parts.push(`Status in the file: ${t.lead.importedStatus}.`);
  if (t.lead.doNotCall) parts.push("Marked do not call: the file says not to call them.");
  return parts.join(" ");
}

/**
 * Imports the file: creates the batch, new organizations with their leads,
 * fills in existing ones and creates review items, all in one transaction (a
 * failure leaves nothing behind). Refuses a file that can't be imported.
 */
export async function importOrganizations(input: ImportInput): Promise<ImportResult> {
  const user = await requireUser();
  const db = await getDb();
  checkSize(input.text);
  const fileName = cleanFileName(input.fileName);

  const result = await db.transaction(async (tx) => {
    await tx.execute(IMPORT_LOCK);
    const team = await loadTeam(tx);
    const plan = await planImport(tx, input.text, { team, viewer: user });
    if (plan.parsed.blocked) throw new InvalidInputError(plan.parsed.blocked);
    if (plan.targets.length === 0 && plan.counts.doNotCallOnly === 0) {
      throw new InvalidInputError("None of the rows can be imported. Fix the rows listed in the preview and try again.");
    }
    const { created, updated, doNotCallOnly, otherRepsDoNotCall } = plan.counts;
    if (created + updated + doNotCallOnly + otherRepsDoNotCall === 0) {
      throw new InvalidInputError(
        "Every organization in this file already belongs to another rep, so there is nothing for you to import. An admin can import it.",
      );
    }
    return writePlan(tx, user, fileName, plan);
  });

  const { reassigned, ...summary } = result;
  publishLeadsImported({ batchId: summary.batchId, reassigned });
  return summary;
}

async function writePlan(
  tx: Tx,
  user: CurrentUser,
  fileName: string,
  plan: Plan,
): Promise<ImportResult & { reassigned: ReassignedLead[] }> {
  // Existing leads this import gives to a rep, for the live event (who must hide them).
  const reassigned: ReassignedLead[] = [];
  const [batch] = await tx
    .insert(importBatches)
    .values({
      fileName,
      uploadedById: user.id,
      rowCount: plan.counts.total,
      importedCount: plan.counts.created + plan.counts.updated,
      reviewCount: plan.counts.reviewItems,
    })
    .returning({ id: importBatches.id });
  const batchId = batch.id;
  const now = new Date();

  const newOrgs: (typeof organizations.$inferInsert)[] = [];
  const newLeads: (typeof leads.$inferInsert)[] = [];
  const history: (typeof leadStatusHistory.$inferInsert)[] = [];
  const items: (typeof reviewItems.$inferInsert)[] = [];

  const addLead = (t: Target, organizationId: string, repId: string | null) => {
    const leadId = crypto.randomUUID();
    newLeads.push({
      id: leadId,
      organizationId,
      ...t.lead,
      // Every imported lead starts as New (docs/decisions.md); the flag still
      // records "do not call" from the file (done rules 2 and 5).
      status: "new",
      doNotCall: t.lead.doNotCall,
      assignedRepId: repId,
    });
    history.push({
      leadId,
      kind: "status_change",
      fromStatus: null,
      toStatus: "new",
      changedById: user.id,
      source: "import",
      note: importNote(fileName, t),
      // The Do Not Call section reads when and why from this entry (unit 1.7).
      marksDoNotCall: t.lead.doNotCall,
      createdAt: now,
      updatedAt: now,
    });
    return leadId;
  };

  const reviewFor = (t: Target, organizationId: string, leadId: string | null) => {
    for (const r of t.reviews) {
      items.push({
        organizationId,
        leadId,
        reason: r.reason,
        details: { ...r.details, batchId, fileName, line: t.line },
      });
    }
  };

  // Existing organizations: fill in their empty fields, through the same
  // locked, versioned, timelined change as any other edit to a lead.
  for (const t of plan.targets) {
    const e = t.existing;
    if (!e) continue;
    if (t.otherRep) {
      // Another rep's organization: only "do not call" from the file applies
      // (done rules 2 and 5); nothing else of the row is written.
      if (t.lead.doNotCall && e.lead) {
        await applyLeadChangeInTx(
          tx,
          user,
          e.lead.id,
          (current) =>
            current.doNotCall
              ? { set: {}, history: null }
              : {
                  set: { doNotCall: true },
                  history: {
                    kind: "note",
                    fromStatus: current.status,
                    toStatus: current.status,
                    source: "import",
                    note: `Marked do not call from ${fileName} (row ${t.line}): the file says not to call them. Nothing else in the row was used.`,
                  },
                },
          { doNotCallOnly: true },
        );
      }
      continue;
    }
    // Lead before organization, the order every writer locks them in
    // (applyLeadChangeInTx, the organization edit), so none can deadlock.
    if (e.lead) await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, e.lead.id)).for("update");
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, e.id)).for("update").limit(1);
    const repId = repToAssign(t, org, e.lead);
    const orgSet = orgFill(t, org);
    if (Object.keys(orgSet).length) {
      await tx.update(organizations).set({ ...orgSet, updatedAt: now }).where(eq(organizations.id, e.id));
    }
    let leadId = e.lead?.id ?? null;
    if (!leadId) {
      if (repId) await tx.update(organizations).set({ assignedRepId: repId, updatedAt: now }).where(eq(organizations.id, e.id));
      leadId = addLead(t, e.id, repId ?? org.assignedRepId);
    } else {
      const assigned: { to: string | null } = { to: null };
      const outcome = await applyLeadChangeInTx(tx, user, leadId, (current) => {
        const set = leadFill(t, current);
        const assign = repToAssign(t, org, current);
        const filled = Object.keys(set).filter((k) => k !== "doNotCall").map((k) => FIELD_WORDS[k] ?? k);
        if (!filled.length && !set.doNotCall && !assign && !Object.keys(orgSet).length) return { set: {}, history: null };
        const orgWords = Object.keys(orgSet).map((k) => FIELD_WORDS[k] ?? k);
        const said = [
          `Updated from ${fileName} (row ${t.line}).`,
          filled.length || orgWords.length ? `Filled in: ${[...orgWords, ...filled].join(", ")}.` : null,
          set.doNotCall ? "Marked do not call: the file says not to call them." : null,
          assign && t.rep.kind === "matched" ? `Assigned to ${displayName(t.rep.user)}.` : null,
        ].filter(Boolean);
        assigned.to = assign;
        return {
          set: assign ? { ...set, assignedRepId: assign } : set,
          organizationRep: assign ?? undefined,
          history: {
            kind: assign ? "assignment" : "note",
            fromStatus: current.status,
            toStatus: current.status,
            source: "import",
            note: said.join(" "),
          },
        };
      });
      if (outcome.row && assigned.to) {
        reassigned.push({ leadId, assignedRepId: assigned.to, previousAssignedRepId: outcome.previousAssignedRepId });
      }
    }
    reviewFor(t, e.id, leadId);
  }

  // New organizations and their leads.
  for (const t of plan.targets) {
    if (t.existing) continue;
    const organizationId = crypto.randomUUID();
    const repId = t.rep.kind === "matched" ? t.rep.user.id : null;
    newOrgs.push({ id: organizationId, ...t.org, assignedRepId: repId, importBatchId: batchId });
    const leadId = addLead(t, organizationId, repId);
    reviewFor(t, organizationId, leadId);
  }

  // Skipped rows that say do not call, for organizations already in the CRM:
  // the rest of the row isn't imported, but the flag is set (done rules 2 and 5).
  for (const { row, existing } of plan.dncOnly) {
    await applyLeadChangeInTx(tx, user, existing.lead!.id, (current) =>
      current.doNotCall
        ? { set: {}, history: null }
        : {
            set: { doNotCall: true },
            history: {
              kind: "note",
              fromStatus: current.status,
              toStatus: current.status,
              source: "import",
              note: `Marked do not call from ${fileName} (row ${row.line}): the file says not to call them. The rest of the row wasn't imported: ${row.errors.map((e) => e.message).join("; ")}.`,
            },
          },
      // Allowed on any lead, another rep's too: it only protects people.
      { doNotCallOnly: true },
    );
  }

  // Rows that couldn't be read: listed in Review, with what the file said.
  for (const row of plan.invalid) {
    items.push({
      organizationId: null,
      leadId: null,
      reason: "csv_row_invalid",
      details: {
        batchId,
        fileName,
        line: row.line,
        organization: row.organization.name || null,
        errors: row.errors.map((e) => e.message),
        ...(row.lead.doNotCall
          ? { doNotCall: true, doNotCallMarked: plan.skippedDoNotCall.get(row.line) !== "not_found" }
          : {}),
      },
    });
  }

  // Unit 2.4b: a lead this file marked do not call (above, through
  // applyLeadChangeInTx) has already paused the other leads with its phone,
  // perhaps one this file also gives a `dnc_phone` item. One open item per lead.
  const plannedDncPhone = [...new Set(items.filter((i) => i.reason === "dnc_phone" && i.leadId).map((i) => i.leadId!))];
  const alreadyPaused = new Set<string>();
  for (const part of chunks(plannedDncPhone, LOOKUP_CHUNK)) {
    const open = await tx
      .select({ leadId: reviewItems.leadId })
      .from(reviewItems)
      .where(and(inArray(reviewItems.leadId, part), eq(reviewItems.reason, "dnc_phone"), isNull(reviewItems.resolvedAt)));
    for (const o of open) alreadyPaused.add(o.leadId!);
  }
  const toInsert = items.filter((i) => !(i.reason === "dnc_phone" && i.leadId && alreadyPaused.has(i.leadId)));

  for (const part of chunks(newOrgs, CHUNK)) await tx.insert(organizations).values(part);
  for (const part of chunks(newLeads, CHUNK)) await tx.insert(leads).values(part);
  for (const part of chunks(history, CHUNK)) await tx.insert(leadStatusHistory).values(part);
  for (const part of chunks(toInsert, CHUNK)) await tx.insert(reviewItems).values(part);
  if (toInsert.length !== items.length) {
    await tx
      .update(importBatches)
      .set({ reviewCount: plan.counts.reviewItems - (items.length - toInsert.length) })
      .where(eq(importBatches.id, batchId));
  }

  // Unit 2.4b: a new lead the file says not to call pauses the leads already
  // in the CRM with its phone, as marking one does (the file's own rows with
  // that phone have their `dnc_phone` item from the plan already). Open
  // screens pick the pauses up with the `leads.imported` refresh.
  const orgNames = new Map(newOrgs.map((o) => [o.id!, o.name]));
  for (const lead of newLeads) {
    if (!lead.doNotCall || !lead.phone) continue;
    await pauseLeadsSharingPhone(tx, {
      leadId: lead.id!,
      organizationId: lead.organizationId,
      organizationName: orgNames.get(lead.organizationId) ?? "",
      phone: lead.phone,
      markedById: user.id,
      markedByName: displayName(user) ?? "Someone",
      via: "import",
      at: now,
    });
  }
  // Kept on the batch so another server instance can rebuild the live event
  // from the batch id alone (NOTIFY payloads are capped at 8000 bytes; unit 1.10).
  if (reassigned.length) {
    await tx.update(importBatches).set({ reassigned }).where(eq(importBatches.id, batchId));
  }

  // The `dnc_phone` items dropped above (already paused) leave the reasons' counts too.
  const dropped = items.length - toInsert.length;
  const reasons = dropped
    ? plan.reasons
        .map((r) => (r.reason === "dnc_phone" ? { ...r, count: r.count - dropped } : r))
        .filter((r) => r.count > 0)
    : plan.reasons;
  return { batchId, fileName, counts: { ...plan.counts, reviewItems: toInsert.length }, reasons, reassigned };
}

// --- Batches --------------------------------------------------------------------

/**
 * Recent imports for the batch filter on Organizations, plus `includeId` if
 * it's older. Admins get every import; a rep gets only the ones they uploaded
 * themselves (other people's file names and dates aren't theirs to see).
 */
export async function listImportBatches(includeId?: string | null): Promise<ImportBatchOption[]> {
  const user = await requireUser();
  const db = await getDb();
  const columns = {
    id: importBatches.id,
    fileName: importBatches.fileName,
    createdAt: importBatches.createdAt,
    rowCount: importBatches.rowCount,
    importedCount: importBatches.importedCount,
  };
  const mine = user.role === "admin" ? undefined : eq(importBatches.uploadedById, user.id);
  const rows = await db.select(columns).from(importBatches).where(mine).orderBy(desc(importBatches.createdAt)).limit(20);
  if (includeId && isUuid(includeId) && !rows.some((r) => r.id === includeId)) {
    rows.push(
      ...(await db
        .select(columns)
        .from(importBatches)
        .where(and(eq(importBatches.id, includeId), mine))
        .limit(1)),
    );
  }
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
}
