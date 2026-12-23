"use client";

import { startTransition, useCallback } from "react";
import {
  addNoteAction,
  assignRepAction,
  changeStatusAction,
  claimLeadAction,
  markDoNotCallAction,
  unassignLeadAction,
  updateLeadWorkAction,
} from "@/app/actions/leads";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { LeadWorkField } from "@/lib/lead-work";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import type { TaskInput } from "@/lib/tasks";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

type LeadRef = Pick<LeadSummary, "id" | "organizationName" | "status">;

/**
 * Status changes, notes, working-field edits, "Mark do not call" and "Assign
 * to me" from this tab, with the toast that names what happened and offers Undo. Callers run
 * these inside `startTransition` with their own `useOptimistic` overlay; a
 * failed change resolves to null, the transition ends and the overlay rolls
 * back.
 */
export function useLeadActions() {
  const toast = useToast();
  const local = useLocalChanges();

  const changeStatus = useCallback(
    async function change(
      lead: LeadRef,
      to: LeadStatus,
      options: { note?: string; isUndo?: boolean; task?: TaskInput } = {},
    ): Promise<LeadSummary | null> {
      const note = options.note?.trim() || undefined;
      if (lead.status === to && !note && !options.task) return null;
      local.begin(lead.id);
      const result = await changeStatusAction(lead.id, to, note, options.task);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      const stillDnc = result.data.doNotCall && to !== "do_not_call" ? " It stays do-not-call." : "";
      const withNote = note && options.task ? " with a note and a task" : note ? " with a note" : options.task ? " with a task" : "";
      toast({
        message: options.isUndo
          ? `Moved ${lead.organizationName} back to ${statusLabel(to)}.${stillDnc}`
          : `Moved ${lead.organizationName} to ${statusLabel(to)}${withNote}.${stillDnc}`,
        action: options.isUndo
          ? undefined
          : {
              label: "Undo",
              run: () =>
                startTransition(async () => {
                  await change(result.data, lead.status, { isUndo: true });
                }),
            },
      });
      return result.data;
    },
    [local, toast],
  );

  const addNote = useCallback(
    async (lead: LeadRef, note: string, task?: TaskInput): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await addNoteAction(lead.id, note, task);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({ message: task ? `Added a note and a task to ${lead.organizationName}.` : `Added a note to ${lead.organizationName}.` });
      return result.data;
    },
    [local, toast],
  );

  /**
   * Status Do not call plus the sticky flag. Undo puts the status back and
   * keeps the flag, and its toast says so.
   */
  const markDoNotCall = useCallback(
    async (lead: LeadRef, note?: string): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await markDoNotCallAction(lead.id, note?.trim() || undefined);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({
        message: `Marked ${lead.organizationName} do not call.`,
        action: {
          label: "Undo",
          run: () =>
            startTransition(async () => {
              await changeStatus(result.data, lead.status, { isUndo: true });
            }),
        },
      });
      return result.data;
    },
    [local, toast, changeStatus],
  );

  /** Saves the changed working fields; resolves to the result so the form can show a refusal next to it. */
  const saveWork = useCallback(
    async (
      lead: LeadRef,
      changes: Partial<Record<LeadWorkField, string>>,
    ): Promise<ActionResult<{ changed: LeadWorkField[]; lead: LeadSummary }>> => {
      local.begin(lead.id);
      const result = await updateLeadWorkAction(lead.id, changes);
      if (!result.ok) return result;
      local.apply(result.data.lead);
      toast({
        message: result.data.changed.length
          ? `Saved the work details of ${lead.organizationName}.`
          : `Nothing to save: ${lead.organizationName} already had those details.`,
      });
      return result;
    },
    [local, toast],
  );

  /** "Assign to me": takes an unassigned lead for the person signed in. */
  const claim = useCallback(
    async (lead: LeadRef): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await claimLeadAction(lead.id);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({ message: `${lead.organizationName} is now yours.` });
      return result.data;
    },
    [local, toast],
  );

  /**
   * "Unassign" (admins, unit 2.11): the lead and its organization lose their
   * rep. Undo gives it back to the rep it had.
   */
  const unassign = useCallback(
    async (lead: LeadRef & Pick<LeadSummary, "assignedRepId" | "assignedRepName">): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await unassignLeadAction(lead.id);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      const previous = lead.assignedRepId;
      toast({
        message: `Unassigned ${lead.organizationName}${lead.assignedRepName ? ` from ${lead.assignedRepName}` : ""}.`,
        action: previous
          ? {
              label: "Undo",
              run: () =>
                startTransition(async () => {
                  local.begin(lead.id);
                  const undo = await assignRepAction([lead.id], previous);
                  if (!undo.ok) {
                    toast({ message: undo.error, tone: "error" });
                    return;
                  }
                  for (const row of undo.data) local.apply(row);
                  toast({ message: `${lead.organizationName} is back with ${lead.assignedRepName ?? "its rep"}.` });
                }),
            }
          : undefined,
      });
      return result.data;
    },
    [local, toast],
  );

  return { changeStatus, addNote, markDoNotCall, saveWork, claim, unassign };
}
