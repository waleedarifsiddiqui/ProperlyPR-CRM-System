import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import { leadComments, leads, organizations, users } from "@/db/schema";
import type { CommentView, MentionChoice } from "@/lib/comments";
import { isUuid } from "@/lib/lead-query";
import type { ChangeEntry } from "@/lib/lead-types";
import { NotFoundError } from "./errors";
import { canViewLead, type Viewer } from "./lead-access";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Unit 3.5: the reading side of comments with @mentions (the writers and the
 * module comment are in src/server/comments.ts). No session here: callers
 * (the lead record, the organization record, its calls and conversation, the
 * live transport) have already checked who is asking. Kept apart from the
 * writers so the live transport doesn't load Auth.js.
 */

type Reader = Database | Tx;

const authors = alias(users, "comment_authors");
const NOT_FOUND = "That comment no longer exists or isn't yours to see.";

/** Why a rep who can't normally see a lead may open it: a live comment mentioning them, and who wrote it. */
export interface MentionAccess {
  commentId: string;
  authorName: string;
}

/**
 * Rule 4: whether a comment on this lead that hasn't been removed mentions
 * this person, with the newest such comment's author (the record's banner).
 * Null for admins (who see every lead anyway), a lead in Trash, or no such
 * comment. Callers ask only after `canViewLead` said no, and treat a "yes" as
 * read-only.
 */
export async function mentionAccess(reader: Reader, viewer: Pick<Viewer, "id" | "role">, leadId: string): Promise<MentionAccess | null> {
  if (viewer.role === "admin" || !isUuid(leadId) || !isUuid(viewer.id)) return null;
  const [row] = await reader
    .select({ id: leadComments.id, authorName: authors.name, authorEmail: authors.email })
    .from(leadComments)
    .innerJoin(leads, eq(leadComments.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(authors, eq(leadComments.authorId, authors.id))
    .where(
      and(
        eq(leadComments.leadId, leadId),
        isNull(leadComments.deletedAt),
        sql`${leadComments.mentions} @> array[${viewer.id}]::uuid[]`,
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
      ),
    )
    .orderBy(desc(leadComments.createdAt), desc(leadComments.id))
    .limit(1);
  if (!row) return null;
  return { commentId: row.id, authorName: authorLabel(row.authorName, row.authorEmail) };
}

/** `canViewLead`, or (rule 4) a mention; for the record's readers. */
export async function canReadLead(reader: Reader, viewer: Viewer, lead: { id: string; assignedRepId: string | null }): Promise<boolean> {
  return canViewLead(viewer, lead.assignedRepId) || (await mentionAccess(reader, viewer, lead.id)) !== null;
}

/** Everyone a live comment on this lead mentions (rule 4's current holders, admins included). */
export async function mentionHolders(reader: Reader, leadId: string): Promise<string[]> {
  const rows = await reader
    .select({ mentions: leadComments.mentions })
    .from(leadComments)
    .where(and(eq(leadComments.leadId, leadId), isNull(leadComments.deletedAt)));
  return [...new Set(rows.flatMap((r) => r.mentions))];
}

export function authorLabel(name: string | null, email: string | null): string {
  return email ? (displayName({ name, email }) ?? email) : "Former user";
}

/** Approved users, for the "@" picker (rule 2) and to check the people a comment mentions. */
export async function loadMentionChoices(reader: Reader): Promise<MentionChoice[]> {
  const rows = await reader
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.status, "approved"))
    .orderBy(asc(users.name), asc(users.email))
    .limit(500);
  return rows.map((u) => ({ id: u.id, name: displayName(u) ?? u.email, email: u.email }));
}

/**
 * The lead's newest 300 comments for the timeline, oldest first (the timeline merges
 * them with its other entries by time). A removed comment keeps its place
 * and author but loses its text and mentions.
 */
export async function loadLeadComments(reader: Reader, viewer: Pick<Viewer, "id" | "role">, leadId: string): Promise<CommentView[]> {
  const rows = await reader
    .select({
      id: leadComments.id,
      authorId: leadComments.authorId,
      authorName: authors.name,
      authorEmail: authors.email,
      body: leadComments.body,
      mentions: leadComments.mentions,
      editedAt: leadComments.editedAt,
      deletedAt: leadComments.deletedAt,
      createdAt: leadComments.createdAt,
    })
    .from(leadComments)
    .leftJoin(authors, eq(leadComments.authorId, authors.id))
    .where(eq(leadComments.leadId, leadId))
    // The newest 300, shown oldest first.
    .orderBy(desc(leadComments.createdAt), desc(leadComments.id))
    .limit(300)
    .then((newest) => newest.reverse());
  const ids = [...new Set(rows.filter((r) => !r.deletedAt).flatMap((r) => r.mentions))];
  const names: Record<string, string> = {};
  if (ids.length) {
    const people = await reader.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, ids));
    for (const p of people) names[p.id] = displayName(p) ?? p.email;
  }
  return rows.map((r) => toView(r, viewer, names));
}

export function toView(
  r: {
    id: string;
    authorId: string | null;
    authorName: string | null;
    authorEmail: string | null;
    body: string;
    mentions: string[];
    editedAt: Date | null;
    deletedAt: Date | null;
    createdAt: Date;
  },
  viewer: Pick<Viewer, "id" | "role">,
  names: Record<string, string>,
): CommentView {
  const removed = r.deletedAt !== null;
  const mine = r.authorId !== null && r.authorId === viewer.id;
  return {
    id: r.id,
    at: r.createdAt.toISOString(),
    authorId: r.authorId,
    authorName: authorLabel(r.authorName, r.authorEmail),
    body: removed ? "" : r.body,
    mentions: removed ? [] : r.mentions,
    names: removed ? {} : Object.fromEntries(r.mentions.filter((id) => names[id]).map((id) => [id, names[id]])),
    editedAt: removed ? null : (r.editedAt?.toISOString() ?? null),
    removed,
    canEdit: !removed && mine,
    canDelete: !removed && (mine || viewer.role === "admin"),
  };
}

/**
 * For another server instance (the Postgres transport, src/server/live-transport.ts):
 * the `comment` change and who a mention lets in now, re-read. Null if the
 * comment isn't on that lead.
 */
export async function loadCommentChange(
  db: Database,
  commentId: string,
  leadId: string,
  organizationName: string,
  status: ChangeEntry["toStatus"],
): Promise<{ change: ChangeEntry; alsoVisibleTo: string[] } | null> {
  const [row] = await db
    .select({ id: leadComments.id, at: leadComments.updatedAt, authorName: authors.name, authorEmail: authors.email })
    .from(leadComments)
    .leftJoin(authors, eq(leadComments.authorId, authors.id))
    .where(and(eq(leadComments.id, commentId), eq(leadComments.leadId, leadId)))
    .limit(1);
  if (!row) return null;
  return {
    change: {
      id: row.id,
      leadId,
      organizationName,
      kind: "comment",
      fromStatus: status,
      toStatus: status,
      note: null,
      actorName: authorLabel(row.authorName, row.authorEmail),
      at: row.at.toISOString(),
    },
    alsoVisibleTo: await mentionHolders(db, leadId),
  };
}

/** One comment as this viewer sees it (a writer's reply). */
export async function loadCommentView(reader: Reader, viewer: Pick<Viewer, "id" | "role">, commentId: string): Promise<CommentView> {
  const [row] = await reader
    .select({
      id: leadComments.id,
      authorId: leadComments.authorId,
      authorName: authors.name,
      authorEmail: authors.email,
      body: leadComments.body,
      mentions: leadComments.mentions,
      editedAt: leadComments.editedAt,
      deletedAt: leadComments.deletedAt,
      createdAt: leadComments.createdAt,
    })
    .from(leadComments)
    .leftJoin(authors, eq(leadComments.authorId, authors.id))
    .where(eq(leadComments.id, commentId))
    .limit(1);
  if (!row) throw new NotFoundError(NOT_FOUND);
  const names: Record<string, string> = {};
  if (row.mentions.length) {
    const people = await reader.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, row.mentions));
    for (const p of people) names[p.id] = displayName(p) ?? p.email;
  }
  return toView(row, viewer, names);
}
