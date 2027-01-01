import { and, asc, count, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { importBatches, leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { isUuid, PAGE_SIZE } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { FROM_CALL_DETAIL, parseHandAddSource, type HandAddSourceInput } from "@/lib/lead-source";
import { domainKey, nameKey } from "@/lib/org-import";
import {
  describeFields,
  ORGANIZATION_FIELD_NAMES,
  parseNewOrganization,
  parseOrganizationEdit,
  type OrganizationField,
  type OrganizationRecord,
  type ParsedValue,
} from "@/lib/organization-record";
import type { CreateOrganizationBrowserResult, CreateOrganizationResult, DuplicateMatch, DuplicateReason } from "@/lib/record-sections";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit, auditDiff } from "./audit";
import { assertCallCanBeSortedOut, attachCallToNewLeadInTx, publishAttachedCall } from "./call-review";
import { promotedEmailNote } from "@/lib/promote-email";
import { AddressUnsubscribedError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { checkForDuplicates } from "./duplicates";
import { canAssignReps, canEditOrganization, canViewLead } from "./lead-access";
import { mentionAccess } from "./comment-reads";
import {
  addNotified,
  applyLeadChangeInTx,
  displayName,
  loadLeadDetail,
  publishAppliedChange,
  type AppliedLeadChange,
  type Tx,
} from "./leads";
import { insertReviewItemsInTx, notifyLeadsAssignedInTx, personActor } from "./notifications";
import { assignNewLeadsByRulesInTx, rulesActorFor } from "./lead-rotation";
import { doNotCallLeadsWithPhone, emailKey, hasOpenDncPhoneItem, unsubscribedAddresses } from "./outreach";
import { queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import { missingPhoneReview, sharedPhoneReview, type ReviewPlan } from "./record-checks";
import { reviewItemsForOrganization } from "./review";
import { canRestoreOrganization } from "./trash";
import { webhookLeadsCreatedInTx } from "./webhooks";

/**
 * Organizations as such (one row per organization, whatever number of leads
 * it has). The workspace lists are lead-centred (src/server/leads.ts) because
 * there is one lead per organization today; these functions serve the
 * organization record and organization-level lists.
 *
 * Same rules as leads: `requireUser()` first; reps see organizations assigned
 * to them plus unassigned ones; deleted ones are never returned.
 */

export interface OrganizationListItem {
  id: string;
  name: string;
  industry: string | null;
  assignedRepId: string | null;
  assignedRepName: string | null;
  leadCount: number;
  /** Status of the organization's first lead, if any. */
  primaryLeadId: string | null;
  primaryStatus: LeadStatus | null;
}

export interface OrganizationQuery {
  q?: string;
  /** User ids or "unassigned". */
  reps?: string[];
  page?: number;
}

function visibleTo(user: CurrentUser): SQL {
  const conditions: (SQL | undefined)[] = [isNull(organizations.deletedAt)];
  if (user.role !== "admin") {
    conditions.push(or(isNull(organizations.assignedRepId), eq(organizations.assignedRepId, user.id)));
  }
  return and(...conditions)!;
}

export async function listOrganizations(
  query: OrganizationQuery = {},
): Promise<{ rows: OrganizationListItem[]; total: number; page: number }> {
  const user = await requireUser();
  const db = await getDb();
  const conditions: (SQL | undefined)[] = [visibleTo(user)];
  if (query.q?.trim()) {
    conditions.push(ilike(organizations.name, `%${query.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
  }
  if (query.reps?.length) {
    const ids = query.reps.filter(isUuid);
    conditions.push(
      or(
        ids.length ? inArray(organizations.assignedRepId, ids) : undefined,
        query.reps.includes("unassigned") ? isNull(organizations.assignedRepId) : undefined,
      ),
    );
  }
  const where = and(...conditions);
  const [{ total }] = await db.select({ total: count() }).from(organizations).where(where);
  const page = Math.max(1, Math.min(query.page ?? 1, Math.max(1, Math.ceil(total / PAGE_SIZE))));

  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      industry: organizations.industry,
      assignedRepId: organizations.assignedRepId,
      repName: users.name,
      repEmail: users.email,
      leadCount: sql<number>`(select count(*)::int from ${leads} where ${leads.organizationId} = ${organizations.id} and ${leads.deletedAt} is null)`,
      primaryLeadId: sql<string | null>`(select ${leads.id} from ${leads} where ${leads.organizationId} = ${organizations.id} and ${leads.deletedAt} is null order by ${leads.createdAt}, ${leads.id} limit 1)`,
      primaryStatus: sql<LeadStatus | null>`(select ${leads.status} from ${leads} where ${leads.organizationId} = ${organizations.id} and ${leads.deletedAt} is null order by ${leads.createdAt}, ${leads.id} limit 1)`,
    })
    .from(organizations)
    .leftJoin(users, eq(organizations.assignedRepId, users.id))
    .where(where)
    .orderBy(asc(organizations.name), asc(organizations.id))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);

  return {
    rows: rows.map((r) => ({
      id: r.id,
      name: r.name,
      industry: r.industry,
      assignedRepId: r.assignedRepId,
      assignedRepName: r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null,
      leadCount: Number(r.leadCount),
      primaryLeadId: r.primaryLeadId,
      primaryStatus: r.primaryStatus,
    })),
    total,
    page,
  };
}

// --- The organization record (unit 1.5) -------------------------------------------

const NOT_FOUND = "That organization no longer exists or isn't yours to see.";

/**
 * Everything the organization page shows: its details, its first lead with
 * the timeline (through the same `loadLeadDetail` as the slide-over), the
 * open review items the viewer may see, the import it came from (admins) and
 * whether the viewer may edit it.
 *
 * Visibility is the leads' rule: admins see every organization; a rep sees
 * one assigned to them or to nobody, and not one whose lead belongs to another
 * rep. Anything else, or an id that doesn't exist, is `NotFoundError`, the
 * same answer, so a rep can't tell another rep's organization from none.
 *
 * A deleted organization the viewer could otherwise see comes back as
 * `{ state: "trash" }` with its name, who deleted it and whether this person
 * may restore it: the page says it is in Trash and offers no editing.
 */
export async function getOrganizationRecord(organizationId: string): Promise<OrganizationRecord> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(organizationId)) throw new NotFoundError(NOT_FOUND);
  const [row] = await db
    .select({ organization: organizations, repName: users.name, repEmail: users.email })
    .from(organizations)
    .leftJoin(users, eq(organizations.assignedRepId, users.id))
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!row) throw new NotFoundError(NOT_FOUND);
  const org = row.organization;

  const [first] = await db
    .select({ id: leads.id, assignedRepId: leads.assignedRepId })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id))
    .limit(1);
  // The lead's rep is the one that counts for a rep (they are kept in step).
  const sees = canViewLead(user, org.assignedRepId) && (!first || canViewLead(user, first.assignedRepId));
  // Unit 3.5 (comments.md rule 4): or a live comment on its lead mentions them
  // (`mentionAccess` is null for a lead or organization in Trash): the record
  // opens read-only, through `loadLeadDetail`'s same check.
  // Only when the lead itself is hidden from them, so `loadLeadDetail` takes the same read-only path (all
  // `can…` false); an organization and lead whose reps differ keeps the old answer, not found.
  const viaMention =
    !sees && first && !org.deletedAt && !canViewLead(user, first.assignedRepId) ? await mentionAccess(db, user, first.id) : null;
  if (!sees && !viaMention) throw new NotFoundError(NOT_FOUND);

  if (org.deletedAt) {
    const [deleter] = org.deletedById
      ? await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, org.deletedById)).limit(1)
      : [];
    return {
      state: "trash",
      id: org.id,
      name: org.name,
      deletedAt: org.deletedAt.toISOString(),
      deletedByName: deleter ? displayName(deleter) : null,
      canRestore: canRestoreOrganization(user, org),
    };
  }

  const [lead, reviewItems, importBatch] = await Promise.all([
    first ? loadLeadDetail(db, user, first.id) : Promise.resolve(null),
    reviewItemsForOrganization(db, user, organizationId),
    // Where it came from: admins see every import; a rep sees only the ones
    // they uploaded themselves (the batch filter's rule, src/server/imports.ts).
    org.importBatchId
      ? db
          .select({
            id: importBatches.id,
            fileName: importBatches.fileName,
            createdAt: importBatches.createdAt,
            uploadedById: importBatches.uploadedById,
          })
          .from(importBatches)
          .where(eq(importBatches.id, org.importBatchId))
          .limit(1)
          .then(([b]) =>
            b && (user.role === "admin" || b.uploadedById === user.id)
              ? { id: b.id, fileName: b.fileName, createdAt: b.createdAt.toISOString() }
              : null,
          )
      : Promise.resolve(null),
  ]);

  return {
    state: "ready",
    organization: {
      id: org.id,
      name: org.name,
      industry: org.industry,
      ein: org.ein,
      website: org.website,
      domain: org.domain,
      mailingAddress: org.mailingAddress,
      focusArea: org.focusArea,
      mission: org.mission,
      reportedRevenueUsd: org.reportedRevenueUsd,
      taxPeriod: org.taxPeriod,
      researchNotes: org.researchNotes,
      researchSource: org.researchSource,
      assignedRepId: org.assignedRepId,
      assignedRepName: row.repEmail ? displayName({ name: row.repName, email: row.repEmail }) : null,
      createdAt: org.createdAt.toISOString(),
    },
    lead,
    reviewItems,
    importBatch,
    canEdit: !viaMention && canEditOrganization(user, first ? first.assignedRepId : org.assignedRepId),
  };
}

/**
 * Saves an edit of an organization's details and its contact (the fields
 * from the 24-column CSV; see ORGANIZATION_FIELDS). `changes` holds only the
 * fields the person changed, as text, so two people editing different fields
 * don't overwrite each other.
 *
 * Who: admins, and reps on their own and unassigned organizations
 * (`canEditOrganization`, widened in unit 1.6). A rep who can't see the
 * organization gets `NotFoundError`. A deleted organization can't be edited.
 *
 * One transaction locks the lead and the organization, writes both, bumps the
 * lead's version and adds an "edit" entry to the timeline naming the fields;
 * after the commit the change is published, so open screens update live.
 * Editing contact details never contacts anyone, so it is allowed on a
 * do-not-call lead, and it can't clear the do-not-call flag. A new phone that
 * is a do-not-call lead's number adds a `dnc_phone` Review item (unit 2.3c),
 * which pauses outreach to this lead until it is resolved. The other way
 * round, a new phone on a lead that is do not call pauses every other lead
 * with that number (unit 2.4d, inside `applyLeadChangeInTx`); those come back
 * in `applied.paused` and `publishAppliedChange` tells their open screens.
 */
export async function updateOrganizationDetails(
  organizationId: string,
  changes: Partial<Record<OrganizationField, string>>,
): Promise<{ changed: OrganizationField[]; lead: LeadSummary | null }> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(organizationId)) throw new NotFoundError(NOT_FOUND);
  const parsed = parseOrganizationEdit(changes);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);

  const outcome = await db.transaction((tx) => editOrganizationInTx(tx, user, organizationId, async () => parsed));
  if (!outcome.leadId || !outcome.applied) {
    return { changed: outcome.changed, lead: null };
  }
  const result = await publishAppliedChange(db, user, outcome.leadId, outcome.applied);
  return { changed: outcome.changed, lead: result.lead };
}

/** What an edit sets, read and checked: `parseOrganizationEdit`'s result, and the timeline note if not the usual one. */
interface EditPlan {
  organization: Partial<Record<OrganizationField, ParsedValue>>;
  lead: Partial<Record<OrganizationField, ParsedValue>>;
  /** Replaces "Edited working email." on the timeline. */
  note?: string;
}

/**
 * The body of every edit of an organization's details (`updateOrganizationDetails`
 * and "Use as working email", `promoteEmailCandidate`), inside the
 * caller's transaction: locks the lead and the organization, checks the
 * person may see and edit them and that they aren't in Trash, then asks
 * `plan` what to set (with the locked rows, so it can check them), writes
 * what differs through `applyLeadChangeInTx` (one "edit" timeline row; unit
 * 2.4d's phone rule runs there) and runs unit 2.3c's do-not-call phone check.
 * Publishing is the caller's, after the commit.
 */
async function editOrganizationInTx(
  tx: Tx,
  user: CurrentUser,
  organizationId: string,
  plan: (lead: typeof leads.$inferSelect | null, org: typeof organizations.$inferSelect) => Promise<EditPlan>,
): Promise<{ changed: OrganizationField[]; leadId: string | null; applied: AppliedLeadChange | null }> {
  // Lead first, then organization: the same order as every other writer
  // (applyLeadChangeInTx, the CSV import), so two of them can't deadlock.
  const [lead] = await tx
    .select()
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id))
    .for("update")
    .limit(1);
  // FOR NO KEY UPDATE (unit 3.4a): still one edit at a time, but it doesn't block the key-share lock a
  // Review item's foreign key takes on this row when another organization's save pairs with it, so two
  // saves that match each other can't deadlock (src/server/duplicates.ts).
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("no key update").limit(1);
  if (!org || !canViewLead(user, org.assignedRepId)) throw new NotFoundError(NOT_FOUND);
  if (lead && !canViewLead(user, lead.assignedRepId)) throw new NotFoundError(NOT_FOUND);
  if (org.deletedAt) throw new InvalidInputError("This organization is in Trash, so it can't be edited.");
  if (!canEditOrganization(user, lead ? lead.assignedRepId : org.assignedRepId)) {
    throw new ForbiddenError("This organization is assigned to another rep. Only they or an admin can edit it.");
  }
  const parsed = await plan(lead ?? null, org);

  // Only what really differs from what is stored now.
  const orgSet: Record<string, ParsedValue> = {};
  for (const [field, value] of Object.entries(parsed.organization)) {
    if ((org as Record<string, unknown>)[field] !== value) orgSet[field] = value as ParsedValue;
  }
  const leadSet: Record<string, ParsedValue> = {};
  if (Object.keys(parsed.lead).length && !lead) {
    throw new InvalidInputError("This organization has no lead, so there is no contact to edit.");
  }
  for (const [field, value] of Object.entries(parsed.lead)) {
    if ((lead as Record<string, unknown>)[field] !== value) leadSet[field] = value as ParsedValue;
  }
  // In the form's order, so the timeline reads the way the page does.
  const changed = ORGANIZATION_FIELD_NAMES.filter((f) => f in orgSet || f in leadSet);
  if (!changed.length) return { changed, leadId: lead?.id ?? null, applied: null };

  if (Object.keys(orgSet).length) {
    await tx
      .update(organizations)
      .set({ ...(orgSet as Partial<typeof organizations.$inferInsert>), updatedAt: new Date() })
      .where(eq(organizations.id, organizationId));
    // Unit 6.3: the organization's own fields that changed (the lead's go with its change below).
    const changes = auditDiff(org as unknown as Record<string, unknown>, orgSet);
    if (changes) {
      await audit(tx, {
        actor: user,
        action: "organization.edited",
        target: { type: "organization", id: organizationId, label: typeof orgSet.name === "string" ? orgSet.name : org.name },
        before: changes.before,
        after: changes.after,
        details: lead ? { leadId: lead.id } : null,
      });
    }
  }
  if (!lead) {
    // Unit 3.4a (duplicates.md 1): every hand save is compared with the other organizations.
    await checkForDuplicates(tx, organizationId, user);
    return { changed, leadId: null, applied: null };
  }
  const applied = await applyLeadChangeInTx(tx, user, lead.id, (current) => ({
    set: leadSet as Partial<typeof leads.$inferInsert>,
    history: {
      kind: "edit",
      fromStatus: current.status,
      toStatus: current.status,
      source: "manual",
      note: parsed.note ?? `Edited ${describeFields(changed)}.`,
    },
  }));
  // Unit 2.3c: a new phone that is a do-not-call lead's number puts the lead
  // on Review, and outreach to it is refused until that is resolved.
  if (typeof leadSet.phone === "string" && !lead.doNotCall) {
    const { removals, notified } = await reviewDoNotCallPhone(tx, user, organizationId, lead.id, leadSet.phone);
    // Unit 2.12: paused, so it leaves JustCall and its Instantly campaigns (after the response).
    if (removals) applied.removals = (applied.removals ?? 0) + removals;
    // Unit 3.2a: the lead's rep is told of its Review item (published with the change).
    addNotified(applied, notified);
  }
  // Unit 3.4a (duplicates.md 1): every hand save is compared with the other organizations.
  addNotified(applied, (await checkForDuplicates(tx, organizationId, user)).notified);
  return { changed, leadId: lead.id, applied };
}

/**
 * "Use as working email" (unit 2.13; done rule phase2-followups.md 8): copies
 * the lead's published email candidate into its working email, so the CRM
 * can email it. The same path as Edit (`editOrganizationInTx`): the same
 * permission (`canEditLead`, admins and reps on their own and unassigned
 * leads), Trash, locks, the address read with Edit's rules
 * (`parseOrganizationEdit`), every check Edit runs, one "edit" timeline row
 * ("Working email set from the published candidate: …", shown as "… by
 * <person>"), and `lead.changed` after the commit. The candidate stays as it is.
 *
 * Refused, with nothing written:
 *  - the lead has a working email already (someone set one meanwhile);
 *  - it has no published email candidate, or not the one the person
 *    confirmed (`expected`: it changed since the page showed it);
 *  - the candidate isn't an email address by Edit's rules;
 *  - the address unsubscribed: a lead with it (this one or another, in Trash
 *    or not) is marked do not email, or Instantly reported an unsubscribe for
 *    it (`unsubscribedAddresses`, unit 2.8); the CRM would refuse to send to
 *    it anyway, so it isn't made the working email.
 */
export async function promoteEmailCandidate(leadId: string, expected: string): Promise<{ lead: LeadSummary; email: string }> {
  const user = await requireUser();
  const db = await getDb();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const [row] = await db.select({ organizationId: leads.organizationId }).from(leads).where(eq(leads.id, leadId)).limit(1);
  if (!row) throw new NotFoundError();
  let email = "";
  const outcome = await db.transaction((tx) =>
    editOrganizationInTx(tx, user, row.organizationId, async (lead) => {
      if (!lead || lead.id !== leadId) throw new NotFoundError();
      if (lead.workingEmail?.trim()) {
        throw new InvalidInputError(
          `This lead already has a working email (${lead.workingEmail.trim()}). Use Edit details to change it.`,
        );
      }
      const candidate = lead.publishedEmailCandidate?.trim() ?? "";
      if (!candidate) throw new InvalidInputError("This lead has no published email to use.");
      if (typeof expected !== "string" || emailKey(expected) !== emailKey(candidate)) {
        throw new InvalidInputError(`The published email has changed to ${candidate}. Check it, then try again.`);
      }
      const parsed = parseOrganizationEdit({ workingEmail: candidate });
      if (!parsed.ok || typeof parsed.lead.workingEmail !== "string") {
        throw new InvalidInputError(`${candidate} isn't an email address the CRM can send to. Correct it with Edit details.`);
      }
      email = parsed.lead.workingEmail;
      if ((await unsubscribedAddresses(tx, [email])).size) {
        throw new AddressUnsubscribedError(
          `${email} unsubscribed: a lead with this address is marked do not email, so the CRM won't send to it and won't make it the working email.`,
        );
      }
      return { organization: {}, lead: { workingEmail: email }, note: promotedEmailNote(email) };
    }),
  );
  if (!outcome.leadId || !outcome.applied) throw new InvalidInputError("Nothing changed.");
  const result = await publishAppliedChange(db, user, outcome.leadId, outcome.applied);
  return { lead: result.lead, email };
}

/**
 * "Add email" (Run 3: sales-small-fixes.md 2, R05): the address a rep typed
 * for a lead with no working email, wherever the Email button would be
 * (the record, the slide-over, Today, Tasks, the bell, Emails due). The same
 * path and checks as Edit details and "Use as working email"
 * (`editOrganizationInTx`: the edit permission, Trash, locks, Edit's email
 * rules, one "edit" row "Working email added: …"); refused when the lead has
 * a working email already (someone set one meanwhile) or the address
 * unsubscribed. A published candidate is not used here: confirming it goes
 * through `promoteEmailCandidate`, so it is used only once a rep confirms it.
 */
export async function addWorkingEmail(leadId: string, value: string): Promise<{ lead: LeadSummary; email: string }> {
  const user = await requireUser();
  const db = await getDb();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new InvalidInputError("Type the email address.");
  const [row] = await db.select({ organizationId: leads.organizationId }).from(leads).where(eq(leads.id, leadId)).limit(1);
  if (!row) throw new NotFoundError();
  let email = "";
  const outcome = await db.transaction((tx) =>
    editOrganizationInTx(tx, user, row.organizationId, async (lead) => {
      if (!lead || lead.id !== leadId) throw new NotFoundError();
      if (lead.workingEmail?.trim()) {
        throw new InvalidInputError(`This lead already has a working email (${lead.workingEmail.trim()}). Use Edit details to change it.`);
      }
      const parsed = parseOrganizationEdit({ workingEmail: text });
      if (!parsed.ok || typeof parsed.lead.workingEmail !== "string") {
        throw new InvalidInputError(`${text} isn't an email address. Check it and try again.`);
      }
      email = parsed.lead.workingEmail;
      if ((await unsubscribedAddresses(tx, [email])).size) {
        throw new AddressUnsubscribedError(
          `${email} unsubscribed: a lead with this address is marked do not email, so the CRM won't send to it and won't make it the working email.`,
        );
      }
      return { organization: {}, lead: { workingEmail: email }, note: `Working email added: ${email}.` };
    }),
  );
  if (!outcome.leadId || !outcome.applied) throw new InvalidInputError("Nothing changed.");
  const result = await publishAppliedChange(db, user, outcome.leadId, outcome.applied);
  return { lead: result.lead, email };
}

/**
 * After someone sets a lead's phone on the record: if do-not-call leads (not
 * in Trash) have that number, a `dnc_phone` Review item on this lead, unless
 * one is open already. Its details say who changed the phone and when.
 */
async function reviewDoNotCallPhone(
  tx: Tx,
  user: CurrentUser,
  organizationId: string,
  leadId: string,
  phone: string,
): Promise<{ removals: number; notified: string[] }> {
  const dnc = await doNotCallLeadsWithPhone(tx, phone, { exceptLeadId: leadId });
  if (!dnc.length || (await hasOpenDncPhoneItem(tx, leadId))) return { removals: 0, notified: [] };
  const plan = sharedPhoneReview(
    phone,
    dnc.map((d) => ({ name: d.name, doNotCall: true })),
    { selfDoNotCall: false },
  );
  if (!plan) return { removals: 0, notified: [] };
  // Unit 3.2a (done rule notifications.md 1(b)): the lead's rep is told.
  const { notified } = await insertReviewItemsInTx(
    tx,
    [
      {
        organizationId,
        leadId,
        reason: plan.reason,
        details: {
          ...plan.details,
          editedById: user.id,
          editedByName: displayName(user),
          editedAt: new Date().toISOString(),
        },
      },
    ],
    personActor(user.id),
  );
  return { removals: await queueOutreachRemovalsInTx(tx, [leadId], "paused"), notified };
}

// --- Add organization by hand (unit 1.7) -----------------------------------------------

const normalisedName = sql<string>`lower(regexp_replace(btrim(${organizations.name}), '\\s+', ' ', 'g'))`;
const DUPLICATE_LIMIT = 10;

type Reader = Database | Tx;

/** An organization in the CRM that looks like the one being added (unit 2.3c keeps all of it for Review). */
interface OrganizationMatch {
  id: string;
  name: string;
  repId: string | null;
  reasons: Set<DuplicateReason>;
  /** Its lead with the same phone is do not call. */
  doNotCall: boolean;
}

/**
 * Organizations in the CRM (not in Trash) that look like this one, by the
 * CSV import's rules (src/server/imports.ts): the same EIN; or the same name
 * (ignoring case and spacing) and the same domain, unless both have different
 * EINs; and, separately, the same phone number. Everything found, oldest
 * first; `toDuplicateMatches` decides what a person may see of it.
 */
async function findOrganizationMatches(
  db: Reader,
  candidate: { name: string; ein: string | null; domain: string | null; phone: string | null },
): Promise<OrganizationMatch[]> {
  const ein = candidate.ein && /^\d{9}$/.test(candidate.ein) ? candidate.ein : null;
  const domain = domainKey(candidate.domain);
  const key = nameKey(candidate.name);
  const found = new Map<string, OrganizationMatch>();
  const note = (id: string, name: string, repId: string | null, reason: DuplicateReason, doNotCall = false) => {
    const entry = found.get(id) ?? { id, name, repId, reasons: new Set<DuplicateReason>(), doNotCall: false };
    entry.reasons.add(reason);
    entry.doNotCall ||= doNotCall;
    found.set(id, entry);
  };

  if (ein || domain) {
    const rows = await db
      .select({
        id: organizations.id,
        name: organizations.name,
        ein: organizations.ein,
        domain: organizations.domain,
        repId: organizations.assignedRepId,
      })
      .from(organizations)
      .where(
        and(
          isNull(organizations.deletedAt),
          or(ein ? eq(organizations.ein, ein) : undefined, domain ? eq(normalisedName, key) : undefined),
        ),
      )
      .orderBy(asc(organizations.createdAt), asc(organizations.id))
      .limit(100);
    for (const r of rows) {
      const theirEin = r.ein && /^\d{9}$/.test(r.ein) ? r.ein : null;
      if (ein && theirEin === ein) note(r.id, r.name, r.repId, "ein");
      else if (domain && domainKey(r.domain) === domain && nameKey(r.name) === key && !(ein && theirEin && ein !== theirEin)) {
        note(r.id, r.name, r.repId, "name_domain");
      }
    }
  }
  if (candidate.phone) {
    const rows = await db
      .select({ id: organizations.id, name: organizations.name, repId: leads.assignedRepId, doNotCall: leads.doNotCall })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(eq(leads.phone, candidate.phone), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
      .orderBy(asc(organizations.createdAt), asc(organizations.id))
      .limit(100);
    for (const r of rows) note(r.id, r.name, r.repId, "phone", r.doNotCall);
  }
  // Do-not-call numbers first: they are the ones that stop outreach.
  return [...found.values()].sort((a, b) => Number(b.doNotCall) - Number(a.doNotCall));
}

const REASON_ORDER: DuplicateReason[] = ["ein", "name_domain", "phone"];

/**
 * What the "This may already be in the CRM" warning shows a person. They may
 * only learn the name and id of matches they could open; another rep's
 * organization is reported without either ("assigned to another rep"). A
 * phone match with a do-not-call lead says so (unit 2.3c): adding it anyway
 * pauses outreach to the new lead until the Review item is resolved.
 */
function toDuplicateMatches(user: CurrentUser, matches: OrganizationMatch[]): DuplicateMatch[] {
  return matches.slice(0, DUPLICATE_LIMIT).map((m) => {
    const visible = canViewLead(user, m.repId);
    return {
      organizationId: visible ? m.id : null,
      name: visible ? m.name : null,
      reasons: REASON_ORDER.filter((r) => m.reasons.has(r)),
      doNotCall: m.doNotCall,
    };
  });
}

/**
 * The Review items a new organization's lead gets from the import's checks
 * (src/server/record-checks.ts, unit 2.3c): no phone (`missing_phone`); the
 * same phone as other organizations (`duplicate_phone`, or `dnc_phone` when
 * one of them is a do-not-call lead, which pauses outreach). The form refuses
 * values it can't read, so the import's "not a US number" and skipped-row
 * items don't arise here, and the rep comes from a list, so there is no "rep
 * not matched". Possible duplicates (the same EIN, email, domain, or name and
 * state; never merged, user decision 2026-12-19) are raised by duplicate
 * detection since unit 3.4a (`checkForDuplicates`, one item per pair).
 */
function handAddReviews(phone: string | null, matches: OrganizationMatch[]): ReviewPlan[] {
  const plans: ReviewPlan[] = [];
  if (!phone) plans.push(missingPhoneReview(null));
  else {
    const sharers = matches.filter((m) => m.reasons.has("phone")).map((m) => ({ name: m.name, doNotCall: m.doNotCall }));
    const shared = sharedPhoneReview(phone, sharers, { selfDoNotCall: false });
    if (shared) plans.push(shared);
  }
  return plans;
}

export interface NewOrganizationInput {
  /** Field → text, as the form has it (the same fields as editing). */
  values: Partial<Record<OrganizationField, string>>;
  /**
   * The rep: a user id, or null (or left out), the default: since unit 3.3 the
   * assignment rules then give the lead to the next rep in the rotation (it
   * stays unassigned when nobody is in it). Unit 2.3c's default was nobody.
   */
  assignedRepId?: string | null;
  /** True once the person has seen the possible duplicates and still wants to add it. */
  acknowledgeDuplicates?: boolean;
  /**
   * "Add organization from this call" on Review (unit 2.2): the call (its id
   * in `calls`) to attach to the new lead, which resolves its Review item.
   */
  fromCallId?: string | null;
  /**
   * Unit 4.3b (done rule lead-source.md 2): "How did this lead come to us?":
   * added by hand (the default, also when left out) or a referral with who
   * referred it (required).
   */
  source?: HandAddSourceInput | null;
}

/**
 * "Add organization" (unit 1.7): every approved user adds an organization by
 * hand, with its lead at status New and a timeline entry "Added by X".
 *
 * Rep (unit 2.3c, user decision 2026-12-19: "Organizations manually created
 * by sales representatives should remain unassigned by default"): nobody,
 * unless the person picks someone; since unit 3.3 (done rule
 * lead-assignment.md 1) "nobody picked" means the assignment rules give the
 * lead to the next rep in the rotation (`assignNewLeadsByRulesInTx`), or it
 * stays unassigned when nobody is in the rotation. Anyone may pick themselves (as "Assign to
 * me" would); picking someone else is assigning, so it needs `canAssignReps`
 * (admins, and reps an admin has allowed to). The rep must be an approved
 * user.
 *
 * Fields are read with the record's edit rules (`parseNewOrganization`: name
 * required, the phone normalised as on import, emails and EIN checked). If it
 * looks like an organization already in the CRM (same EIN, same name and
 * domain, or same phone), nothing is created and the matches come back so the
 * form can warn; sending it again with `acknowledgeDuplicates` adds it anyway.
 * A warning, never a block: two organizations may share a phone.
 *
 * Review (unit 2.3c): the new lead then goes through the import's checks
 * (`handAddReviews`), in the same transaction, and each issue becomes a
 * Review item whose details say it was added by hand, by whom and when. A
 * phone that is a do-not-call lead's number gives a `dnc_phone` item, and
 * outreach to the new lead is refused until it is resolved
 * (src/server/outreach.ts). Nothing is ever merged.
 *
 * From a call (`fromCallId`, unit 2.2): only an admin or the rep who made or
 * took the call (src/server/call-review.ts checks, before the duplicate check
 * and again under its locks). The call is attached to the new lead in the
 * same transaction, exactly as "Attach to lead" does (its disposition
 * applies), and its Review item is resolved; if someone sorted the call out
 * meanwhile, nothing is created.
 */
export async function createOrganization(
  input: NewOrganizationInput,
  /**
   * Server-side callers only (never the form's input): unit 2.17's "Create
   * lead from this call" words the first timeline row itself.
   */
  internal: { addedNote?: string } = {},
): Promise<CreateOrganizationResult> {
  const user = await requireUser();
  const db = await getDb();
  if (!input || typeof input !== "object") throw new InvalidInputError("Fill in the organization's name first.");
  const parsed = parseNewOrganization(input.values);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const howCame = parseHandAddSource(input.source);
  if (!howCame.ok) throw new InvalidInputError(howCame.error);
  const fromCallId = input.fromCallId ?? null;
  if (fromCallId !== null) {
    if (typeof fromCallId !== "string") throw new InvalidInputError("That call isn't one on Review.");
    await assertCallCanBeSortedOut(db, user, fromCallId);
  }

  const repId = input.assignedRepId ?? null;
  if (repId !== null && repId !== user.id && !canAssignReps(user)) {
    throw new ForbiddenError(
      "You can add organizations unassigned or for yourself only. An admin, or someone allowed to assign reps, can give them to someone else.",
    );
  }
  if (repId !== null) {
    if (typeof repId !== "string" || !isUuid(repId)) throw new InvalidInputError("Choose a rep from the list.");
    const [rep] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, repId), eq(users.status, "approved")))
      .limit(1);
    if (!rep) throw new InvalidInputError("Only approved team members can be assigned organizations.");
  }
  // The call is attached as its person attaches it: only to a lead they may see.
  if (fromCallId !== null && !canViewLead(user, repId)) {
    throw new InvalidInputError(
      "To attach the call, add the organization for yourself or leave it unassigned. It can be given to another rep afterwards.",
    );
  }

  const org = parsed.organization as Partial<Record<OrganizationField, ParsedValue>>;
  const lead = parsed.lead as Partial<Record<OrganizationField, ParsedValue>>;
  const name = String(org.name);
  const candidate = {
    name,
    ein: (org.ein as string | null | undefined) ?? null,
    domain: (org.domain as string | null | undefined) ?? null,
    phone: (lead.phone as string | null | undefined) ?? null,
  };
  if (!input.acknowledgeDuplicates) {
    const duplicates = toDuplicateMatches(user, await findOrganizationMatches(db, candidate));
    if (duplicates.length) return { state: "duplicates", duplicates };
  }

  const created = await db.transaction(async (tx) => {
    // Read again inside the transaction: what the Review items record is what
    // was in the CRM when this was added (someone may have added a match since
    // the warning).
    const matches = await findOrganizationMatches(tx, candidate);
    const [row] = await tx
      .insert(organizations)
      .values({ ...(org as Partial<typeof organizations.$inferInsert>), name, assignedRepId: repId })
      .returning({ id: organizations.id });
    // Unit 4.3b (done rules lead-source.md 1 and 2): added by hand ("from call" when made from a call on
    // Review, either way), or a referral with who referred it; set by the person adding it.
    const newSource = leadSourceColumns(
      howCame.source,
      howCame.source === "referral" ? howCame.detail : fromCallId ? FROM_CALL_DETAIL : null,
      user.id,
    );
    const [newLead] = await insertLeads(tx, {
      ...(lead as Partial<typeof leads.$inferInsert>),
      organizationId: row.id,
      status: "new",
      assignedRepId: repId,
      ...newSource,
    }).returning({ id: leads.id });
    const [history] = await tx
      .insert(leadStatusHistory)
      .values({
        leadId: newLead.id,
        kind: "status_change",
        fromStatus: null,
        toStatus: "new",
        source: "manual",
        changedById: user.id,
        note: internal.addedNote ?? `Added by ${displayName(user)}.`,
        // Rows written in one transaction share its start time (`now()`); with
        // a call attached in this transaction, "Added by" must still come first
        // on the timeline, so it is dated just before.
        ...(fromCallId ? { createdAt: sql<Date>`now() - interval '1 millisecond'` } : {}),
      })
      .returning();
    // Unit 6.3 (done rule platform.md 7): the organization and its lead, as added (no "before").
    await audit(tx, [
      {
        actor: user,
        action: "organization.created",
        target: { type: "organization", id: row.id, label: name },
        after: { ...org, name, assignedRepId: repId },
        details: fromCallId ? { fromCallId, leadId: newLead.id } : { leadId: newLead.id },
      },
      {
        actor: user,
        action: "lead.created",
        target: { type: "lead", id: newLead.id, label: name },
        after: { ...lead, status: "new", assignedRepId: repId, ...newSource },
        details: { organizationId: row.id, timelineEntryId: history.id },
      },
    ]);
    // Unit 3.2a (done rule notifications.md 1(a)): added for someone else, they are told.
    const notified = await notifyLeadsAssignedInTx(tx, [{ leadId: newLead.id, repId, previousRepId: null }], user.id);
    // The import's checks; the items say it was added by hand, by whom and when.
    const reviews = handAddReviews(candidate.phone, matches);
    if (reviews.length) {
      const addedAt = new Date().toISOString();
      // Unit 3.2a (rule 1(b)): the new lead's rep, if it has one, is told of each item.
      const items = await insertReviewItemsInTx(
        tx,
        reviews.map((r) => ({
          organizationId: row.id,
          leadId: newLead.id,
          reason: r.reason,
          details: {
            ...r.details,
            addedBy: "hand",
            addedById: user.id,
            addedByName: displayName(user),
            addedAt,
            ...(fromCallId ? { fromCallId } : {}),
          },
        })),
        personActor(user.id),
      );
      notified.push(...items.notified);
    }
    // Unit 3.4a (duplicates.md 1): compared with every organization outside Trash.
    const duplicates = await checkForDuplicates(tx, row.id, user);
    notified.push(...duplicates.notified);
    const callChanges = fromCallId ? await attachCallToNewLeadInTx(tx, user, fromCallId, newLead.id) : [];
    // Unit 3.3 (done rule lead-assignment.md 1): added with nobody picked, the lead gets the next rep
    // in the rotation, last (after the Review items, so a paused lead stays unassigned, and after the
    // call, whose rep's claim comes first). The person adding it isn't notified if it goes to them.
    const byRules = repId === null ? await assignNewLeadsByRulesInTx(tx, [newLead.id], user) : null;
    if (byRules) notified.push(...byRules.notified);
    const ruleRep = byRules?.assigned[0] ?? null;
    // Unit 6.2 (done rule platform.md 6): last, so the payload has the rep the rules gave it.
    await webhookLeadsCreatedInTx(tx, [newLead.id]);
    return {
      organizationId: row.id,
      leadId: newLead.id,
      history,
      callChanges,
      reviewReasons: [...reviews.map((r) => r.reason), ...duplicates.reasons],
      notified,
      ruleRepId: ruleRep?.repId ?? null,
      ruleOutcome: ruleRep?.outcome ?? null,
    };
  });

  // Open screens of whoever may see it pick it up (the rep didn't change, so
  // nobody is told to hide it). The summary carries `outreachBlock` when its
  // phone is a do-not-call lead's number. Unit 3.2a: whoever was notified
  // (the rep it was added for, of it and of its Review items) is told.
  const result = await publishAppliedChange(db, user, created.leadId, {
    previousAssignedRepId: repId,
    row: created.history,
    ...(created.notified.length ? { notified: created.notified } : {}),
  });
  if (created.ruleOutcome) {
    // Unit 3.3: the rules' own change, so Today's "What changed" and the lead's open screens show who
    // gave it the rep (its notification went out with the change above).
    try {
      await publishAppliedChange(db, rulesActorFor(user), created.leadId, { ...created.ruleOutcome, notified: undefined });
    } catch (error) {
      console.error(`Add organization: the rules' assignment of lead ${created.leadId} was saved but couldn't be published live.`, error instanceof Error ? error.message : error);
    }
  }
  const base = {
    state: "created" as const,
    organizationId: created.organizationId,
    name,
    reviewReasons: created.reviewReasons,
    // Unit 3.3: who the assignment rules gave it to, and whether the person adding it can still see it
    // (if not, `forBrowser` drops the lead before it leaves the server).
    ...(created.ruleRepId
      ? { assignedByRules: result.lead.assignedRepName ?? "a rep", visible: canViewLead(user, result.lead.assignedRepId) }
      : {}),
  };
  if (!fromCallId) return { ...base, lead: result.lead };
  const afterCall = await publishAttachedCall(db, user, created.callChanges);
  return { ...base, lead: afterCall ?? result.lead, attachedCall: true };
}

/**
 * Unit 3.3: what `createOrganization` answers, as it may reach the browser:
 * when the assignment rules gave the new lead to a rep this person can't see
 * the leads of (`visible: false`), the lead's summary is dropped and only
 * its rep's name (`assignedByRules`) stays.
 */
export function createdForBrowser(result: CreateOrganizationResult): CreateOrganizationBrowserResult {
  if (result.state !== "created" || result.visible !== false) return result;
  return { ...result, lead: null };
}

/** One organization with the ids of its leads. */
export async function getOrganization(
  organizationId: string,
): Promise<{ organization: typeof organizations.$inferSelect; leadIds: string[] }> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(organizationId)) throw new NotFoundError("That organization no longer exists or isn't yours to see.");
  const [organization] = await db
    .select()
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), visibleTo(user)))
    .limit(1);
  if (!organization) throw new NotFoundError("That organization no longer exists or isn't yours to see.");
  const leadRows = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id));
  return { organization, leadIds: leadRows.map((l) => l.id) };
}
