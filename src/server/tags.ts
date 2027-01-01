import { and, asc, count, eq, ne, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leadTags, leads, organizations, tags } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { isTagColor, parseTagName, TAG_COLORS, type TagAdminView, type TagChip, type TagColor } from "@/lib/tags";
import { requireAdmin, requireUser } from "@/server/auth";
import { audit, auditDiff } from "./audit";
import { ConflictError, InvalidInputError, NotFoundError } from "./errors";
import { applyLeadChangeInTx, publishAppliedChange } from "./leads";

/**
 * Tags (unit 3.4b; done rule duplicates.md 6).
 *
 * - Admins create, rename, recolour and delete tags (Settings → Tags):
 *   `requireAdmin()` here, whatever the screen shows. A name is unique
 *   whatever its case (`tags_name_unique` on `lower(name)`); the colour is
 *   one of the fixed palette's (src/lib/tags.ts). Deleting a tag removes it
 *   from every lead (`lead_tags` cascades); the Settings card asks first,
 *   saying how many leads carry it, and sends that count back, so a tag put
 *   on more leads since the question is not deleted without asking again.
 * - Anyone who may edit the lead (`canEditLead`: admins, reps on their own
 *   and unassigned leads) adds or removes its tags, from the record and the
 *   slide-over. Each change goes through the usual lead write path
 *   (`applyLeadChangeInTx`): the lead is locked, the person checked, one
 *   "edit" timeline row ("Added tag “Board member”."), a new version, and
 *   `lead.changed` after the commit so open lists show the chip at once.
 * - Every approved user may read the tag list (the picker and the filter).
 */

const NOT_FOUND_TAG = "That tag no longer exists. Reload the page to see the current tags.";

/** Every tag, in name order, as chips (the picker and the Organizations list's filter). */
export async function listTags(): Promise<TagChip[]> {
  await requireUser();
  const db = await getDb();
  const rows = await db
    .select({ id: tags.id, name: tags.name, color: tags.color })
    .from(tags)
    .orderBy(asc(sql`lower(${tags.name})`), asc(tags.id));
  return rows.map((r) => ({ id: r.id, name: r.name, color: isTagColor(r.color) ? r.color : "slate" }));
}

/** Every tag with how many leads carry it, Trash included (Settings → Tags, admins; what deleting it would remove). */
export async function listTagsForAdmin(): Promise<TagAdminView[]> {
  await requireAdmin();
  const db = await getDb();
  const rows = await db
    .select({
      id: tags.id,
      name: tags.name,
      color: tags.color,
      leadCount: sql<number>`(select count(*)::int from ${leadTags} where ${leadTags.tagId} = ${tags.id})`.mapWith(Number),
    })
    .from(tags)
    .orderBy(asc(sql`lower(${tags.name})`), asc(tags.id));
  return rows.map((r) => ({ id: r.id, name: r.name, color: isTagColor(r.color) ? r.color : "slate", leadCount: r.leadCount }));
}

function readColor(value: unknown): TagColor {
  if (!isTagColor(value)) {
    throw new InvalidInputError(`Pick one of the colours: ${Object.values(TAG_COLORS).map((c) => c.label).join(", ")}.`);
  }
  return value;
}

function readName(value: unknown): string {
  const parsed = parseTagName(value);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  return parsed.name;
}

/** Postgres' unique violation on `tags_name_unique` (another tag has this name, whatever its case). */
function isNameTaken(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } } | null;
  const code = e?.code ?? e?.cause?.code;
  return code === "23505";
}

async function assertNameFree(name: string, exceptId: string | null): Promise<void> {
  const db = await getDb();
  const [taken] = await db
    .select({ name: tags.name })
    .from(tags)
    .where(and(sql`lower(${tags.name}) = lower(${name})`, exceptId ? ne(tags.id, exceptId) : undefined))
    .limit(1);
  if (taken) throw new ConflictError(`There is already a tag called “${taken.name}”.`);
}

/** A new tag (admins). */
export async function createTag(input: { name: unknown; color: unknown }): Promise<TagAdminView> {
  const user = await requireAdmin();
  const name = readName(input?.name);
  const color = readColor(input?.color);
  await assertNameFree(name, null);
  const db = await getDb();
  try {
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(tags).values({ name, color, createdById: user.id }).returning();
      // Unit 6.3 (done rule platform.md 7).
      await audit(tx, { actor: user, action: "settings.tag_created", target: { type: "tag", id: created.id, label: name }, after: { name, color } });
      return created;
    });
    return { id: row.id, name: row.name, color, leadCount: 0 };
  } catch (error) {
    if (isNameTaken(error)) throw new ConflictError(`There is already a tag called “${name}”.`);
    throw error;
  }
}

/** Renames or recolours a tag (admins). The leads carrying it show the new name and colour. */
export async function updateTag(tagId: string, input: { name?: unknown; color?: unknown }): Promise<TagAdminView> {
  const user = await requireAdmin();
  if (typeof tagId !== "string" || !isUuid(tagId)) throw new NotFoundError(NOT_FOUND_TAG);
  const set: { name?: string; color?: TagColor; updatedAt: Date } = { updatedAt: new Date() };
  if (input?.name !== undefined) set.name = readName(input.name);
  if (input?.color !== undefined) set.color = readColor(input.color);
  if (set.name) await assertNameFree(set.name, tagId);
  const db = await getDb();
  try {
    const row = await db.transaction(async (tx) => {
      const [before] = await tx.select({ name: tags.name, color: tags.color }).from(tags).where(eq(tags.id, tagId)).for("update").limit(1);
      const [updated] = await tx.update(tags).set(set).where(eq(tags.id, tagId)).returning();
      if (!updated || !before) throw new NotFoundError(NOT_FOUND_TAG);
      // Unit 6.3: the name and colour as they were and are.
      const changes = auditDiff(before, { name: updated.name, color: updated.color });
      if (changes) {
        await audit(tx, { actor: user, action: "settings.tag_changed", target: { type: "tag", id: tagId, label: updated.name }, ...changes });
      }
      return updated;
    });
    const [{ n }] = await db.select({ n: count() }).from(leadTags).where(eq(leadTags.tagId, tagId));
    return { id: row.id, name: row.name, color: isTagColor(row.color) ? row.color : "slate", leadCount: n };
  } catch (error) {
    if (isNameTaken(error)) throw new ConflictError(`There is already a tag called “${set.name}”.`);
    throw error;
  }
}

/**
 * Deletes a tag and takes it off every lead (admins). `expectedCount` is the
 * number of leads the confirmation named: if more leads carry it now, nothing
 * is deleted and the person is asked again with the new number.
 */
export async function deleteTag(tagId: string, expectedCount: number): Promise<{ id: string; removedFrom: number }> {
  const user = await requireAdmin();
  if (typeof tagId !== "string" || !isUuid(tagId)) throw new NotFoundError(NOT_FOUND_TAG);
  const db = await getDb();
  return db.transaction(async (tx) => {
    const [tag] = await tx.select().from(tags).where(eq(tags.id, tagId)).for("update").limit(1);
    if (!tag) throw new NotFoundError(NOT_FOUND_TAG);
    const [{ n }] = await tx.select({ n: count() }).from(leadTags).where(eq(leadTags.tagId, tagId));
    if (typeof expectedCount !== "number" || !Number.isFinite(expectedCount) || n > expectedCount) {
      throw new ConflictError(
        `“${tag.name}” is now on ${n} ${n === 1 ? "lead" : "leads"}. Nothing was deleted; delete it again to remove it from all of them.`,
      );
    }
    await tx.delete(tags).where(eq(tags.id, tagId));
    // Unit 6.3: a permanent delete keeps the whole row as `before`, and how many leads lost it.
    await audit(tx, { actor: user, action: "settings.tag_deleted", target: { type: "tag", id: tagId, label: tag.name }, before: { ...tag }, details: { removedFromLeads: n } });
    return { id: tagId, removedFrom: n };
  });
}

/**
 * Adds a tag to a lead, or takes it off (`on` false), through the usual lead
 * write path (see the module comment). Adding a tag the lead already has, or
 * removing one it doesn't, changes nothing and writes no row. Refused: a lead
 * the person may not edit (`ForbiddenError`), in Trash or gone, or a tag that
 * no longer exists (`NotFoundError`).
 */
export async function setLeadTag(leadId: string, tagId: string, on: boolean): Promise<LeadSummary> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  if (typeof tagId !== "string" || !isUuid(tagId)) throw new NotFoundError(NOT_FOUND_TAG);
  const add = on === true;
  const db = await getDb();
  const outcome = await db.transaction(async (tx) => {
    // The tag first (key share: a delete of the tag waits for this change, or this one for the delete),
    // then the lead (FOR UPDATE, the lock applyLeadChangeInTx takes again below), so whether the lead
    // has the tag is read under the lead's lock.
    const [tag] = await tx.select({ id: tags.id, name: tags.name }).from(tags).where(eq(tags.id, tagId)).for("key share").limit(1);
    if (!tag) throw new NotFoundError(NOT_FOUND_TAG);
    const [locked] = await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).for("update").limit(1);
    if (!locked) throw new NotFoundError();
    const [has] = await tx
      .select({ tagId: leadTags.tagId })
      .from(leadTags)
      .where(and(eq(leadTags.leadId, leadId), eq(leadTags.tagId, tagId)))
      .limit(1);
    const changes = add !== Boolean(has);
    // Checks the person may edit the lead (and that it isn't in Trash) before anything is written;
    // with nothing to change it writes no row.
    const applied = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
      set: {},
      history: changes
        ? {
            kind: "edit",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "manual",
            note: add ? `Added tag “${tag.name}”.` : `Removed tag “${tag.name}”.`,
          }
        : null,
    }));
    if (changes && add) await tx.insert(leadTags).values({ leadId, tagId, addedById: user.id }).onConflictDoNothing();
    if (changes && !add) await tx.delete(leadTags).where(and(eq(leadTags.leadId, leadId), eq(leadTags.tagId, tagId)));
    if (changes) {
      // Unit 6.3: the tag on the lead (the lead's own "edit" row changes no column, so it writes none).
      const [org] = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .where(eq(leads.id, leadId))
        .limit(1);
      await audit(tx, {
        actor: user,
        action: add ? "lead.tag_added" : "lead.tag_removed",
        target: { type: "lead", id: leadId, label: org?.name ?? "" },
        before: add ? null : { tag: tag.name },
        after: add ? { tag: tag.name } : null,
        details: { tagId, organizationId: org?.id ?? null },
      });
    }
    return applied;
  });
  const result = await publishAppliedChange(db, user, leadId, outcome);
  return result.lead;
}
