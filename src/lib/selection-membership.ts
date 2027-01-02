import type { QuerySelection } from "./bulk-selection";

/**
 * Unit 8.7 (docs/done/rep-workflow-fixes.md 7C, "stale selection clears"): a
 * selection made across pages ("Select all N matching", or the top N; unit
 * 3.17) was resolved on the server when it was made. When a lead on screen
 * then leaves the list (an outcome took it out of the filter, or it went to
 * another rep), the table drops it from that selection too, so a bulk action
 * can't reach a lead the list no longer shows. Ticked rows are dropped the
 * same way (src/components/leads/smart-table.tsx).
 *
 * `left`: the leads that left, by id, with their organization's name. Returns
 * the same selection when none of them was in it, and null when nothing is
 * left of it.
 */
export function withoutLeftLeads(selection: QuerySelection, left: ReadonlyMap<string, string>): QuerySelection | null {
  if (!selection.leadIds.some((id) => left.has(id))) return selection;
  const leadIds: string[] = [];
  const organizationIds: string[] = [];
  selection.leadIds.forEach((id, i) => {
    if (left.has(id)) return;
    leadIds.push(id);
    organizationIds.push(selection.organizationIds[i]);
  });
  if (leadIds.length === 0) return null;
  const removed = selection.leadIds.length - leadIds.length;
  // The typed DELETE confirmation names up to three organizations: leave out those whose lead is gone (one lead per
  // organization).
  const goneNames = new Set([...left.entries()].filter(([id]) => selection.leadIds.includes(id)).map(([, name]) => name));
  const firstNames = selection.firstNames.filter((name) => !goneNames.has(name));
  return {
    ...selection,
    leadIds,
    organizationIds,
    organizationCount: new Set(organizationIds).size,
    firstNames,
    matching: Math.max(leadIds.length, selection.matching - removed),
  };
}
