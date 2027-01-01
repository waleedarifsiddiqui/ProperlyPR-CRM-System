import { randomUUID } from "node:crypto";
import { connection, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { BATCH_REQUEST_MAX } from "@/lib/bulk-selection";
import type { ActionResult } from "@/lib/lead-types";
import { isLeadStatus } from "@/lib/statuses";
import { apiUser, jsonError, sameOrigin } from "@/server/api-auth";
import { audit, withAuditRequest } from "@/server/audit";
import type { CurrentUser } from "@/server/auth";
import { getDb } from "@/db/client";
import { isExpectedError } from "@/server/errors";
import { InstantlyApiError } from "@/server/instantly-api";
import { addLeadsToInstantlyCampaign } from "@/server/instantly-campaigns";
import { JustCallApiError } from "@/server/justcall-api";
import { exportLeadsToJustCall } from "@/server/justcall-export";
import { assignRep, bulkChangeLeadStatus } from "@/server/leads";
import { crmPublicUrl } from "@/server/public-url";
import { addLeadsToDialerCampaign, createDialerCampaignAndAdd } from "@/server/sales-dialer";
import { restoreOrganizations, trashOrganizations } from "@/server/trash";

/**
 * POST /api/leads/bulk: one batch of a bulk action on the table's selection
 * (unit 3.17, done rules docs/done/select-all.md 2 and 3). The bulk bar sends
 * a big selection as a run of these, one after the other, with progress.
 *
 * Body (`BulkBatchRequest` in src/lib/bulk-selection.ts): `{ action, ... }`
 * with at most 200 ids. Each action calls exactly the server function its
 * Server Action calls (src/app/actions/leads.ts, trash.ts, justcall.ts,
 * instantly.ts, sales-dialer.ts), which runs `requireUser()`, the role and
 * visibility checks and the do-not-call guard for every lead itself; so this
 * route adds no rule of its own and can't get round one. Answers the same
 * `{ ok: true, data }` / `{ ok: false, error }` as those actions.
 *
 * A Route Handler rather than Server Actions because a tab's Server Actions
 * run one at a time and keep its navigations from showing until the queue is
 * empty: a run of hundreds of batches would freeze paging, filters and links
 * for minutes. These requests leave the router alone; the bar refreshes the
 * page once at the end.
 *
 * 401 when signed out, pending or disabled; 403 from another site (the
 * browser sends Origin on cross-site POSTs, as for imports); 415 without a
 * JSON body.
 */

function strings(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > BATCH_REQUEST_MAX) return null;
  if (!value.every((v) => typeof v === "string")) return null;
  return value as string[];
}

const FAILED: Record<string, string> = {
  status: "That change wasn't saved. Check your connection and try again.",
  assign: "That change wasn't saved. Check your connection and try again.",
  trash: "That change wasn't saved. Check your connection and try again.",
  restore: "That change wasn't saved. Check your connection and try again.",
  justcall: "The export didn't run. Check your connection and try again.",
  instantly: "Nothing was added. Check your connection and try again.",
  dialer: "Nothing was added. Check your connection and try again.",
  dialer_create: "The campaign may not have been created. Check JustCall's Sales Dialer before trying again.",
};

async function run(action: string, body: Record<string, unknown>): Promise<unknown> {
  const ids = strings(body.leadIds);
  const orgIds = strings(body.organizationIds);
  switch (action) {
    case "status":
      if (!ids || typeof body.toStatus !== "string" || !isLeadStatus(body.toStatus)) return undefined;
      return bulkChangeLeadStatus(ids, body.toStatus);
    case "assign":
      if (!ids || (body.repId !== null && typeof body.repId !== "string")) return undefined;
      return assignRep(ids, body.repId as string | null);
    case "trash":
      if (!orgIds || typeof body.confirmation !== "string") return undefined;
      return trashOrganizations(orgIds, body.confirmation);
    case "restore":
      if (!orgIds) return undefined;
      return restoreOrganizations(orgIds);
    case "justcall":
      if (!ids) return undefined;
      return exportLeadsToJustCall(ids, { baseUrl: await crmPublicUrl() });
    case "instantly":
      if (!ids || typeof body.campaignId !== "string") return undefined;
      return addLeadsToInstantlyCampaign(ids, body.campaignId, { baseUrl: await crmPublicUrl() });
    case "dialer":
      if (!ids || typeof body.campaignId !== "string") return undefined;
      return addLeadsToDialerCampaign(ids, body.campaignId, { baseUrl: await crmPublicUrl() });
    case "dialer_create":
      if (!ids || typeof body.name !== "string") return undefined;
      return createDialerCampaignAndAdd(ids, body.name, { baseUrl: await crmPublicUrl() });
    default:
      return undefined;
  }
}

/** How many records a batch's result says were changed and refused, where it says so. */
function counts(data: unknown): { done?: number; refused?: number } {
  if (Array.isArray(data)) return { done: data.length };
  if (!data || typeof data !== "object") return {};
  const out: { done?: number; refused?: number } = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    if (key === "refused" || key === "skipped" || key === "failed") out.refused = (out.refused ?? 0) + value.length;
    else if (key === "changed" || key === "moved" || key === "restored" || key === "exported" || key === "added") out.done = (out.done ?? 0) + value.length;
  }
  return out;
}

/**
 * Unit 6.3: the one `bulk` row of a batch (the records' own rows were written with their changes).
 * Written after the batch, on its own: the batch's changes are already committed either way.
 */
async function auditBatch(
  user: CurrentUser,
  requestId: string,
  action: string,
  body: Record<string, unknown>,
  data: unknown,
  error: string | null,
): Promise<void> {
  const ids = strings(body.leadIds) ?? strings(body.organizationIds) ?? [];
  try {
    await audit(await getDb(), {
      actor: user,
      action: "bulk",
      target: { type: "bulk", label: `${action} (${ids.length})` },
      details: {
        operation: action,
        count: ids.length,
        recordType: strings(body.organizationIds) ? "organization" : "lead",
        ...(typeof body.toStatus === "string" ? { toStatus: body.toStatus } : {}),
        ...(body.repId !== undefined ? { repId: body.repId } : {}),
        ...(typeof body.campaignId === "string" ? { campaignId: body.campaignId } : {}),
        ...(typeof body.name === "string" ? { campaignName: body.name } : {}),
        ...counts(data),
        ...(error ? { error } : {}),
      },
      requestId,
    });
  } catch (auditError) {
    // The batch itself is done; its records' rows are in. Say so in the server log rather than fail the response.
    console.error(`Bulk ${action}: the bulk audit row wasn't written`, auditError instanceof Error ? auditError.message : auditError);
  }
}

export async function POST(request: NextRequest) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Bulk actions can only be run from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return jsonError("Send the batch as JSON.", 415);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return jsonError("Send the batch as JSON.", 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonError("Send the batch as JSON.", 400);
  }
  const action = typeof body.action === "string" ? body.action : "";
  // Unit 6.3 (done rule platform.md 7): each record's own audit row carries this batch's id, and so
  // does the one `bulk` row written after it.
  const requestId = randomUUID();
  let result: ActionResult<unknown>;
  try {
    const data = await withAuditRequest(requestId, () => run(action, body));
    if (data === undefined) return jsonError(`That batch couldn't be read (at most ${BATCH_REQUEST_MAX} at a time).`, 400);
    result = { ok: true, data };
    await auditBatch(auth.user, requestId, action, body, data, null);
  } catch (error) {
    unstable_rethrow(error);
    // The same messages each Server Action shows: provider errors only where that action shows them.
    const shown =
      isExpectedError(error) ||
      (action === "instantly" && error instanceof InstantlyApiError) ||
      ((action === "dialer" || action === "dialer_create") && error instanceof JustCallApiError);
    if (shown) {
      result = { ok: false, error: error.message };
    } else {
      console.error(`Bulk ${action} failed`, error instanceof Error ? error.message : error);
      result = { ok: false, error: FAILED[action] ?? "That didn't work. Check your connection and try again." };
    }
    await auditBatch(auth.user, requestId, action, body, null, result.error);
  }
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
