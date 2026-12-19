"use client";

import { startTransition, useCallback } from "react";
import { addNoteAction, changeStatusAction } from "@/app/actions/leads";
import type { LeadSummary } from "@/lib/lead-types";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

type LeadRef = Pick<LeadSummary, "id" | "organizationName" | "status">;

/**
 * Status changes and notes from this tab, with the toast that names what
 * happened and offers Undo. Callers run these inside `startTransition` with
 * their own `useOptimistic` overlay; a failed change resolves to false, the
 * transition ends and the overlay rolls back.
 */
export function useLeadActions() {
  const toast = useToast();
  const local = useLocalChanges();

  const changeStatus = useCallback(
    async function change(
      lead: LeadRef,
      to: LeadStatus,
      options: { note?: string; isUndo?: boolean } = {},
    ): Promise<LeadSummary | null> {
      if (lead.status === to && !options.note) return null;
      local.begin(lead.id);
      const result = await changeStatusAction(lead.id, to, options.note);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      const stillDnc = result.data.doNotCall && to !== "do_not_call" ? " It stays do-not-call." : "";
      toast({
        message: options.isUndo
          ? `Moved ${lead.organizationName} back to ${statusLabel(to)}.${stillDnc}`
          : `Moved ${lead.organizationName} to ${statusLabel(to)}.${stillDnc}`,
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
    async (lead: LeadRef, note: string): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await addNoteAction(lead.id, note);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({ message: `Added a note to ${lead.organizationName}.` });
      return result.data;
    },
    [local, toast],
  );

  return { changeStatus, addNote };
}
