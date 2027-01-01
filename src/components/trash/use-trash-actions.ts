"use client";

import { startTransition, useCallback } from "react";
import { restoreOrganizationAction, trashOrganizationAction } from "@/app/actions/trash";
import type { TrashChange } from "@/lib/record-sections";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * Move to Trash and Restore from this tab (unit 1.7), with the toast that
 * says what happened. Moving to Trash drops the leads from this tab's lists at
 * once (the server's event tells every other open screen) and offers Undo,
 * which is a restore. A refusal shows the server's reason and resolves to null.
 * Several at once (admins, the table's bulk bar) go through the bulk bar's
 * batches since unit 3.17 (`POST /api/leads/bulk`, smart-table.tsx).
 */
export function useTrashActions() {
  const toast = useToast();
  const local = useLocalChanges();

  const restoreOne = useCallback(
    async (organizationId: string, name: string, { isUndo = false } = {}): Promise<TrashChange | null> => {
      const result = await restoreOrganizationAction(organizationId);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      result.data.leads.forEach(local.apply);
      toast({ message: isUndo ? `${name} is back from Trash.` : `Restored ${name} from Trash.`, tone: "done" });
      return result.data;
    },
    [local, toast],
  );

  const trashOne = useCallback(
    async (organizationId: string, name: string): Promise<TrashChange | null> => {
      const result = await trashOrganizationAction(organizationId);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.trash(result.data.leadIds);
      toast({
        message: `Moved ${name} to Trash.`,
        action: {
          label: "Undo",
          run: () =>
            startTransition(async () => {
              await restoreOne(organizationId, name, { isUndo: true });
            }),
        },
      });
      return result.data;
    },
    [local, toast, restoreOne],
  );

  return { trashOne, restoreOne };
}
