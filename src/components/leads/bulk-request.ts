"use client";

import type { BulkBatchRequest } from "@/lib/bulk-selection";
import type { DialerAddResult } from "@/lib/sales-dialer";
import type { InstantlyAddResult } from "@/lib/instantly-campaigns";
import type { JustCallExportResult } from "@/lib/justcall-export";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { TrashChange } from "@/lib/record-sections";

/**
 * Sends one batch of a bulk action to `POST /api/leads/bulk` (unit 3.17) and
 * reads the answer as the matching Server Action's result would be. A network
 * failure or an unexpected answer becomes `{ ok: false, error }`.
 */

type Refusal = { organizationId: string; reason: string };

export interface BatchData {
  status: { changed: LeadSummary[]; refused: { leadId: string; reason: string }[] };
  assign: LeadSummary[];
  trash: { trashed: TrashChange[]; refused: Refusal[] };
  restore: { restored: TrashChange[]; refused: Refusal[] };
  justcall: JustCallExportResult;
  instantly: InstantlyAddResult;
  dialer: DialerAddResult;
  dialer_create: DialerAddResult;
}

const UNREACHABLE = "The CRM couldn't be reached. Check your connection and try again.";

export async function bulkRequest<R extends BulkBatchRequest>(request: R): Promise<ActionResult<BatchData[R["action"]]>> {
  let response: Response;
  try {
    response = await fetch("/api/leads/bulk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
  const body = (await response.json().catch(() => null)) as
    | ActionResult<BatchData[R["action"]]>
    | { error?: string }
    | null;
  if (body && "ok" in body && typeof body.ok === "boolean") return body;
  const message = body && "error" in body && typeof body.error === "string" ? body.error : UNREACHABLE;
  return { ok: false, error: message };
}
