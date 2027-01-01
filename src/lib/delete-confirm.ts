/**
 * Typed confirmation before deleting many (unit 3.22, done rules
 * `docs/done/delete-confirm.md`). Moving more than one lead to Trash asks the
 * person to type DELETE, exactly and in capitals, before the button works, and
 * the server action refuses the request without it, so a bug or a direct call
 * can't skip the box. Shared by the box (client) and the server checks.
 */

export const DELETE_WORD = "DELETE";

/** True only for exactly "DELETE": no other case, no spaces. */
export function isDeleteConfirmed(typed: unknown): boolean {
  return typed === DELETE_WORD;
}

/**
 * The first few names, for the box: "Acme", "Acme and Bayonne Chess Club",
 * "Acme, Bayonne Chess Club and Union City Auto Detailing",
 * "Acme, Bayonne Chess Club, Union City Auto Detailing and 4 more".
 * One entry per organization: the caller passes each organization once (two
 * different organizations can share a name, and both count).
 */
export function previewNames(names: string[], shown = 3, total = names.length): string {
  // Unit 3.17: a selection of every matching lead sends only the first names and the count (`total`).
  const count = Math.max(total, names.length);
  if (count <= shown) {
    if (names.length <= 1) return names[0] ?? "";
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  }
  return `${names.slice(0, shown).join(", ")} and ${(count - Math.min(shown, names.length)).toLocaleString("en-US")} more`;
}
