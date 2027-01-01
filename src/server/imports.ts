import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { insertLeads, leadSourceColumns, type SourcedLeadInsert } from "@/db/lead-insert";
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
import { toCsv, type OrganizationCsvColumn } from "@/lib/csv";
import { formatPhone } from "@/lib/phone";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit, auditActorOf, auditDiff } from "./audit";
import { InvalidInputError, NotFoundError } from "./errors";
import { publishLeadsImported, publishNotificationsChanged, type ReassignedLead } from "./events";
import { canEditLead, type Viewer } from "./lead-access";
import { applyLeadChangeInTx, displayName, notifiedBy, type Actor, type AppliedLeadChange, type N8nActor, type Tx } from "./leads";
import { insertReviewItemsInTx, labelActor, notifyLeadsAssignedInTx, personActor, type LeadAssignment } from "./notifications";
import { assignNewLeadsByRulesInTx } from "./lead-rotation";
import { publishTaskChange, type TaskChange } from "./tasks";
import { kickOutreachRemovals, queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import { pauseLeadsSharingPhone } from "./outreach";
import { createPrimaryContactsInTx, phoneHolders } from "./contact-store";
import { missingPhoneReview, sharedPhoneReview, type PhoneSharer, type ReviewPlan } from "./record-checks";
import { webhookLeadsCreatedInTx } from "./webhooks";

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
 *     `pauseLeadsSharingPhone`), and so does a lead that is already do not
 *     call whose empty phone the file fills in (unit 2.4d, inside
 *     `applyLeadChangeInTx`). Then one `leads.imported` event for open
 *     screens.
 *
 * Importing never contacts anyone: no call, text or email is sent.
 */

const CHUNK = 500;
const LOOKUP_CHUNK = 1000;
/** Serialises imports, so two at once can't both create the same organization. */
const IMPORT_LOCK = sql`select pg_advisory_xact_lock(hashtext('properlypr:organization-import'))`;

/**
 * Takes the import lock for the rest of `tx`. N8N's `fill` checks its EIN and
 * domain against other organizations under it, before `importN8nOrganizationInTx`
 * takes it again (a transaction may hold it more than once).
 */
export async function takeImportLock(tx: Tx): Promise<void> {
  await tx.execute(IMPORT_LOCK);
}

type Reader = Database | Tx;

export interface ImportInput {
  fileName: string;
  text: string;
}

/**
 * Who an import is by (unit 2.5): a person uploading a file, or an N8N
 * workflow pushing one organization (src/server/n8n.ts). Both go through the
 * same planning and writing; the origin only decides the author of the rows,
 * how the batch, the timeline notes and the Review items name where they came
 * from, and whose rules the planning applies.
 */
type ImportOrigin =
  | { kind: "file"; user: CurrentUser; fileName: string }
  | { kind: "n8n"; actor: N8nActor; workflowName: string };

/**
 * N8N has no rep and no lists of its own: planning sees every organization,
 * as an admin's import does, so an organization already in the CRM is filled
 * in (empty fields only) whoever it belongs to. N8N's rows carry no rep, no
 * status and no do-not-call (src/server/n8n.ts refuses those fields), so
 * nothing is assigned or marked.
 */
const N8N_VIEWER: Viewer = Object.freeze({ id: "00000000-0000-0000-0000-000000000000", role: "admin" as const });

const actorOf = (origin: ImportOrigin): Actor => (origin.kind === "file" ? origin.user : origin.actor);
/** The person behind the rows, for `changedById` and the batch; N8N has none. */
const personIdOf = (origin: ImportOrigin): string | null => (origin.kind === "file" ? origin.user.id : null);
const authorNameOf = (origin: ImportOrigin): string =>
  origin.kind === "file" ? (displayName(origin.user) ?? "Someone") : origin.actor.label;
/** What the batch row calls the import. */
const batchNameOf = (origin: ImportOrigin): string =>
  origin.kind === "file" ? origin.fileName : `N8N: ${origin.workflowName}`;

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
  opts: {
    team: TeamCandidate[];
    viewer: Viewer;
    /**
     * Unit 2.5 (an N8N `fill`): the organization the row is for, already
     * found by the caller. The row is matched to it alone, not by its keys.
     */
    pinned?: ExistingOrg | null;
  },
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
  for (const org of parsed.blocked || opts.pinned ? [] : await loadExisting(db, lookup)) existingIndex.add(org);
  for (const target of targets) {
    const match = opts.pinned ?? existingIndex.find(target.org);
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
    // Unit 3.10 (several-contacts.md 5 and 6): any contact's phone of a lead in the CRM counts, not only its working phone.
    const pairs = await phoneHolders(db, part);
    const ids = [...new Set(pairs.map((p) => p.leadId))];
    const rows = ids.length
      ? await db
          .select({
            leadId: leads.id,
            organizationId: organizations.id,
            name: organizations.name,
            doNotCall: leads.doNotCall,
          })
          .from(leads)
          .innerJoin(organizations, eq(leads.organizationId, organizations.id))
          .where(and(inArray(leads.id, ids), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
          .orderBy(asc(organizations.name))
      : [];
    const byLead = new Map(rows.map((r) => [r.leadId, r]));
    for (const r of rows) {
      for (const p of pairs) if (p.leadId === r.leadId) inCrm.set(p.phone, [...(inCrm.get(p.phone) ?? []), byLead.get(r.leadId)!]);
    }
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

function importNote(origin: ImportOrigin, t: Target): string {
  if (origin.kind === "n8n") return `Added from an N8N push (workflow "${origin.workflowName}").`;
  const lines = [t.line, ...t.mergedLines];
  const parts = [`Imported from ${origin.fileName} (${lines.length > 1 ? `rows ${lines.join(", ")}` : `row ${t.line}`}).`];
  if (t.lead.importedStatus) parts.push(`Status in the file: ${t.lead.importedStatus}.`);
  if (t.lead.doNotCall) parts.push("Marked do not call: the file says not to call them.");
  return parts.join(" ");
}

/** "Updated from organizations.csv (row 5)." / "Updated by an N8N push (workflow "…")." */
function updatedFrom(origin: ImportOrigin, line: number): string {
  return origin.kind === "n8n"
    ? `Updated by an N8N push (workflow "${origin.workflowName}").`
    : `Updated from ${origin.fileName} (row ${line}).`;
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
    return writePlan(tx, { kind: "file", user, fileName }, plan);
  });

  const { reassigned, written: _written, tasksCancelled, notified, ...summary } = result;
  void _written;
  publishLeadsImported({ batchId: summary.batchId, reassigned });
  // Unit 3.1a (done rule tasks.md 4): leads this file marked do not call had their open outreach tasks cancelled.
  for (const change of tasksCancelled) publishTaskChange(change);
  // Unit 3.2a: reps the file gave a lead, or a Review item on a lead of theirs, count their bell again.
  publishNotificationsChanged(notified);
  // Unit 2.12: leads this file marked do not call or paused leave JustCall and Instantly.
  kickOutreachRemovals();
  return summary;
}

// --- N8N (unit 2.5) ---------------------------------------------------------------

/** One organization's fields from an N8N push, by the import's own column names. */
export type N8nOrganizationRow = Partial<Record<OrganizationCsvColumn, string>>;

/** What `importN8nOrganizationInTx` did to the one organization. */
export interface N8nImportOutcome {
  batchId: string;
  organizationId: string;
  leadId: string | null;
  /** True when a new organization was created; false when one in the CRM was filled in. */
  created: boolean;
  /** The fields written (`ParsedOrganization` / `ParsedLead` keys); on an update, only ones that were empty. */
  filled: string[];
  /** The Review items added, by reason. */
  reviewReasons: ReviewReason[];
  /** The row as the import read it, for the caller's report (unreadable values come back null). */
  parsed: { organization: ParsedOrganization; lead: ParsedLead; invalidPhone: string | null };
  /** Unit 3.2a: reps the push notified (a Review item on a lead of theirs); the caller publishes after its commit. */
  notified: string[];
}

/** An organization (not in Trash) with its first lead, for `pinned`. */
async function loadExistingById(db: Reader, organizationId: string): Promise<ExistingOrg | null> {
  const [o] = await db
    .select()
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
    .limit(1);
  if (!o) return null;
  const [lead] = await db
    .select()
    .from(leads)
    .where(and(eq(leads.organizationId, o.id), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id))
    .limit(1);
  return { id: o.id, name: o.name, ein: o.ein, domain: o.domain, assignedRepId: o.assignedRepId, row: o, lead: lead ?? null };
}

/**
 * Unit 2.5 (done rules n8n.md 3 and 4): one organization from an N8N push, as
 * a one-row CSV through the import's own reading, planning and writing, inside
 * the caller's transaction (src/server/n8n.ts owns it, so the push's log row
 * is written with the work). Behind the import's lock, like a file.
 *
 * - Without `organizationId` (`organization` messages): the CSV row's rules.
 *   A new organization is New with no rep from N8N (unit 3.3: the assignment
 *   rules then give it the next rep in the rotation); one with the same EIN, or the
 *   same name and domain, is filled in (empty fields only). Every check that
 *   makes Review items applies: no or unreadable phone, a phone shared with
 *   other organizations or with a do-not-call lead (which pauses outreach).
 * - With `organizationId` (`fill` messages): the row is for that organization
 *   alone (the caller found it), filled in by the same rules.
 *
 * The batch row is named "N8N: workflow name" and carries the key's id, so it
 * is never taken for a file upload; the timeline rows are by "N8N (workflow
 * name)" and the Review items say "Added by N8N (workflow name)". The caller
 * publishes after its commit (`publishLeadsImported`).
 */
export async function importN8nOrganizationInTx(
  tx: Tx,
  actor: N8nActor,
  workflowName: string,
  row: N8nOrganizationRow,
  { organizationId = null }: { organizationId?: string | null } = {},
): Promise<N8nImportOutcome | null> {
  await tx.execute(IMPORT_LOCK);
  const pinned = organizationId ? await loadExistingById(tx, organizationId) : null;
  if (organizationId && !pinned) return null;
  const columns = Object.keys(row).filter((c) => c !== "Organization") as OrganizationCsvColumn[];
  const header: OrganizationCsvColumn[] = ["Organization", ...columns];
  const text = toCsv(header, [[pinned ? pinned.name : (row.Organization ?? ""), ...columns.map((c) => row[c] ?? "")]]);
  const plan = await planImport(tx, text, { team: [], viewer: N8N_VIEWER, pinned });
  if (plan.parsed.blocked) throw new InvalidInputError(plan.parsed.blocked);
  const target = plan.targets[0];
  if (!target) {
    throw new InvalidInputError(plan.invalid[0]?.errors.map((e) => e.message).join("; ") || "Nothing in the message can be used.");
  }
  // The organization is outside Trash but its lead isn't: a file would give
  // it a new lead, but N8N only adds information (done rule n8n.md 2), so it
  // doesn't bring back what a person put in Trash.
  if (target.existing && !target.existing.lead) {
    throw new NotFoundError("That organization's lead is in Trash. Restore it in the CRM first. Nothing was saved.");
  }
  const origin: ImportOrigin = { kind: "n8n", actor, workflowName };
  const result = await writePlan(tx, origin, plan);
  const written = result.written[0];
  const parsedRow = plan.rows[0];
  return {
    batchId: result.batchId,
    organizationId: written.organizationId,
    leadId: written.leadId,
    created: written.created,
    filled: written.filled,
    reviewReasons: written.reviewReasons,
    parsed: { organization: parsedRow.organization, lead: parsedRow.lead, invalidPhone: parsedRow.invalidPhone },
    notified: result.notified,
  };
}

/** What `writePlan` did to each organization the plan named. */
interface WrittenTarget {
  organizationId: string;
  leadId: string | null;
  created: boolean;
  filled: string[];
  reviewReasons: ReviewReason[];
}

async function writePlan(
  tx: Tx,
  origin: ImportOrigin,
  plan: Plan,
): Promise<
  ImportResult & { reassigned: ReassignedLead[]; written: WrittenTarget[]; tasksCancelled: TaskChange[]; notified: string[] }
> {
  const fileName = batchNameOf(origin);
  const actor = actorOf(origin);
  const personId = personIdOf(origin);
  // Existing leads this import gives to a rep, for the live event (who must hide them).
  const reassigned: ReassignedLead[] = [];
  // Unit 3.1a: existing leads this file marked do not call whose open outreach tasks were cancelled.
  const tasksCancelled: TaskChange[] = [];
  // Unit 3.2a (done rules notifications.md 1 and 3): everyone this import gave a notification, told after the commit.
  const notified: string[] = [];
  const noteCancelled = (leadId: string, outcome: AppliedLeadChange, rep: string | null) => {
    if (outcome.tasksCancelled) tasksCancelled.push({ leadId, leadAssignedRepId: rep, ownerIds: outcome.tasksCancelled.ownerIds });
    // Unit 6.1: tasks the workflow rules made for this change (published with the cancelled ones, after the commit).
    if (outcome.workflowTaskOwnerIds?.length) tasksCancelled.push({ leadId, leadAssignedRepId: rep, ownerIds: outcome.workflowTaskOwnerIds });
    notified.push(...notifiedBy(outcome));
  };
  const written: WrittenTarget[] = [];
  const [batch] = await tx
    .insert(importBatches)
    .values({
      fileName,
      uploadedById: personId,
      n8nKeyId: origin.kind === "n8n" ? origin.actor.keyId : null,
      rowCount: plan.counts.total,
      importedCount: plan.counts.created + plan.counts.updated,
      reviewCount: plan.counts.reviewItems,
    })
    .returning({ id: importBatches.id });
  const batchId = batch.id;
  const now = new Date();

  const newOrgs: (typeof organizations.$inferInsert)[] = [];
  const newLeads: SourcedLeadInsert[] = [];
  // Unit 4.3b (done rule lead-source.md 1): every lead this import creates came from the file (csv, with its
  // name, set by the person who uploaded it) or from the N8N workflow (n8n, with the workflow's name).
  const sourceOfNew =
    origin.kind === "n8n" ? leadSourceColumns("n8n", origin.workflowName, null) : leadSourceColumns("csv", origin.fileName, origin.user.id);
  const history: (typeof leadStatusHistory.$inferInsert)[] = [];
  const items: (typeof reviewItems.$inferInsert)[] = [];

  // Unit 3.2a (rule 1(a)): new leads the file gives a rep, notified once the leads exist.
  const newAssignments: LeadAssignment[] = [];
  // Unit 3.3 (done rule lead-assignment.md 1): new leads that arrive with no rep and whose "Assigned
  // rep" is empty (N8N's rows never have one), for the assignment rules. A name that matched nobody
  // stays unassigned with its "rep not matched" Review item: someone meant a person.
  const newUnassigned: string[] = [];
  const addLead = (t: Target, organizationId: string, repId: string | null, { assigned = false }: { assigned?: boolean } = {}) => {
    const leadId = crypto.randomUUID();
    if (assigned && repId) newAssignments.push({ leadId, repId, previousRepId: null });
    if (!repId && t.rep.kind === "none") newUnassigned.push(leadId);
    newLeads.push({
      id: leadId,
      organizationId,
      ...t.lead,
      // Every imported lead starts as New (docs/decisions.md); the flag still
      // records "do not call" from the file (done rules 2 and 5).
      status: "new",
      doNotCall: t.lead.doNotCall,
      assignedRepId: repId,
      ...sourceOfNew,
    });
    history.push({
      leadId,
      kind: "status_change",
      fromStatus: null,
      toStatus: "new",
      changedById: personId,
      source: origin.kind === "n8n" ? "n8n" : "import",
      actorLabel: origin.kind === "n8n" ? origin.actor.label : null,
      note: importNote(origin, t),
      // The Do Not Call section reads when and why from this entry (unit 1.7).
      marksDoNotCall: t.lead.doNotCall,
      createdAt: now,
      updatedAt: now,
    });
    return leadId;
  };

  // Where a Review item came from: the file and its row, or (unit 2.5) the
  // N8N workflow, which Review shows as "Added by N8N (workflow name)".
  const source =
    origin.kind === "n8n"
      ? {
          batchId,
          addedBy: "n8n",
          addedByName: origin.actor.label,
          n8nKeyId: origin.actor.keyId,
          addedAt: now.toISOString(),
        }
      : null;
  const reviewFor = (t: Target, organizationId: string, leadId: string | null, created: boolean, filled: string[]) => {
    for (const r of t.reviews) {
      items.push({
        organizationId,
        leadId,
        reason: r.reason,
        details: { ...r.details, ...(source ?? { batchId, fileName, line: t.line }) },
      });
    }
    written.push({ organizationId, leadId, created, filled, reviewReasons: t.reviews.map((r) => r.reason) });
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
        const outcome = await applyLeadChangeInTx(
          tx,
          actor,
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
        noteCancelled(e.lead.id, outcome, outcome.previousAssignedRepId);
      }
      continue;
    }
    // Lead before organization, the order every writer locks them in
    // (applyLeadChangeInTx, the organization edit), so none can deadlock.
    if (e.lead) await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, e.lead.id)).for("update");
    // FOR NO KEY UPDATE (unit 3.4a): see editOrganizationInTx; an N8N fill runs duplicate detection under it.
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, e.id)).for("no key update").limit(1);
    const repId = repToAssign(t, org, e.lead);
    const orgSet = orgFill(t, org);
    if (Object.keys(orgSet).length) {
      await tx.update(organizations).set({ ...orgSet, updatedAt: now }).where(eq(organizations.id, e.id));
      // Unit 6.3: the organization's own fields this file filled in (the lead's go with its change).
      const changes = auditDiff(org as unknown as Record<string, unknown>, orgSet as Record<string, unknown>);
      if (changes) {
        await audit(tx, {
          actor: auditActorOf(actor),
          action: "organization.edited",
          target: { type: "organization", id: e.id, label: org.name },
          ...changes,
          details: { importBatchId: batchId, line: t.line },
        });
      }
    }
    let leadId = e.lead?.id ?? null;
    const filledKeys: string[] = Object.keys(orgSet);
    if (!leadId) {
      if (repId) await tx.update(organizations).set({ assignedRepId: repId, updatedAt: now }).where(eq(organizations.id, e.id));
      // A new lead under an organization that already had a rep is theirs already: only the file's rep is "assigned".
      leadId = addLead(t, e.id, repId ?? org.assignedRepId, { assigned: Boolean(repId) });
      filledKeys.push(
        ...Object.keys(t.lead).filter((k) => t.lead[k as keyof ParsedLead] !== null && k !== "doNotCall" && k !== "emailAllowed"),
      );
    } else {
      const assigned: { to: string | null } = { to: null };
      const outcome = await applyLeadChangeInTx(tx, actor, leadId, (current) => {
        const set = leadFill(t, current);
        const assign = repToAssign(t, org, current);
        const filled = Object.keys(set).filter((k) => k !== "doNotCall").map((k) => FIELD_WORDS[k] ?? k);
        filledKeys.push(...Object.keys(set).filter((k) => k !== "doNotCall"));
        if (!filled.length && !set.doNotCall && !assign && !Object.keys(orgSet).length) return { set: {}, history: null };
        const orgWords = Object.keys(orgSet).map((k) => FIELD_WORDS[k] ?? k);
        const said = [
          updatedFrom(origin, t.line),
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
      noteCancelled(leadId, outcome, assigned.to ?? outcome.previousAssignedRepId);
    }
    reviewFor(t, e.id, leadId, false, filledKeys);
  }

  // New organizations and their leads.
  for (const t of plan.targets) {
    if (t.existing) continue;
    const organizationId = crypto.randomUUID();
    const repId = t.rep.kind === "matched" ? t.rep.user.id : null;
    newOrgs.push({ id: organizationId, ...t.org, assignedRepId: repId, importBatchId: batchId });
    const leadId = addLead(t, organizationId, repId, { assigned: true });
    const filled = [
      ...Object.keys(t.org).filter((k) => t.org[k as keyof ParsedOrganization] !== null),
      ...Object.keys(t.lead).filter((k) => t.lead[k as keyof ParsedLead] !== null && k !== "doNotCall" && k !== "emailAllowed"),
    ];
    reviewFor(t, organizationId, leadId, true, filled);
  }

  // Skipped rows that say do not call, for organizations already in the CRM:
  // the rest of the row isn't imported, but the flag is set (done rules 2 and 5).
  for (const { row, existing } of plan.dncOnly) {
    const outcome = await applyLeadChangeInTx(tx, actor, existing.lead!.id, (current) =>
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
    noteCancelled(existing.lead!.id, outcome, outcome.previousAssignedRepId);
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
  // perhaps one this file also gives a `dnc_phone` item; so has a do-not-call
  // lead whose empty phone this file filled in (unit 2.4d). One open item per lead.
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
  for (const part of chunks(newLeads, CHUNK)) await insertLeads(tx, part);
  // Unit 3.10 (done rule several-contacts.md 5): each new lead's one contact, the primary, from its person.
  for (const part of chunks(newLeads.map((l) => l.id!), CHUNK)) await createPrimaryContactsInTx(tx, part, personId);
  for (const part of chunks(history, CHUNK)) await tx.insert(leadStatusHistory).values(part);
  // Unit 6.3 (done rule platform.md 7): one row per organization and lead this file added, and one for
  // the file itself, all with the batch's id as the request.
  const importAuditActor = auditActorOf(actor);
  const newOrgName = new Map(newOrgs.map((o) => [o.id!, o.name]));
  await audit(tx, [
    ...newOrgs.map((o) => ({
      actor: importAuditActor,
      action: "organization.created" as const,
      target: { type: "organization" as const, id: o.id!, label: o.name },
      after: { ...o, id: undefined, importBatchId: undefined },
      details: { importBatchId: batchId },
      requestId: batchId,
    })),
    ...newLeads.map((l) => ({
      actor: importAuditActor,
      action: "lead.created" as const,
      target: { type: "lead" as const, id: l.id!, label: newOrgName.get(l.organizationId) ?? "" },
      after: { ...l, id: undefined, organizationId: undefined },
      details: { organizationId: l.organizationId, importBatchId: batchId },
      requestId: batchId,
    })),
    {
      actor: importAuditActor,
      // An N8N push that adds organizations runs the same plan; its row says so (no file was involved).
      action: origin.kind === "n8n" ? ("import.n8n" as const) : ("import.csv" as const),
      target: { type: "import", id: batchId, label: fileName },
      details: { ...plan.counts, organizationsAdded: newOrgs.length, leadsAdded: newLeads.length },
      requestId: batchId,
    },
  ]);
  // Unit 3.2a (done rule notifications.md 1(a)): a rep the file gives a new lead is told, unless they imported it themselves.
  notified.push(...(await notifyLeadsAssignedInTx(tx, newAssignments, personId)));
  // Unit 3.2a (rule 1(b)): each item on a lead that has a rep tells that rep.
  const reviewActor = origin.kind === "n8n" ? labelActor(origin.actor.label) : personActor(personId);
  for (const part of chunks(toInsert, CHUNK)) notified.push(...(await insertReviewItemsInTx(tx, part, reviewActor)).notified);
  // Unit 2.12: a lead already in the CRM that this file pauses (its phone is a
  // do-not-call lead's number) leaves JustCall and its Instantly campaigns.
  const pausedExisting = toInsert.filter((i) => i.reason === "dnc_phone" && i.leadId).map((i) => i.leadId!);
  for (const part of chunks(pausedExisting, LOOKUP_CHUNK)) await queueOutreachRemovalsInTx(tx, part, "paused");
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
    const paused = await pauseLeadsSharingPhone(tx, {
      leadId: lead.id!,
      organizationId: lead.organizationId,
      organizationName: orgNames.get(lead.organizationId) ?? "",
      phone: lead.phone,
      markedById: personId,
      markedByName: authorNameOf(origin),
      via: "import",
      at: now,
    });
    // Unit 3.2a: the paused leads' reps were told of their Review items.
    for (const p of paused) notified.push(...(p.notified ?? []));
  }
  // Unit 3.3 (done rule lead-assignment.md 1): every new lead that arrived with no rep (an empty
  // "Assigned rep", an N8N push) gets one from the rules, last, once its Review items (a paused lead
  // stays unassigned) exist. A rep the file names is kept: those leads aren't in the list. The
  // `leads.imported` refresh shows them with their rep; the reps given one are notified.
  const byRules = await assignNewLeadsByRulesInTx(tx, newUnassigned, actor, { after: now });
  notified.push(...byRules.notified);
  // Unit 6.2 (done rule platform.md 6): one `lead.created` per new lead, after the rules gave it a rep.
  await webhookLeadsCreatedInTx(
    tx,
    newLeads.map((l) => l.id!),
  );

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
  // Each organization's items as they were stored (an item dropped above isn't one).
  for (const w of written) {
    if (w.leadId && alreadyPaused.has(w.leadId)) w.reviewReasons = w.reviewReasons.filter((r) => r !== "dnc_phone");
  }
  return {
    batchId,
    fileName,
    counts: { ...plan.counts, reviewItems: toInsert.length },
    assignedByRules: byRules.assigned.length,
    reasons,
    reassigned,
    written,
    tasksCancelled,
    notified: [...new Set(notified)],
  };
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
  // N8N pushes (unit 2.5) are one-organization batches; listing them would
  // push the files people uploaded out of the 20. A link to one still works.
  const rows = await db
    .select(columns)
    .from(importBatches)
    .where(and(mine, isNull(importBatches.n8nKeyId)))
    .orderBy(desc(importBatches.createdAt))
    .limit(20);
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
