/**
 * "Use as working email" (unit 2.13; done rule docs/done/phase2-followups.md
 * 8): wording shared by the server, which writes the timeline row, and the
 * screens, which show it and ask first.
 */

const NOTE_PREFIX = "Working email set from the published candidate: ";

/** The "edit" row's note: "Working email set from the published candidate: info@example.org". */
export function promotedEmailNote(email: string): string {
  return `${NOTE_PREFIX}${email}`;
}

/** The address from such a note, or null for any other note. */
export function parsePromotedEmailNote(note: string | null | undefined): string | null {
  if (!note?.startsWith(NOTE_PREFIX)) return null;
  const email = note.slice(NOTE_PREFIX.length).trim();
  return email || null;
}

/** The confirmation's question. */
export function promoteEmailQuestion(email: string): string {
  return `Use ${email} as the working email? The CRM will send to it.`;
}

/** Whether the record offers "Use as working email": no working email, a candidate, and the person may edit the lead. */
export function canOfferPromote(lead: { workingEmail: string | null; publishedEmailCandidate: string | null; canEdit: boolean }): boolean {
  return lead.canEdit && !lead.workingEmail?.trim() && Boolean(lead.publishedEmailCandidate?.trim());
}
