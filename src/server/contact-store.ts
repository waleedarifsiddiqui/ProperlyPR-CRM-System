import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leadContacts, leads } from "@/db/schema";
import { isContactRole, roleFromText, type ContactRole, type ContactView } from "@/lib/contacts";

/**
 * Unit 3.10 (done rules several-contacts.md 1, 2, 5, 7): the low-level part
 * of several contacts per lead, with no dependency on the rest of the server
 * so every module can use it (src/server/leads.ts, outreach.ts, imports.ts
 * ...). The contact actions (add, edit, remove, make primary) are in
 * src/server/lead-contacts.ts.
 *
 * - The SQL conditions readers use to match a lead on any of its contacts'
 *   phones or emails (`leadHasPhone`, `leadHasEmail`, ...). They are written
 *   against the outer `leads` row, so they fit any query that selects from
 *   `leads` without an alias, in its WHERE or in the field list of a select
 *   with a join. Never put one directly in the field list of a select from
 *   `leads` alone: Drizzle then renders `leads.id` as a bare "id", which the
 *   sub-query reads as `lc.id` (unit 3.10b). The lead's own `phone` / `workingEmail` /
 *   `publishedEmailCandidate` are kept in the test, so a lead matches
 *   exactly as it did before 3.10 and also on any other contact.
 * - `createPrimaryContactsInTx`: every path that inserts leads (hand add, CSV
 *   import, N8N, campaign import, lead from a call, the seed) creates the
 *   lead's one contact, the primary, from the person it was given.
 * - `mirrorLeadToPrimaryInTx`: rule 2's mirror the other way round, for the
 *   existing edit paths (Edit details, "Use as working email", "Add email",
 *   an email given with an outcome, the import's and N8N's fill of empty
 *   fields): `applyLeadChangeInTx` calls it whenever a change sets the lead's
 *   person, role, phone or working email, so the primary contact keeps
 *   matching the lead.
 */

type Reader = Pick<Database, "select" | "insert" | "update" | "execute">;

/** An email as the CRM compares them (trimmed, lower case), as SQL on a column. */
function emailKeySql(column: SQL | typeof leadContacts.email): SQL {
  return sql`lower(btrim(${column}))`;
}

/** Any contact of the outer `leads` row has this phone (ten digits). */
function contactHasPhone(phone: string | SQL): SQL {
  return sql`exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and lc.phone = ${phone})`;
}

/** The outer `leads` row has this phone: its working phone or any contact's. */
export function leadHasPhone(phone: string | SQL): SQL {
  return sql`(${leads.phone} = ${phone} or ${contactHasPhone(phone)})`;
}

/** The outer `leads` row has one of these phones (working phone or any contact's). Never true for an empty list. */
export function leadHasPhoneIn(phones: string[]): SQL {
  if (!phones.length) return sql`false`;
  const list = sql.join(
    phones.map((p) => sql`${p}`),
    sql`, `,
  );
  return sql`(${leads.phone} in (${list}) or exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and lc.phone in (${list})))`;
}

/** Any contact's phone of the outer `leads` row contains these digits (search). */
export function leadPhoneContains(digits: string): SQL {
  return sql`(${leads.phone} like ${`%${digits}%`} or exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and lc.phone like ${`%${digits}%`}))`;
}

/** Any contact's name or email of the outer `leads` row matches this ILIKE pattern (search). */
export function contactMatchesPattern(pattern: string): SQL {
  return sql`exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and (lc.name ilike ${pattern} or lc.email ilike ${pattern}))`;
}

/**
 * The outer `leads` row has one of these email keys (already trimmed and
 * lower case): its working email, its published candidate, or any
 * contact's email. Never true for an empty list.
 */
export function leadHasEmail(keys: string[]): SQL {
  if (!keys.length) return sql`false`;
  const list = sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  );
  return sql`(${emailKeySql(sql`${leads.workingEmail}`)} in (${list}) or ${emailKeySql(sql`${leads.publishedEmailCandidate}`)} in (${list}) or exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and lower(btrim(lc.email)) in (${list})))`;
}

/**
 * The outer `leads` row has this email key as an address the CRM sends to:
 * its working email or any contact's email (not the published candidate,
 * which nobody has confirmed).
 */
export function leadHasSendableEmail(key: string): SQL {
  return sql`(${emailKeySql(sql`${leads.workingEmail}`)} = ${key} or exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and lower(btrim(lc.email)) = ${key}))`;
}

type ContactRow = typeof leadContacts.$inferSelect;

export function toContactView(row: ContactRow): ContactView {
  return {
    id: row.id,
    name: row.name,
    role: isContactRole(row.role) ? row.role : "other",
    phone: row.phone,
    email: row.email,
    notes: row.notes,
    isPrimary: row.isPrimary,
  };
}

/** The lead's contacts, the primary first, then oldest first. */
export async function loadContacts(reader: Reader, leadId: string): Promise<ContactView[]> {
  const rows = await reader
    .select()
    .from(leadContacts)
    .where(eq(leadContacts.leadId, leadId))
    .orderBy(desc(leadContacts.isPrimary), asc(leadContacts.createdAt), asc(leadContacts.id));
  return rows.map(toContactView);
}

/** Several leads' contacts, by lead id (each list as `loadContacts` orders it). */
export async function loadContactsFor(reader: Reader, leadIds: string[]): Promise<Map<string, ContactView[]>> {
  const out = new Map<string, ContactView[]>();
  if (!leadIds.length) return out;
  const rows = await reader
    .select()
    .from(leadContacts)
    .where(inArray(leadContacts.leadId, leadIds))
    .orderBy(desc(leadContacts.isPrimary), asc(leadContacts.createdAt), asc(leadContacts.id));
  for (const row of rows) {
    const list = out.get(row.leadId) ?? [];
    list.push(toContactView(row));
    out.set(row.leadId, list);
  }
  return out;
}

/** The contact of this lead whose phone is `phone`, the primary first; null when none has it. */
export async function contactIdForPhone(reader: Reader, leadId: string, phone: string | null | undefined): Promise<string | null> {
  if (!phone) return null;
  const [row] = await reader
    .select({ id: leadContacts.id })
    .from(leadContacts)
    .where(and(eq(leadContacts.leadId, leadId), eq(leadContacts.phone, phone)))
    .orderBy(desc(leadContacts.isPrimary), asc(leadContacts.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/** The contact of this lead whose email is `email` (compared trimmed, ignoring case), the primary first. */
export async function contactIdForEmail(reader: Reader, leadId: string, email: string | null | undefined): Promise<string | null> {
  const key = (email ?? "").trim().toLowerCase();
  if (!key) return null;
  const [row] = await reader
    .select({ id: leadContacts.id })
    .from(leadContacts)
    .where(and(eq(leadContacts.leadId, leadId), sql`lower(btrim(${leadContacts.email})) = ${key}`))
    .orderBy(desc(leadContacts.isPrimary), asc(leadContacts.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/** The notes a free-text role that isn't one of the four keeps ("Role: Executive Director"), or null. */
export function roleNote(text: string | null | undefined): string | null {
  const t = (text ?? "").trim();
  if (!t) return null;
  if (["owner", "office manager", "decision maker"].includes(t.toLowerCase())) return null;
  return `Role: ${t}`;
}

const blank = (v: string | null | undefined) => !v || !v.trim();

/**
 * The lead's first contact, the primary, from the person it was given, for
 * every path that inserts leads. One contact per lead that has a name, a
 * phone or a working email and no contact yet (a lead with no person at all
 * gets none until one is added); the role is read from the free-text role
 * (`roleFromText`), whose own words are kept in the notes when they aren't
 * one of the four roles. The same rule as migration 0066's backfill.
 */
export async function createPrimaryContactsInTx(reader: Reader, leadIds: string[], createdById: string | null): Promise<void> {
  if (!leadIds.length) return;
  const rows = await reader
    .select({
      id: leads.id,
      personName: leads.personName,
      contactRole: leads.contactRole,
      phone: leads.phone,
      workingEmail: leads.workingEmail,
    })
    .from(leads)
    .where(inArray(leads.id, leadIds));
  // Unit 3.10b: which of these leads already have a contact, read from lead_contacts on its own. (A correlated
  // `exists (... lc.lead_id = ${leads.id})` in this select's field list rendered the column as a bare "id",
  // which the sub-query read as lc.id, so every lead looked contact-less and Restore added a second primary.)
  const withContact = new Set(
    (await reader.select({ leadId: leadContacts.leadId }).from(leadContacts).where(inArray(leadContacts.leadId, leadIds))).map(
      (r) => r.leadId,
    ),
  );
  const values = rows
    .filter((r) => !withContact.has(r.id) && (!blank(r.personName) || r.phone || !blank(r.workingEmail)))
    .map((r) => ({
      leadId: r.id,
      name: blank(r.personName) ? null : r.personName,
      role: roleFromText(r.contactRole),
      phone: r.phone,
      email: blank(r.workingEmail) ? null : r.workingEmail,
      notes: roleNote(r.contactRole),
      isPrimary: true,
      createdById,
      updatedById: createdById,
    }));
  for (let i = 0; i < values.length; i += 500) await reader.insert(leadContacts).values(values.slice(i, i + 500));
}

/** The lead columns that mirror the primary contact. */
export const MIRRORED_LEAD_COLUMNS = ["personName", "contactRole", "phone", "workingEmail"] as const;

/** Whether a lead change sets any column the primary contact mirrors. */
export function touchesPrimary(set: Record<string, unknown>): boolean {
  return MIRRORED_LEAD_COLUMNS.some((c) => c in set);
}

/**
 * Rule 2, the edit paths' side: after a change set the lead's person, role,
 * phone or working email (`set`), the primary contact takes the same values
 * (`after` is the lead as saved). A lead with no primary gets one from the
 * lead's values when it has a name, phone or email. Nothing is written when
 * the primary already matches (a contact action's own mirror comes back here).
 * A typed role becomes the primary's role (`roleFromText`: a title like
 * "Executive Director" is Other, and is written to the notes when they are
 * empty); an emptied role leaves the primary's role as it is.
 */
export async function mirrorLeadToPrimaryInTx(
  reader: Reader,
  after: Pick<typeof leads.$inferSelect, "id" | "personName" | "contactRole" | "phone" | "workingEmail">,
  set: Partial<Record<(typeof MIRRORED_LEAD_COLUMNS)[number], unknown>>,
  byId: string | null,
): Promise<void> {
  const [primary] = await reader
    .select()
    .from(leadContacts)
    .where(and(eq(leadContacts.leadId, after.id), eq(leadContacts.isPrimary, true)))
    .limit(1);
  if (!primary) {
    if (blank(after.personName) && !after.phone && blank(after.workingEmail)) return;
    const [any] = await reader.select({ id: leadContacts.id }).from(leadContacts).where(eq(leadContacts.leadId, after.id)).limit(1);
    if (any) {
      // Contacts but no primary (only if one was removed outside the Contacts list): the oldest becomes it.
      await reader.update(leadContacts).set({ isPrimary: true, updatedAt: new Date() }).where(eq(leadContacts.id, any.id));
      return mirrorLeadToPrimaryInTx(reader, after, set, byId);
    }
    await createPrimaryContactsInTx(reader, [after.id], byId);
    return;
  }
  const next: Partial<typeof leadContacts.$inferInsert> = {};
  if ("personName" in set) {
    const name = blank(after.personName) ? null : after.personName;
    if (name !== primary.name) next.name = name;
  }
  if ("phone" in set && after.phone !== primary.phone) next.phone = after.phone;
  if ("workingEmail" in set) {
    const email = blank(after.workingEmail) ? null : after.workingEmail;
    if ((email ?? "").trim().toLowerCase() !== (primary.email ?? "").trim().toLowerCase()) next.email = email;
  }
  if ("contactRole" in set && !blank(after.contactRole)) {
    const role: ContactRole = roleFromText(after.contactRole);
    if (role !== primary.role) next.role = role;
    const note = role === "other" ? roleNote(after.contactRole) : null;
    if (note && blank(primary.notes)) next.notes = note;
  }
  if (!Object.keys(next).length) return;
  await reader
    .update(leadContacts)
    .set({ ...next, updatedById: byId, updatedAt: new Date() })
    .where(eq(leadContacts.id, primary.id));
}

/**
 * Unit 3.10 (done rules several-contacts.md 5 and 6): the leads holding any
 * of these phones, as (phone, lead) pairs: their working phone or any
 * contact's. Trash is not filtered out here; the caller reads the leads and
 * applies its own rule. A lead holding two of the phones appears once per
 * phone.
 */
export async function phoneHolders(reader: Reader, phones: string[]): Promise<{ phone: string; leadId: string }[]> {
  const list = [...new Set(phones.filter(Boolean))];
  if (!list.length) return [];
  const own = await reader
    .select({ phone: leads.phone, leadId: leads.id })
    .from(leads)
    .where(inArray(leads.phone, list));
  const viaContacts = await reader
    .select({ phone: leadContacts.phone, leadId: leadContacts.leadId })
    .from(leadContacts)
    .where(inArray(leadContacts.phone, list));
  const seen = new Set<string>();
  const out: { phone: string; leadId: string }[] = [];
  for (const r of [...own, ...viaContacts]) {
    if (!r.phone) continue;
    const key = `${r.phone}:${r.leadId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ phone: r.phone, leadId: r.leadId });
  }
  return out;
}
