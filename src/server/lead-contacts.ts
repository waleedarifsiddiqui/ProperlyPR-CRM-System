import { and, eq, ne, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leadContacts, leads, leadStatusHistory, organizations } from "@/db/schema";
import {
  contactLabel,
  contactWithRole,
  parseContactInput,
  roleFromText,
  roleText,
  type ContactInput,
  type ContactValues,
  type ContactView,
} from "@/lib/contacts";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { audit, auditActorOf, auditDiff } from "./audit";
import { requireUser, type CurrentUser } from "./auth";
import { loadContacts, toContactView } from "./contact-store";
import { checkForDuplicates } from "./duplicates";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { canEditLead, canViewLead } from "./lead-access";
import { addNotified, applyLeadChangeInTx, displayName, publishAppliedChange, type AppliedLeadChange, type Tx } from "./leads";
import { reviewDoNotCallPhone } from "./dnc-phone-review";
import { pauseLeadsSharingPhone } from "./outreach";

/**
 * Several contacts per organization (unit 3.10; done rules several-contacts.md
 * 1, 2, 6 and 7): the Contacts list's actions on the record and the
 * slide-over: add, edit, remove (never the last one; removing the primary
 * names the new one) and make primary; and the "Who decides?" step of a Not
 * connected outcome (`recordDecisionMakerInTx`, src/server/leads.ts).
 *
 * Who: the people who may change the lead (`canEditLead`: admins, and reps
 * on their own and unassigned leads); a lead the person can't see is "not
 * found", one in Trash can't be changed. Every action runs in one
 * transaction under the lead's row lock and writes one "edit" timeline row
 * (with the contact's id in `contact_id`) through `applyLeadChangeInTx`,
 * which also sets the lead's person, role, phone and working email from the
 * primary contact when they differ (rule 2: they mirror the primary), so the
 * usual checks run (a new phone on a do-not-call lead pauses the leads
 * sharing it, unit 2.4d). Besides:
 *  - a contact's new phone that is a do-not-call lead's number (any of its
 *    contacts) puts this lead on Review (`dnc_phone`, unit 2.3c), which
 *    pauses outreach to it; a new phone on a lead that is do not call pauses
 *    the other leads with that number (rule 6: do not call blocks every
 *    contact);
 *  - a new or changed email runs duplicate detection (3.4a, rule 1: a save
 *    by hand), which now compares every contact's email.
 * The change is published after the commit (`lead.changed`).
 */

export interface ContactResult {
  lead: LeadSummary;
  contacts: ContactView[];
}

type LeadRow = typeof leads.$inferSelect;

/** What a contact action did inside the transaction, for the timeline row and the checks after it. */
interface ContactWork {
  /** The timeline note ("Contact added: …"). */
  note: string;
  /** The contact the row is about. */
  contactId: string | null;
  /** Phones a contact got (new or changed). */
  newPhones: string[];
  /** An email was added or changed. */
  emailChanged: boolean;
  /** Batch 8 merge (6.3 audit log, platform.md 7): the audit row's action and the contact it is about. */
  audit: { action: ContactAuditAction; contactId: string };
}

/** Batch 8 merge: the audit actions of the Contacts list (and the "Who decides?" step). */
type ContactAuditAction = "lead.contact_added" | "lead.contact_edited" | "lead.contact_removed" | "lead.contact_made_primary";

/** A contact's fields as its audit row keeps them. */
const CONTACT_AUDIT_FIELDS = ["name", "role", "phone", "email", "notes", "isPrimary"] as const;

function contactAuditValues(c: ContactView | null | undefined): Record<string, unknown> | null {
  return c ? Object.fromEntries(CONTACT_AUDIT_FIELDS.map((f) => [f, c[f]])) : null;
}

/**
 * Batch 8 merge (unit 6.3's audit log over unit 3.10's writes; platform.md 7:
 * every change is a row with before and after): one audit row for a contact
 * added, edited, removed or made primary, in the change's transaction. The
 * lead's own columns that followed the primary are the lead's `lead.edited`
 * row from `applyLeadChangeInTx`; this row is about the contact itself, so a
 * secondary contact's change (which changes no lead column) is recorded too.
 * The record is the lead (its organization's name); the contact's id, and the
 * primary before and after when it moved, are in `details`.
 */
async function auditContactInTx(
  tx: Tx,
  user: CurrentUser,
  lead: Pick<LeadRow, "id" | "organizationId">,
  organizationName: string,
  action: ContactAuditAction,
  contactId: string,
  before: ContactView[],
  after: ContactView[],
  timelineEntryId: string | null,
): Promise<void> {
  const was = contactAuditValues(before.find((c) => c.id === contactId));
  const now = contactAuditValues(after.find((c) => c.id === contactId));
  let changes: { before: Record<string, unknown> | null; after: Record<string, unknown> | null };
  if (was && now) {
    const diff = auditDiff(was, now, CONTACT_AUDIT_FIELDS);
    if (!diff) return;
    changes = diff;
  } else {
    changes = { before: was, after: now };
  }
  const primaryBefore = before.find((c) => c.isPrimary) ?? null;
  const primaryAfter = after.find((c) => c.isPrimary) ?? null;
  const primaryMoved = primaryBefore?.id !== primaryAfter?.id;
  await audit(tx, {
    actor: auditActorOf(user),
    action,
    target: { type: "lead", id: lead.id, label: organizationName },
    before: changes.before,
    after: changes.after,
    details: {
      organizationId: lead.organizationId,
      contactId,
      ...(primaryMoved
        ? {
            primaryBefore: primaryBefore ? { id: primaryBefore.id, name: contactLabel(primaryBefore) } : null,
            primaryAfter: primaryAfter ? { id: primaryAfter.id, name: contactLabel(primaryAfter) } : null,
          }
        : {}),
      ...(timelineEntryId ? { timelineEntryId } : {}),
    },
  });
}

const NOT_FOUND = "That lead no longer exists or isn't yours to see.";
const CONTACT_GONE = "That contact is no longer on this lead. Reload the page.";

/** Locks the lead (as `applyLeadChangeInTx` will again) and checks the person may change its contacts. */
async function lockLead(tx: Tx, user: CurrentUser, leadId: string): Promise<{ lead: LeadRow; organizationName: string }> {
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError(NOT_FOUND);
  const [row] = await tx
    .select({ lead: leads, orgDeletedAt: organizations.deletedAt, organizationName: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("update", { of: leads })
    .limit(1);
  if (!row || !canViewLead(user, row.lead.assignedRepId)) throw new NotFoundError(NOT_FOUND);
  if (row.lead.deletedAt || row.orgDeletedAt) throw new InvalidInputError("This organization is in Trash, so its contacts can't be changed.");
  if (!canEditLead(user, row.lead.assignedRepId)) {
    throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can change its contacts.");
  }
  return { lead: row.lead, organizationName: row.organizationName };
}

const same = (a: string | null | undefined, b: string | null | undefined) => (a?.trim() || null) === (b?.trim() || null);
const sameEmail = (a: string | null | undefined, b: string | null | undefined) =>
  (a?.trim().toLowerCase() || null) === (b?.trim().toLowerCase() || null);

/**
 * Rule 2: what the lead's own columns need to match its primary contact:
 * the name, the role (as its label), the phone and the email. Empty when
 * they already match. While the primary stays the same contact, a free-text
 * role that already reads as its role ("Co-owner" for an owner), or any text
 * while its role is Other ("Executive Director"), is kept; a new primary
 * always brings its own role.
 */
export function mirrorSet(
  lead: Pick<LeadRow, "personName" | "contactRole" | "phone" | "workingEmail">,
  primary: ContactView | null,
  { newPrimary = false }: { newPrimary?: boolean } = {},
): Partial<LeadRow> {
  if (!primary) return {};
  const set: Partial<LeadRow> = {};
  if (!same(lead.personName, primary.name)) set.personName = primary.name;
  const leadRole = roleFromText(lead.contactRole);
  const wanted = roleText(primary.role);
  if (newPrimary ? !same(lead.contactRole, wanted) : leadRole !== primary.role && !(primary.role === "other" && !lead.contactRole?.trim())) {
    set.contactRole = wanted;
  }
  if (lead.phone !== primary.phone) set.phone = primary.phone;
  if (!sameEmail(lead.workingEmail, primary.email)) set.workingEmail = primary.email;
  return set;
}

/**
 * The shared body of every contact action, inside the caller's transaction:
 * locks the lead, runs `mutate` (which writes the contacts), then writes the
 * one timeline row with the lead's mirror of the primary, and runs the
 * do-not-call phone checks and duplicate detection.
 */
async function contactChangeInTx(
  tx: Tx,
  user: CurrentUser,
  leadId: string,
  mutate: (lead: LeadRow, contacts: ContactView[]) => Promise<ContactWork>,
): Promise<AppliedLeadChange> {
  const { lead, organizationName } = await lockLead(tx, user, leadId);
  const before = await loadContacts(tx, leadId);
  const work = await mutate(lead, before);
  const after = await loadContacts(tx, leadId);
  const primary = after.find((c) => c.isPrimary) ?? null;
  const set = mirrorSet(lead, primary, { newPrimary: primary?.id !== before.find((c) => c.isPrimary)?.id });
  const applied = await applyLeadChangeInTx(tx, user, leadId, (current) => ({
    set,
    history: {
      kind: "edit",
      fromStatus: current.status,
      toStatus: current.status,
      source: "manual",
      note: work.note,
      contactId: work.contactId,
    },
  }));
  await auditContactInTx(tx, user, lead, organizationName, work.audit.action, work.audit.contactId, before, after, applied.row?.id ?? null);
  await afterContactChangeInTx(tx, user, { lead, organizationName }, work, set, applied);
  return applied;
}

/**
 * After a contact got a phone or an email (the Contacts list, or the "Who
 * decides?" step): the do-not-call phone checks (rule 6) and duplicate
 * detection (3.4a rule 1), adding what they did to `applied`.
 */
async function afterContactChangeInTx(
  tx: Tx,
  user: CurrentUser,
  { lead, organizationName }: { lead: LeadRow; organizationName: string },
  work: Pick<ContactWork, "newPhones" | "emailChanged">,
  set: Partial<LeadRow>,
  applied: AppliedLeadChange,
): Promise<void> {
  for (const phone of [...new Set(work.newPhones)]) {
    if (lead.doNotCall) {
      // The primary's new phone was already handled by `applyLeadChangeInTx` (unit 2.4d).
      if (set.phone === phone) continue;
      const paused = await pauseLeadsSharingPhone(tx, {
        leadId: lead.id,
        organizationId: lead.organizationId,
        organizationName,
        phone,
        markedById: user.id,
        markedByName: displayName(user) ?? "Someone",
        via: "manual",
        cause: "phone_change",
        at: new Date(),
      });
      if (paused.length) applied.paused = [...(applied.paused ?? []), ...paused];
    } else {
      const { removals, notified } = await reviewDoNotCallPhone(tx, user, lead.organizationId, lead.id, phone);
      if (removals) applied.removals = (applied.removals ?? 0) + removals;
      addNotified(applied, notified);
    }
  }
  if (work.emailChanged) addNotified(applied, (await checkForDuplicates(tx, lead.organizationId, user)).notified);
}

/** "Jane Doe (Decision maker), (609) 555-0100, jane@example.org": a contact as a note lists it. */
function describeContact(c: Pick<ContactValues, "name" | "role" | "phone" | "email">): string {
  return [contactWithRole(c), c.phone ? formatPhone(c.phone) : null, c.email].filter(Boolean).join(", ");
}

function readValues(input: ContactInput | null | undefined): ContactValues {
  const parsed = parseContactInput(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  return parsed.values;
}

async function finish(leadId: string, user: CurrentUser, applied: AppliedLeadChange): Promise<ContactResult> {
  const db = await getDb();
  const result = await publishAppliedChange(db, user, leadId, applied);
  return { lead: result.lead, contacts: await loadContacts(db, leadId) };
}

/**
 * Before reading a lead's contacts outside its transaction (the outcome's "Who decides?" and "Who
 * asked?"): the lead exists, isn't in Trash, and the person may see and change it; the same answers
 * as everywhere else ("not found" for a lead they can't see).
 */
export async function assertMayChangeContacts(user: CurrentUser, leadId: string): Promise<void> {
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError(NOT_FOUND);
  const db = await getDb();
  const [row] = await db
    .select({ assignedRepId: leads.assignedRepId, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) throw new NotFoundError(NOT_FOUND);
  if (!canEditLead(user, row.assignedRepId)) throw new ForbiddenError("This lead is assigned to another rep. Only they or an admin can change it.");
}

/** Inserts a contact (the primary when asked, or when the lead has none yet). */
async function insertContactInTx(
  tx: Tx,
  user: CurrentUser,
  leadId: string,
  values: ContactValues,
  { makePrimary, hasContacts }: { makePrimary: boolean; hasContacts: boolean },
): Promise<ContactView> {
  const primary = makePrimary || !hasContacts;
  if (primary && hasContacts) {
    await tx
      .update(leadContacts)
      .set({ isPrimary: false, updatedById: user.id, updatedAt: new Date() })
      .where(and(eq(leadContacts.leadId, leadId), eq(leadContacts.isPrimary, true)));
  }
  const [row] = await tx
    .insert(leadContacts)
    .values({ leadId, ...values, isPrimary: primary, createdById: user.id, updatedById: user.id })
    .returning();
  return toContactView(row);
}

/** Add contact (rule 1): name, role, phone, email and notes; `makePrimary` makes it the primary at once. */
export async function addLeadContact(leadId: string, input: ContactInput, options: { makePrimary?: boolean } = {}): Promise<ContactResult> {
  const user = await requireUser();
  const values = readValues(input);
  const db = await getDb();
  const applied = await db.transaction((tx) =>
    contactChangeInTx(tx, user, leadId, async (_lead, contacts) => {
      const added = await insertContactInTx(tx, user, leadId, values, { makePrimary: options.makePrimary === true, hasContacts: contacts.length > 0 });
      return {
        note: `Contact added: ${describeContact(added)}.${added.isPrimary ? `\nPrimary contact: ${contactWithRole(added)}` : ""}`,
        contactId: added.id,
        newPhones: added.phone ? [added.phone] : [],
        emailChanged: Boolean(added.email),
        audit: { action: "lead.contact_added", contactId: added.id },
      };
    }),
  );
  return finish(leadId, user, applied);
}

const FIELD_WORDS: Record<keyof ContactValues, string> = { name: "name", role: "role", phone: "phone", email: "email", notes: "notes" };

/** Edit a contact (rule 1). Editing the primary's phone or email changes the lead's (rule 2). */
export async function updateLeadContact(leadId: string, contactId: string, input: ContactInput): Promise<ContactResult> {
  const user = await requireUser();
  const values = readValues(input);
  const db = await getDb();
  const applied = await db.transaction((tx) =>
    contactChangeInTx(tx, user, leadId, async (_lead, contacts) => {
      const current = contacts.find((c) => c.id === contactId);
      if (!current) throw new NotFoundError(CONTACT_GONE);
      const changed = (Object.keys(FIELD_WORDS) as (keyof ContactValues)[]).filter((f) =>
        f === "email" ? !sameEmail(current.email, values.email) : !same(current[f], values[f]),
      );
      if (!changed.length) throw new InvalidInputError("Nothing changed.");
      await tx
        .update(leadContacts)
        .set({ ...values, updatedById: user.id, updatedAt: new Date() })
        .where(eq(leadContacts.id, contactId));
      return {
        note: `Contact edited: ${contactWithRole({ ...current, ...values })} (${changed.map((f) => FIELD_WORDS[f]).join(", ")}).${
          current.isPrimary && (changed.includes("phone") || changed.includes("email")) ? "\nThe lead's working phone and email follow its primary contact." : ""
        }`,
        contactId,
        newPhones: changed.includes("phone") && values.phone ? [values.phone] : [],
        emailChanged: changed.includes("email") && Boolean(values.email),
        audit: { action: "lead.contact_edited", contactId },
      };
    }),
  );
  return finish(leadId, user, applied);
}

/** Make primary (rule 2): the lead's working phone and email switch to this contact's, with a timeline row. */
export async function makePrimaryContact(leadId: string, contactId: string): Promise<ContactResult> {
  const user = await requireUser();
  const db = await getDb();
  const applied = await db.transaction((tx) =>
    contactChangeInTx(tx, user, leadId, async (_lead, contacts) => {
      const next = contacts.find((c) => c.id === contactId);
      if (!next) throw new NotFoundError(CONTACT_GONE);
      if (next.isPrimary) throw new InvalidInputError(`${contactLabel(next)} is already the primary contact.`);
      await switchPrimaryInTx(tx, user, leadId, contactId);
      return {
        note: `Primary contact: ${contactWithRole(next)}.`,
        contactId,
        newPhones: [],
        emailChanged: false,
        audit: { action: "lead.contact_made_primary", contactId },
      };
    }),
  );
  return finish(leadId, user, applied);
}

async function switchPrimaryInTx(tx: Tx, user: CurrentUser, leadId: string, contactId: string): Promise<void> {
  // The old primary first: at most one per lead (`lead_contacts_one_primary`).
  await tx
    .update(leadContacts)
    .set({ isPrimary: false, updatedById: user.id, updatedAt: new Date() })
    .where(and(eq(leadContacts.leadId, leadId), eq(leadContacts.isPrimary, true), ne(leadContacts.id, contactId)));
  await tx
    .update(leadContacts)
    .set({ isPrimary: true, updatedById: user.id, updatedAt: new Date() })
    .where(and(eq(leadContacts.id, contactId), eq(leadContacts.leadId, leadId)));
}

/**
 * Remove a contact. Never the last one; removing the primary needs the
 * contact who becomes the primary (`newPrimaryId`), whose phone and email the
 * lead then takes. Calls, emails and timeline rows that named the contact
 * keep their text (their `contact_id` becomes empty).
 */
export async function removeLeadContact(leadId: string, contactId: string, newPrimaryId?: string | null): Promise<ContactResult> {
  const user = await requireUser();
  const db = await getDb();
  const applied = await db.transaction((tx) =>
    contactChangeInTx(tx, user, leadId, async (_lead, contacts) => {
      const gone = contacts.find((c) => c.id === contactId);
      if (!gone) throw new NotFoundError(CONTACT_GONE);
      if (contacts.length < 2) throw new InvalidInputError("A lead keeps at least one contact. Edit this one instead, or add another first.");
      let next: ContactView | null = null;
      if (gone.isPrimary) {
        next = contacts.find((c) => c.id === newPrimaryId && c.id !== contactId) ?? null;
        if (!next) throw new InvalidInputError(`${contactLabel(gone)} is the primary contact. Choose who becomes the primary first.`);
        await switchPrimaryInTx(tx, user, leadId, next.id);
      }
      await tx.delete(leadContacts).where(and(eq(leadContacts.id, contactId), eq(leadContacts.leadId, leadId)));
      return {
        note: `Contact removed: ${describeContact(gone)}.${next ? `\nPrimary contact: ${contactWithRole(next)}` : ""}`,
        contactId: next?.id ?? null,
        newPhones: [],
        emailChanged: false,
        audit: { action: "lead.contact_removed", contactId: gone.id },
      };
    }),
  );
  return finish(leadId, user, applied);
}

/** The "Who decides?" answer of a Not connected outcome (unit 3.10, rule 4): an existing contact, or a new one. */
export type DecisionMakerChoice = { contactId: string } | { name?: unknown; phone?: unknown; email?: unknown };

/** The choice read before the status change: the contact's name for the note, and what to write. */
export interface DecisionMakerPlan {
  /** "Jane Doe (Decision maker)", for the status row's note. */
  label: string;
  existing: ContactView | null;
  values: ContactValues | null;
}

/**
 * Reads the "Who decides?" answer before the outcome is saved: an existing
 * contact of the lead, or a new contact (name, phone and email optional, at
 * least one) marked decision maker. Null when no answer was given (the step
 * is skippable). Throws InvalidInputError for a contact not on the lead or
 * values that can't be read.
 */
export async function planDecisionMaker(user: CurrentUser, leadId: string, choice: unknown): Promise<DecisionMakerPlan | null> {
  if (choice == null || typeof choice !== "object") return null;
  const db = await getDb();
  if ("contactId" in choice && (choice as { contactId: unknown }).contactId) {
    const id = (choice as { contactId: unknown }).contactId;
    // The lead's contacts only for someone who may change the lead (the outcome checks it again under the lock).
    await assertMayChangeContacts(user, leadId);
    const contacts = await loadContacts(db, leadId);
    const existing = typeof id === "string" ? contacts.find((c) => c.id === id) : undefined;
    if (!existing) throw new InvalidInputError(CONTACT_GONE);
    return { label: contactWithRole({ ...existing, role: "decision_maker" }), existing, values: null };
  }
  const input = choice as { name?: unknown; phone?: unknown; email?: unknown };
  const blank = [input.name, input.phone, input.email].every((v) => typeof v !== "string" || !v.trim());
  if (blank) return null;
  const values = readValues({ name: input.name, phone: input.phone, email: input.email, role: "decision_maker" });
  return { label: contactWithRole(values), existing: null, values };
}

/**
 * Writes the "Who decides?" answer inside the outcome's transaction (after
 * its row): the existing contact becomes a decision maker, or the new
 * contact is added as one (the primary if the lead had no contact, whose
 * phone and email the lead then takes, with its own row). The outcome's
 * row names the contact (its note, and `contact_id`, set here); the phone
 * and email checks run as for any contact added.
 */
export async function recordDecisionMakerInTx(
  tx: Tx,
  user: CurrentUser,
  leadId: string,
  plan: DecisionMakerPlan,
  outcomeRowId: string | null,
): Promise<AppliedLeadChange | null> {
  const { lead, organizationName } = await lockLead(tx, user, leadId);
  const contacts = await loadContacts(tx, leadId);
  let contact: ContactView;
  let work: Pick<ContactWork, "newPhones" | "emailChanged"> = { newPhones: [], emailChanged: false };
  let auditAction: ContactAuditAction = "lead.contact_edited";
  if (plan.existing) {
    const found = contacts.find((c) => c.id === plan.existing!.id);
    if (!found) throw new NotFoundError(CONTACT_GONE);
    if (found.role !== "decision_maker") {
      await tx
        .update(leadContacts)
        .set({ role: "decision_maker", updatedById: user.id, updatedAt: new Date() })
        .where(eq(leadContacts.id, found.id));
    }
    contact = { ...found, role: "decision_maker" };
  } else {
    // The person typed may already be a contact (the same phone or email, else the same name): then it is that
    // contact, marked decision maker, with its blank phone and email filled from what was typed.
    const typed = plan.values!;
    const key = (v: string | null | undefined) => v?.trim().toLowerCase() || null;
    const same =
      contacts.find((c) => (typed.phone && c.phone === typed.phone) || (key(typed.email) && key(c.email) === key(typed.email))) ??
      (key(typed.name) ? contacts.find((c) => key(c.name) === key(typed.name)) : undefined);
    if (same) {
      const fill: Partial<typeof leadContacts.$inferInsert> = { role: "decision_maker" };
      if (!same.name?.trim() && typed.name) fill.name = typed.name;
      if (!same.phone && typed.phone) fill.phone = typed.phone;
      if (!same.email?.trim() && typed.email) fill.email = typed.email;
      await tx.update(leadContacts).set({ ...fill, updatedById: user.id, updatedAt: new Date() }).where(eq(leadContacts.id, same.id));
      contact = { ...same, role: "decision_maker", name: fill.name ?? same.name, phone: fill.phone ?? same.phone, email: fill.email ?? same.email };
      work = { newPhones: fill.phone ? [fill.phone] : [], emailChanged: Boolean(fill.email) };
    } else {
      contact = await insertContactInTx(tx, user, leadId, typed, { makePrimary: false, hasContacts: contacts.length > 0 });
      work = { newPhones: contact.phone ? [contact.phone] : [], emailChanged: Boolean(contact.email) };
      auditAction = "lead.contact_added";
    }
  }
  if (outcomeRowId) {
    // The row names the contact as saved (a typed person who was already a contact is named as that contact).
    const saved = contactWithRole(contact);
    await tx
      .update(leadStatusHistory)
      .set({
        contactId: contact.id,
        ...(saved !== plan.label ? { note: sql`replace(${leadStatusHistory.note}, ${`Who decides: ${plan.label}`}, ${`Who decides: ${saved}`})` } : {}),
      })
      .where(eq(leadStatusHistory.id, outcomeRowId));
  }
  // The lead's own columns follow its primary (a first contact, or a decision maker who is the primary).
  const after = await loadContacts(tx, leadId);
  const [now] = await tx.select().from(leads).where(eq(leads.id, leadId)).limit(1);
  const newPrimary = after.find((c) => c.isPrimary) ?? null;
  const set = mirrorSet(now, newPrimary, { newPrimary: newPrimary?.id !== contacts.find((c) => c.isPrimary)?.id });
  let applied: AppliedLeadChange | null = null;
  if (Object.keys(set).length) {
    applied = await applyLeadChangeInTx(tx, user, leadId, (current) => ({
      set,
      history: {
        kind: "edit",
        fromStatus: current.status,
        toStatus: current.status,
        source: "manual",
        note: contacts.length
          ? `Primary contact's role: ${contactWithRole(contact)} (named as the decision maker).`
          : `Primary contact: ${contactWithRole(contact)} (the lead's first contact, named as the decision maker).`,
        contactId: contact.id,
      },
    }));
  }
  // Batch 8 merge (6.3): the contact named, added or marked decision maker, as the Contacts list records it
  // (no row when an existing decision maker was picked and nothing about them changed).
  await auditContactInTx(tx, user, now, organizationName, auditAction, contact.id, contacts, after, applied?.row?.id ?? outcomeRowId);
  const holder = applied ?? { previousAssignedRepId: lead.assignedRepId, row: null };
  await afterContactChangeInTx(tx, user, { lead: now, organizationName }, work, set, holder);
  return holder.row || holder.paused?.length || holder.notified?.length || holder.removals ? holder : null;
}

/**
 * The lead's contacts for a screen that doesn't carry them (Today, the dock's call outcome prompt, a
 * call's "Log outcome", a call step, a pending meeting), so Not connected's "Who decides?" and Do not
 * call's "Who asked?" offer them everywhere. Only for someone who may change the lead, as the outcome.
 */
export async function listLeadContacts(leadId: string): Promise<ContactView[]> {
  const user = await requireUser();
  await assertMayChangeContacts(user, leadId);
  return loadContacts(await getDb(), leadId);
}
