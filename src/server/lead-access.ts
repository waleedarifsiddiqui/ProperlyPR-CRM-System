/**
 * Who may see and change which lead (docs/architecture.md, "Authorization").
 * Pure rules, used by the server functions in leads.ts and by the live-update
 * stream to decide which events each person receives.
 *
 * - Admins see and change every lead, and assign reps.
 * - Reps see leads assigned to them plus unassigned ones, and may change the
 *   status of those and add notes. A rep can never change another rep's lead.
 * - Assigning reps is admin-only.
 */

export interface Viewer {
  id: string;
  role: "admin" | "rep";
}

export function canViewLead(viewer: Viewer, assignedRepId: string | null): boolean {
  if (viewer.role === "admin") return true;
  return assignedRepId === null || assignedRepId === viewer.id;
}

export function canEditLead(viewer: Viewer, assignedRepId: string | null): boolean {
  return canViewLead(viewer, assignedRepId);
}

export function canAssignReps(viewer: Viewer): boolean {
  return viewer.role === "admin";
}
