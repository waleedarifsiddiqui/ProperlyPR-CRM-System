/**
 * Unit 3.26 (done rule sales-small-fixes.md 6): a follow-up step's note as
 * shown. A step's note is written when the step is set (src/lib/follow-up.ts,
 * saved on the task), so a note can't know whether an AI draft has replaced
 * the template since. Shown with `aiDraftReady`, it no longer says "template":
 * it says the email opens with the AI draft. Notes saved before unit 3.26
 * named the button "Email from template"; they read "Write email", the
 * button's one label now. Pure and safe in the browser.
 */

/** The sentences a step note uses about its email, with what they say once an AI draft is ready. */
const DRAFT_WORDING: readonly [RegExp, string][] = [
  // Email requested's first email (and the notes from before unit 3.26).
  [
    /it opens the email filled in from this step's template(?: \(or its AI draft, once one is ready\))?, to edit and send/g,
    "it opens this step's AI draft, to check, edit and send",
  ],
  // The nurture check-ins.
  [/\(Write email fills in the email(?: from the template or its AI draft)?\)/g, "(Write email opens the AI draft)"],
];

export function stepNoteText(note: string, { aiDraftReady = false }: { aiDraftReady?: boolean } = {}): string {
  let text = note.replace(/Email from template/g, "Write email");
  if (!aiDraftReady) return text;
  for (const [pattern, replacement] of DRAFT_WORDING) text = text.replace(pattern, replacement);
  // Any other wording about the template (a note written in another release): the draft replaced it.
  return text.replace(/this step's template/g, "this step's AI draft").replace(/\bthe template\b/g, "the AI draft").replace(/\btemplate\b/g, "AI draft");
}
