"use client";

import Link from "next/link";
import { useState } from "react";
import type { SheetExportKind, SheetExportResult, SheetsErrorCode } from "@/lib/google-sheets";

/**
 * "Send to Google Sheet" (unit 6.5, done rule google-sheets.md 1), beside
 * each Download CSV: the same export as a new spreadsheet in the person's own
 * Drive (POST /api/sheets/export). The result shows the Sheet's link; when the
 * person hasn't connected Google Sheets (or must connect again) it says so and
 * links to Settings. Everything wraps on a phone.
 */

export type SendToSheetOutcome =
  | { ok: true; data: SheetExportResult }
  | { ok: false; error: string; code: SheetsErrorCode | null };

/** Sends one export; `params` is the export's query string, `ids` a leads selection. */
export async function sendToSheet(kind: SheetExportKind, params: string, ids?: string[]): Promise<SendToSheetOutcome> {
  const search = new URLSearchParams(params);
  search.set("kind", kind);
  try {
    const response = await fetch(`/api/sheets/export?${search}`, {
      method: "POST",
      ...(ids ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) } : {}),
    });
    const body = (await response.json().catch(() => null)) as (SheetExportResult & { error?: string; code?: SheetsErrorCode }) | null;
    if (!response.ok || !body || typeof body.url !== "string") {
      return {
        ok: false,
        error: body?.error ?? "The Sheet wasn't made. Check your connection and try again.",
        code: body?.code ?? null,
      };
    }
    return { ok: true, data: body };
  } catch {
    return { ok: false, error: "The Sheet wasn't made. Check your connection and try again.", code: null };
  }
}

/** What the result line says about the rows, after "Sent N rows". */
export function describeSheetResult(data: SheetExportResult): string {
  const rows = `${data.rowCount.toLocaleString("en-US")} ${data.rowCount === 1 ? "row" : "rows"}`;
  const notes = [
    data.truncated ? `the first ${data.rowCount.toLocaleString("en-US")} of ${data.matchingRows.toLocaleString("en-US")}` : null,
    data.leftOutDoNotCall ? `${data.leftOutDoNotCall.toLocaleString("en-US")} do-not-call left out` : null,
    data.leftOutNotFound ? `${data.leftOutNotFound.toLocaleString("en-US")} no longer yours to see` : null,
  ].filter(Boolean);
  return `Sent ${rows} to a new Sheet in your Drive${notes.length ? ` (${notes.join("; ")})` : ""}.`;
}

export function SendToSheetButton({
  kind,
  params,
  className = "inline-flex min-h-10 items-center rounded-chip border border-ruling px-3 text-sm font-semibold hover:border-copy disabled:opacity-60",
}: {
  kind: SheetExportKind;
  /** The export's query string, as the Download CSV link beside it has it. */
  params: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SendToSheetOutcome | null>(null);

  const send = async () => {
    setBusy(true);
    setOutcome(null);
    setOutcome(await sendToSheet(kind, params));
    setBusy(false);
  };

  return (
    <>
      <button type="button" onClick={() => void send()} disabled={busy} data-send-to-sheet={kind} className={className}>
        {busy ? "Sending to Google Sheet…" : "Send to Google Sheet"}
      </button>
      {outcome ? <SheetOutcome outcome={outcome} onClose={() => setOutcome(null)} /> : null}
    </>
  );
}

/** The line under the buttons: the link, or what went wrong and where to fix it. Takes a whole row of its flex parent. */
export function SheetOutcome({ outcome, onClose }: { outcome: SendToSheetOutcome; onClose: () => void }) {
  if (outcome.ok) {
    return (
      <p role="status" className="w-full basis-full text-sm leading-snug wrap-break-word" data-sheet-result="ok">
        {describeSheetResult(outcome.data)}{" "}
        <a href={outcome.data.url} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2" data-sheet-link>
          Open {outcome.data.title}
        </a>{" "}
        <button type="button" onClick={onClose} className="text-copy underline-offset-2 hover:underline">
          Close
        </button>
      </p>
    );
  }
  const needsSettings = outcome.code === "not_connected" || outcome.code === "reconnect";
  return (
    <p role="alert" className="w-full basis-full rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" data-sheet-result={outcome.code ?? "error"}>
      {outcome.error}{" "}
      {needsSettings ? (
        <Link href="/settings#google-sheets" className="font-semibold underline underline-offset-2">
          {outcome.code === "reconnect" ? "Connect Google Sheets again on Settings" : "Connect Google Sheets on Settings"}
        </Link>
      ) : null}{" "}
      <button type="button" onClick={onClose} className="text-copy underline-offset-2 hover:underline">
        Close
      </button>
    </p>
  );
}
