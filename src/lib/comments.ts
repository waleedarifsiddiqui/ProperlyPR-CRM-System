/**
 * Comments with @mentions on a lead (unit 3.5; done rules `docs/done/comments.md`).
 * Pure and safe in the browser: the server (src/server/comments.ts) stores and
 * checks comments with these, and the composer and the timeline
 * (src/components/leads/lead-comments.tsx) write and show them.
 *
 * How a mention is stored: the body is plain text in which each mention is a
 * token `<@user-uuid>`; the comment's `mentions` column lists the same ids
 * (deduplicated). The token carries the person, never their name, so a
 * renamed user shows under their new name. When shown, a token whose id is in
 * `mentions` becomes "@Name", highlighted; anything else is shown as typed.
 */

/** The most characters a comment's stored body may have (mention tokens count as 39 each). */
export const COMMENT_MAX_LENGTH = 2000;

/** The most different people one comment may mention. */
export const COMMENT_MAX_MENTIONS = 20;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** `<@uuid>`, the stored form of one mention. */
export function mentionToken(userId: string): string {
  return `<@${userId.toLowerCase()}>`;
}

/** The ids mentioned in a body, in order of first appearance, once each. */
export function mentionedIds(body: string): string[] {
  const seen = new Set<string>();
  for (const match of body.matchAll(new RegExp(`<@(${UUID})>`, "gi"))) seen.add(match[1].toLowerCase());
  return [...seen];
}

/** One piece of a comment's text as shown: plain text, or a mention of a person. */
export type CommentPart = { kind: "text"; text: string } | { kind: "mention"; userId: string; name: string };

/**
 * Splits a stored body into text and mentions for showing. Only tokens whose
 * id is in `mentions` become mentions (named from `names`, or "former user"
 * when the account is gone); any other `<@…>` stays as typed.
 */
export function commentParts(body: string, mentions: readonly string[], names: Readonly<Record<string, string>>): CommentPart[] {
  const known = new Set(mentions.map((id) => id.toLowerCase()));
  const parts: CommentPart[] = [];
  let last = 0;
  for (const match of body.matchAll(new RegExp(`<@(${UUID})>`, "gi"))) {
    const id = match[1].toLowerCase();
    if (!known.has(id)) continue;
    const at = match.index ?? 0;
    if (at > last) parts.push({ kind: "text", text: body.slice(last, at) });
    parts.push({ kind: "mention", userId: id, name: names[id] ?? "former user" });
    last = at + match[0].length;
  }
  if (last < body.length) parts.push({ kind: "text", text: body.slice(last) });
  return parts;
}

/**
 * What the composer shows for a stored body: each known mention as the label
 * the picker would give it ("@Name", or "@Name (email)" when another choice
 * has the same name: `mentionLabel`), so an edit starts from the text as the
 * person sees it and two people with one name stay two people. A mentioned
 * person who is no longer a choice (e.g. since disabled) keeps "@Name", made
 * unique if it clashes. Returns the text and its mentions, for `composeBody`.
 */
export function bodyToDraft(
  body: string,
  mentions: readonly string[],
  names: Readonly<Record<string, string>>,
  choices: readonly MentionChoice[] = [],
): { text: string; picked: PickedMention[] } {
  const picked = new Map<string, PickedMention>();
  const used = new Map<string, string>();
  const labelFor = (userId: string, name: string): string => {
    const known = picked.get(userId);
    if (known) return known.label;
    const choice = choices.find((c) => c.id === userId);
    let label = choice ? mentionLabel(choice, choices) : `@${name}`;
    if (used.has(label) && used.get(label) !== userId) label = `@${name} (${userId.slice(0, 8)})`;
    used.set(label, userId);
    picked.set(userId, { id: userId, label });
    return label;
  };
  const text = commentParts(body, mentions, names)
    .map((part) => (part.kind === "text" ? part.text : labelFor(part.userId, part.name)))
    .join("");
  return { text, picked: [...picked.values()] };
}

/** A person picked in the composer, and the text ("@Jane Doe") the pick put in the box. */
export interface PickedMention {
  id: string;
  label: string;
}

/**
 * The stored body for what the composer shows: each picked person's label
 * ("@Jane Doe") becomes their token. Longer labels go first, so "@Ann Lee"
 * isn't taken for "@Ann", and a label counts only where it ends a word, so
 * "@Ann" doesn't match the start of a typed "@Anne". A label the person has
 * since edited away stays as the text they left (no mention).
 */
export function composeBody(text: string, picked: readonly PickedMention[]): string {
  const sorted = [...picked].sort((a, b) => b.label.length - a.label.length);
  if (!sorted.length) return text;
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:${sorted.map((p) => escape(p.label)).join("|")})(?![\\p{L}\\p{N}_])`, "gu");
  const byLabel = new Map(sorted.map((p) => [p.label, p.id]));
  return text.replace(pattern, (label) => mentionToken(byLabel.get(label)!));
}

/** Normalises a body for saving: Windows line breaks become "\n", and it is trimmed. */
export function cleanCommentBody(body: string): string {
  return body.replace(/\r\n?/g, "\n").trim();
}

/** Why a body can't be saved, or null. */
export function commentBodyProblem(body: string): string | null {
  if (!body) return "Write something first.";
  if (body.length > COMMENT_MAX_LENGTH) {
    return `That comment is too long: ${body.length} characters, at most ${COMMENT_MAX_LENGTH} (each mention counts as 39).`;
  }
  if (mentionedIds(body).length > COMMENT_MAX_MENTIONS) return `A comment can mention at most ${COMMENT_MAX_MENTIONS} people.`;
  return null;
}

/** One comment as the record and the slide-over show it. */
export interface CommentView {
  id: string;
  /** ISO instant it was written. */
  at: string;
  authorId: string | null;
  authorName: string;
  /** The stored body (`<@id>` tokens); empty for a removed comment. */
  body: string;
  /** Who it mentions (ids); empty for a removed comment. */
  mentions: string[];
  /** Names of the people it mentions, by id (for showing the tokens). */
  names: Record<string, string>;
  /** ISO instant of the last edit, or null. */
  editedAt: string | null;
  /** The comment was removed: only "comment removed" is shown. */
  removed: boolean;
  /** The viewer may edit it (its author, while it isn't removed). */
  canEdit: boolean;
  /** The viewer may remove it (its author, or an admin). */
  canDelete: boolean;
}

/** A person the "@" picker offers: approved users, by name and email. */
export interface MentionChoice {
  id: string;
  name: string;
  email: string;
}

/** The label the picker inserts for a person: "@Name", or "@Name (email)" when another choice has the same name. */
export function mentionLabel(choice: MentionChoice, choices: readonly MentionChoice[]): string {
  const same = choices.some((c) => c.id !== choice.id && c.name.toLowerCase() === choice.name.toLowerCase());
  return same ? `@${choice.name} (${choice.email})` : `@${choice.name}`;
}

/** Choices matching what was typed after "@" (name or email, case-insensitive), at most `limit`. */
export function filterMentionChoices(choices: readonly MentionChoice[], query: string, limit = 8): MentionChoice[] {
  const q = query.trim().toLowerCase();
  const list = q
    ? choices.filter((c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q))
    : [...choices];
  // Names that start with what was typed come first.
  list.sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)));
  return list.slice(0, limit);
}

/**
 * The "@…" being typed just before the caret, if any: where it starts and the
 * text after "@". An "@" counts only at the start or after a space or line
 * break (so "ann@example.org" doesn't open the picker), and the query ends at
 * a line break or after 40 characters.
 */
export function activeMentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > 40 || /[\n\r]/.test(query)) return null;
  return { start: at, query };
}

/** The record's anchor for a comment (`#comment-<id>`), where a mention notification scrolls to. */
export function commentAnchor(commentId: string): string {
  return `comment-${commentId}`;
}

/** Where a mention notification opens: the organization record, scrolled to the comment. */
export function commentHref(organizationId: string, commentId: string): string {
  return `/organizations/${organizationId}#${commentAnchor(commentId)}`;
}
