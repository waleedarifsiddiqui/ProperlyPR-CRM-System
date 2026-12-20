import { getDb } from "@/db/client";
import { isUuid } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { requireUser } from "@/server/auth";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { applyLeadChangeInTx, publishAppliedChange } from "./leads";

/**
 * "Clear do not email" (unit 2.7, done rule instantly.md 4). The mark is set
 * by Instantly when a lead unsubscribes or replies "stop"
 * (src/server/instantly.ts) and is sticky: nothing else turns it off
 * (`applyLeadChangeInTx`). Admins only, like clearing do not call
 * (docs/decisions.md, "Permissions"); a reason is required and kept on the
 * timeline as a `dne_cleared` entry. The status is left as it is. Anyone
 * else gets ForbiddenError from the server, whatever the screen showed.
 */

const REASON_MAX = 2000;

export async function clearDoNotEmail(leadId: string, reason: string): Promise<LeadSummary> {
  const user = await requireUser();
  if (user.role !== "admin") throw new ForbiddenError("Only admins can clear do not email.");
  const text = typeof reason === "string" ? reason.trim() : "";
  if (!text) throw new InvalidInputError("Write why the mark is being cleared. The reason is kept on the lead's timeline.");
  if (text.length > REASON_MAX) throw new InvalidInputError(`The reason can be up to ${REASON_MAX} characters.`);
  if (!isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const outcome = await db.transaction((tx) =>
    applyLeadChangeInTx(
      tx,
      user,
      leadId,
      (lead) => {
        if (!lead.doNotEmail) throw new InvalidInputError("This lead isn't marked do not email.");
        return {
          set: { doNotEmail: false, doNotEmailReason: null, doNotEmailAt: null, doNotEmailById: null },
          history: { kind: "dne_cleared", fromStatus: lead.status, toStatus: lead.status, note: text, source: "manual" },
        };
      },
      { clearDoNotEmail: true },
    ),
  );
  const result = await publishAppliedChange(db, user, leadId, outcome);
  return result.lead;
}
