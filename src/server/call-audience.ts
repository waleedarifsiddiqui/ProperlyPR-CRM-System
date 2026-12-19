import { eq } from "drizzle-orm";
import type { Database } from "@/db/client";
import { calls, leads, organizations } from "@/db/schema";
import type { CallChangedEvent } from "./events";

/**
 * Who a `call.changed` live event is for (unit 2.3), read from the database as
 * it is now: the call's lead (null when it has none, or the lead or its
 * organization is in Trash), that lead's rep, and the call's agent.
 * `eventForViewer` (src/server/events.ts) decides from these, with the same
 * rule as the Calls list (src/server/calls.ts): admins; the rep who made or
 * took the call; anyone who may see the lead.
 *
 * Shared by the JustCall webhook (publishing) and the live-updates transport
 * (rebuilding the event from another instance's envelope), so no session here
 * and no import of src/server/auth.ts.
 */
export async function loadCallChange(db: Database, callId: string): Promise<Omit<CallChangedEvent, "type" | "id"> | null> {
  const [row] = await db
    .select({
      callId: calls.id,
      leadId: calls.leadId,
      agentUserId: calls.agentUserId,
      leadRepId: leads.assignedRepId,
      leadDeletedAt: leads.deletedAt,
      organizationDeletedAt: organizations.deletedAt,
    })
    .from(calls)
    .leftJoin(leads, eq(calls.leadId, leads.id))
    .leftJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(calls.id, callId))
    .limit(1);
  if (!row) return null;
  const leadLive = Boolean(row.leadId && !row.leadDeletedAt && !row.organizationDeletedAt);
  return {
    callId: row.callId,
    leadId: leadLive ? row.leadId : null,
    leadAssignedRepId: leadLive ? (row.leadRepId ?? null) : null,
    agentUserId: row.agentUserId ?? null,
  };
}
