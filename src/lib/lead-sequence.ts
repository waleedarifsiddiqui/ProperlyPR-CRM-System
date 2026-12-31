/**
 * Run 4, R10 (done rule second-walkthrough-runs.md R10): where the open lead
 * sits in the list on screen, for the slide-over's Previous and Next, and
 * which lead to show when an outcome takes it out of the list. Pure, so the
 * unit tests run it (src/components/workspace/lead-sequence.tsx keeps the
 * list's ids).
 */

/**
 * The open lead's neighbours for Previous and Next, and its place ("3 of
 * 48"). Null when the open lead isn't in the list on screen (opened from
 * search, the bell or a link).
 */
export function sequencePlace(
  ids: readonly string[] | null,
  leadId: string,
): { index: number; total: number; previous: string | null; next: string | null } | null {
  if (!ids) return null;
  const index = ids.indexOf(leadId);
  if (index < 0) return null;
  return {
    index,
    total: ids.length,
    previous: index > 0 ? ids[index - 1] : null,
    next: index < ids.length - 1 ? ids[index + 1] : null,
  };
}

/**
 * R10-B: the open lead left the list (an outcome took it out of the filter):
 * the lead to show instead, the next one that is still in the list, else the
 * one before it; null when none is left.
 */
export function leadAfterRemoval(before: readonly string[], after: readonly string[], leadId: string): string | null {
  const index = before.indexOf(leadId);
  if (index < 0) return null;
  const still = new Set(after);
  for (let i = index + 1; i < before.length; i++) if (still.has(before[i])) return before[i];
  for (let i = index - 1; i >= 0; i--) if (still.has(before[i])) return before[i];
  return null;
}
