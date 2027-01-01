import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadComments, leads, notifications, organizations, users } from "@/db/schema";
import { cleanCommentBody, commentBodyProblem, mentionedIds, type CommentView } from "@/lib/comments";
import { isUuid } from "@/lib/lead-query";
import type { ChangeEntry } from "@/lib/lead-types";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit } from "./audit";
import { canReadLead, loadCommentView, mentionHolders } from "./comment-reads";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { publishLeadChange, publishNotificationsChanged } from "./events";
import { displayName, loadSummary } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Comments with @mentions on a lead (unit 3.5; done rules
 * `docs/done/comments.md`; docs/architecture.md, "Comments and mentions
 * (unit 3.5)").
 *
 * - Rule 1: anyone who can see the lead (`canViewLead`, or a mention, rule 4)
 *   writes comments; the author edits or removes their own, admins remove
 *   any. Removing is a soft delete: the timeline keeps a "comment removed"
 *   row and the text is never sent to a browser again.
 * - Rule 2: mentions are `<@id>` tokens (src/lib/comments.ts) of approved
 *   users; anything else is refused.
 * - Rule 3: each mentioned person except the author gets one `mention`
 *   notification per comment (a unique index makes a repeat insert do
 *   nothing, so an edit never notifies anyone twice). In-app only.
 * - Rule 4: `mentionAccess` (src/server/comment-reads.ts) is the one widening of who may *see* a lead. It
 *   is consulted only by the readers of the record (the lead detail, the
 *   organization record, its calls and conversation) after the normal rule
 *   says no; nothing that changes a lead, and no list, calls it. A viewer let
 *   in by it gets every `can…` flag false, and every writer keeps refusing
 *   them through `canEditLead` / `canViewLead`.
 * - Rule 5: each write publishes `lead.changed` (change kind `comment`, the
 *   lead itself unchanged) to those who can see the lead, plus the people a
 *   mention lets in before or after the write (`alsoVisibleTo`).
 * - Rule 6: nothing here writes `leads`; the lead's `version` doesn't move.
 */

type Reader = Database | Tx;

const NOT_FOUND = "That comment no longer exists or isn't yours to see.";


/** The lead, if this person may see it (normally or through a mention) and it isn't in Trash. */
async function readableLead(reader: Reader, user: CurrentUser, leadId: string) {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [lead] = await reader
    .select({ id: leads.id, assignedRepId: leads.assignedRepId })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (!lead || !(await canReadLead(reader, user, lead))) throw new NotFoundError();
  return lead;
}

/**
 * Checks a body from the browser: plain text within the limit, and every
 * mention an approved user. `kept`: on an edit, the people the comment
 * already mentions, who may stay even if their account has since been
 * disabled (only newly added mentions are checked). Returns the cleaned body
 * and its mentions.
 */
async function checkBody(reader: Reader, raw: unknown, kept: readonly string[] = []): Promise<{ body: string; mentions: string[] }> {
  if (typeof raw !== "string") throw new InvalidInputError("Write something first.");
  const body = cleanCommentBody(raw);
  const problem = commentBodyProblem(body);
  if (problem) throw new InvalidInputError(problem);
  const mentions = mentionedIds(body);
  const added = mentions.filter((id) => !kept.includes(id));
  if (added.length) {
    const found = await reader
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, added), eq(users.status, "approved")));
    if (found.length !== added.length) {
      throw new InvalidInputError("You can only mention people who use the CRM. Pick them from the list after typing @.");
    }
  }
  return { body, mentions };
}

/**
 * Rule 3: one `mention` notification for each person mentioned, except the
 * author, at most once per person per comment (the partial unique index
 * `notifications_mention_once`; a repeat does nothing). Returns who was told.
 */
async function notifyMentionsInTx(tx: Tx, input: { leadId: string; commentId: string; authorId: string; mentions: string[] }): Promise<string[]> {
  const values = input.mentions
    .filter((id) => id !== input.authorId)
    .map((userId) => ({ userId, kind: "mention" as const, leadId: input.leadId, commentId: input.commentId, actorId: input.authorId }));
  if (!values.length) return [];
  const rows = await tx.insert(notifications).values(values).onConflictDoNothing().returning({ userId: notifications.userId });
  return [...new Set(rows.map((r) => r.userId))];
}

/**
 * Rule 5: tells open records about a comment written, edited or removed:
 * `lead.changed` with the lead as it is (unchanged, rule 6) and a `comment`
 * change, for everyone who can see the lead and for `alsoVisibleTo` (those
 * a mention lets in, before or after the write).
 */
async function publishCommentChange(db: Database, input: { leadId: string; commentId: string; actorName: string; at: Date; alsoVisibleTo: string[] }) {
  const lead = await loadSummary(db, input.leadId);
  if (!lead) return;
  const change: ChangeEntry = {
    id: input.commentId,
    leadId: lead.id,
    organizationName: lead.organizationName,
    kind: "comment",
    fromStatus: lead.status,
    toStatus: lead.status,
    note: null,
    actorName: input.actorName,
    at: input.at.toISOString(),
  };
  publishLeadChange({ lead, change, previousAssignedRepId: lead.assignedRepId, alsoVisibleTo: [...new Set(input.alsoVisibleTo)] });
}

/**
 * Unit 6.3 (done rule platform.md 7): a comment's audit row, in its
 * transaction. The record is "Comment on <organization>"; the text is kept
 * as `text` (at most 2,000 characters, a comment's own limit).
 */
async function auditCommentInTx(
  tx: Tx,
  user: CurrentUser,
  action: "comment.added" | "comment.edited" | "comment.removed",
  comment: { id: string; leadId: string },
  change: { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null },
): Promise<void> {
  const [lead] = await tx
    .select({ organizationId: leads.organizationId, name: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, comment.leadId))
    .limit(1);
  await audit(tx, {
    actor: user,
    action,
    target: { type: "comment", id: comment.id, label: lead ? `Comment on ${lead.name}` : "Comment" },
    before: change.before ?? null,
    after: change.after ?? null,
    details: { leadId: comment.leadId, ...(lead ? { organizationId: lead.organizationId } : {}) },
  });
}

/**
 * Rule 1: writes a comment on a lead the person can see (normally, or
 * through a mention: rule 4 lets them comment). Notifies the people it
 * mentions (rule 3) in the same transaction, and tells open records after
 * the commit (rule 5).
 */
export async function addComment(leadId: unknown, rawBody: unknown, { now = new Date() }: { now?: Date } = {}): Promise<CommentView> {
  const user = await requireUser();
  const db = await getDb();
  if (typeof leadId !== "string") throw new NotFoundError();
  const { id, notified, before } = await db.transaction(async (tx) => {
    await readableLead(tx, user, leadId);
    const { body, mentions } = await checkBody(tx, rawBody);
    const before = await mentionHolders(tx, leadId);
    const [row] = await tx
      .insert(leadComments)
      .values({ leadId, authorId: user.id, body, mentions, createdAt: now, updatedAt: now })
      .returning({ id: leadComments.id });
    const notified = await notifyMentionsInTx(tx, { leadId, commentId: row.id, authorId: user.id, mentions });
    await auditCommentInTx(tx, user, "comment.added", { id: row.id, leadId }, { after: { text: body, mentions } });
    return { id: row.id, notified, before };
  });
  publishNotificationsChanged(notified);
  const view = await loadCommentView(db, user, id);
  await publishCommentChange(db, {
    leadId,
    commentId: id,
    actorName: view.authorName,
    at: now,
    alsoVisibleTo: [...before, ...view.mentions],
  });
  return view;
}

/** The comment, locked, with its lead checked readable for this person. */
async function lockComment(tx: Tx, user: CurrentUser, commentId: unknown) {
  if (typeof commentId !== "string" || !isUuid(commentId)) throw new NotFoundError(NOT_FOUND);
  const [row] = await tx.select().from(leadComments).where(eq(leadComments.id, commentId)).for("update").limit(1);
  if (!row) throw new NotFoundError(NOT_FOUND);
  try {
    await readableLead(tx, user, row.leadId);
  } catch (error) {
    if (error instanceof NotFoundError) throw new NotFoundError(NOT_FOUND);
    throw error;
  }
  if (row.deletedAt) throw new NotFoundError("That comment was removed.");
  return row;
}

/**
 * Rule 1: the author changes their own comment ("edited" is shown). People
 * it now mentions who weren't told about this comment before are notified
 * (rule 3: once per person per comment); people it no longer mentions lose
 * the access that mention gave (rule 4), unless another comment gives it.
 */
export async function editComment(commentId: unknown, rawBody: unknown, { now = new Date() }: { now?: Date } = {}): Promise<CommentView> {
  const user = await requireUser();
  const db = await getDb();
  const { leadId, id, notified, before } = await db.transaction(async (tx) => {
    const row = await lockComment(tx, user, commentId);
    if (row.authorId !== user.id) throw new ForbiddenError("Only the person who wrote a comment can edit it.");
    const { body, mentions } = await checkBody(tx, rawBody, row.mentions);
    const before = await mentionHolders(tx, row.leadId);
    if (body !== row.body) {
      await tx.update(leadComments).set({ body, mentions, editedAt: now, updatedAt: now }).where(eq(leadComments.id, row.id));
      await auditCommentInTx(tx, user, "comment.edited", row, { before: { text: row.body }, after: { text: body } });
    }
    const notified = await notifyMentionsInTx(tx, { leadId: row.leadId, commentId: row.id, authorId: user.id, mentions });
    return { leadId: row.leadId, id: row.id, notified, before };
  });
  publishNotificationsChanged(notified);
  const view = await loadCommentView(db, user, id);
  await publishCommentChange(db, { leadId, commentId: id, actorName: view.authorName, at: now, alsoVisibleTo: [...before, ...view.mentions] });
  return view;
}

/**
 * Rule 1: the author removes their own comment, or an admin removes anyone's.
 * Soft delete: the row stays (`deletedAt`, `deletedById`) and the timeline
 * shows "comment removed". Its mentions stop giving access (rule 4): a rep
 * who could only see the lead through it can't open it any more, and their
 * open record is told (they are in `alsoVisibleTo` this once).
 */
export async function deleteComment(commentId: unknown, { now = new Date() }: { now?: Date } = {}): Promise<{ id: string; leadId: string }> {
  const user = await requireUser();
  const db = await getDb();
  const { leadId, id, before } = await db.transaction(async (tx) => {
    const row = await lockComment(tx, user, commentId);
    if (row.authorId !== user.id && user.role !== "admin") {
      throw new ForbiddenError("Only the person who wrote a comment, or an admin, can remove it.");
    }
    const before = await mentionHolders(tx, row.leadId);
    await tx.update(leadComments).set({ deletedAt: now, deletedById: user.id, updatedAt: now }).where(eq(leadComments.id, row.id));
    await auditCommentInTx(tx, user, "comment.removed", row, { before: { text: row.body, deletedAt: null }, after: { deletedAt: now } });
    return { leadId: row.leadId, id: row.id, before };
  });
  const actorName = displayName(user) ?? user.email;
  await publishCommentChange(db, { leadId, commentId: id, actorName, at: now, alsoVisibleTo: before });
  return { id, leadId };
}
