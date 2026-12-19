/**
 * Who may see and change which lead (docs/architecture.md, "Authorization").
 * Pure rules, used by the server functions in leads.ts and by the live-update
 * stream to decide which events each person receives.
 *
 * - Admins see and change every lead, and assign reps.
 * - Reps see leads assigned to them plus unassigned ones, and may change the
 *   status of those and add notes. A rep can never change another rep's lead.
 * - Assigning reps: admins, and reps an admin has given the "Can assign reps"
 *   permission (Settings → Users). Such a rep still only reaches the leads
 *   they can see (their own and unassigned ones).
 */

export interface Viewer {
  id: string;
  role: "admin" | "rep";
  /** The per-user permission from Settings → Users; admins don't need it. */
  canAssignReps?: boolean;
}

export function canViewLead(viewer: Viewer, assignedRepId: string | null): boolean {
  if (viewer.role === "admin") return true;
  return assignedRepId === null || assignedRepId === viewer.id;
}

export function canEditLead(viewer: Viewer, assignedRepId: string | null): boolean {
  return canViewLead(viewer, assignedRepId);
}

/**
 * Editing an organization's details and its contact (the organization record,
 * unit 1.5): admins, and the rep the lead is assigned to. Stricter than
 * changing a lead's status: a rep can't rewrite an unassigned organization
 * that every rep shares.
 */
export function canEditOrganization(viewer: Viewer, assignedRepId: string | null): boolean {
  if (viewer.role === "admin") return true;
  return assignedRepId !== null && assignedRepId === viewer.id;
}

export function canAssignReps(viewer: Viewer): boolean {
  return viewer.role === "admin" || viewer.canAssignReps === true;
}
