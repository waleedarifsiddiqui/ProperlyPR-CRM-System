import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leads } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { parseSourceCorrection, sourceChangedNote } from "@/lib/lead-source";
import type { LeadSummary } from "@/lib/lead-types";
import { requireUser } from "./auth";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { applyLeadChangeInTx, publishAppliedChange } from "./leads";

/**
 * Lead source (unit 4.3b; done rule docs/done/lead-source.md 4, "set by the
 * system; only admins can correct it"). New leads get their source where
 * they are inserted (src/db/lead-insert.ts); this is the one way to change
 * it afterwards, besides a merge filling an Unknown survivor (src/server/merge.ts).
 */

/**
 * An admin corrects where a lead came from (rule 4): the source and its
 * detail, with one "edit" row on the timeline ("Source changed from CSV
 * import to Referral", shown "… by <admin>"). Reps get `ForbiddenError`
 * (and `applyLeadChangeInTx` refuses a source change from anyone but an
 * admin as well). A lead in Trash can't be changed. Nothing changes, and no
 * row is written, when the source and detail are what is stored.
 */
export async function updateLeadSource(
  leadId: string,
  input: { source: unknown; detail?: unknown },
): Promise<{ changed: boolean; lead: LeadSummary | null }> {
  const user = await requireUser();
  if (user.role !== "admin") throw new ForbiddenError("Only admins can change where a lead came from.");
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const parsed = parseSourceCorrection(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  const [exists] = await db.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).limit(1);
  if (!exists) throw new NotFoundError();

  const applied = await db.transaction((tx) =>
    applyLeadChangeInTx(tx, user, leadId, (current) => {
      if (current.source === parsed.source && (current.sourceDetail ?? null) === parsed.detail) return { set: {}, history: null };
      return {
        set: { source: parsed.source, sourceDetail: parsed.detail, sourceSetById: user.id },
        history: {
          kind: "edit",
          fromStatus: current.status,
          toStatus: current.status,
          source: "manual",
          note: sourceChangedNote(current.source, parsed.source),
        },
      };
    }),
  );
  if (!applied.row) return { changed: false, lead: null };
  const result = await publishAppliedChange(db, user, leadId, applied);
  return { changed: true, lead: result.lead };
}
