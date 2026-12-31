"use client";

import { startTransition, useCallback } from "react";
import {
  restoreOrganizationAction,
  restoreOrganizationsAction,
  trashOrganizationAction,
  trashOrganizationsAction,
} from "@/app/actions/trash";
import type { TrashChange } from "@/lib/record-sections";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * Move to Trash and Restore from this tab (unit 1.7), with the toast that
 * says what happened. Moving to Trash drops the leads from this tab's lists at
 * once (the server's event tells every other open screen) and offers Undo,
 * which is a restore. A refusal shows the server's reason and resolves to null.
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

  /** Admins: several at once. `confirmation` is the typed DELETE (unit 3.22), required for more than one. */
  const trashMany = useCallback(
    async (organizationIds: string[], confirmation: string): Promise<TrashChange[] | null> => {
      const result = await trashOrganizationsAction(organizationIds, confirmation);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      const { trashed, refused } = result.data;
      local.trash(trashed.flatMap((t) => t.leadIds));
      const count = (n: number) => `${n} ${n === 1 ? "organization" : "organizations"}`;
      toast({
        message: `Moved ${count(trashed.length)} to Trash.${refused.length ? ` ${count(refused.length)} couldn't be moved: ${refused[0].reason}` : ""}`,
        tone: refused.length ? "error" : undefined,
        action: trashed.length
          ? {
              label: "Undo",
              run: () =>
                startTransition(async () => {
                  const back = await restoreOrganizationsAction(trashed.map((t) => t.organizationId));
                  if (!back.ok) {
                    toast({ message: back.error, tone: "error" });
                    return;
                  }
                  back.data.restored.forEach((r) => r.leads.forEach(local.apply));
                  toast({ message: `${count(back.data.restored.length)} back from Trash.`, tone: "done" });
                }),
            }
          : undefined,
      });
      return trashed;
    },
    [local, toast],
  );

  return { trashOne, restoreOne, trashMany };
}
