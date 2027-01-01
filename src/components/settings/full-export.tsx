"use client";

import { useEffect, useId, useState } from "react";
import { useGoogleConnect } from "@/components/google/use-google-connect";
import { needsSheetsConnect } from "@/components/sheets/send-to-sheet";
import { useToast } from "@/components/workspace/toasts";
import { GOOGLE_POPUP_BLOCKED_MESSAGE, popupAllowed } from "@/lib/google-popup";
import { isSheetsConnectResult, sheetsResultText } from "@/lib/google-sheets";
import { EXPORT_KEEP_DAYS, isActiveExport, type DataExportsOverview, type DataExportView } from "@/lib/data-export";
import { formatFileSize } from "@/lib/files";
import { formatEastern } from "@/lib/tasks";

/** How often the card asks for progress while an export runs. */
const POLL_MS = 2_000;

/**
 * Settings → "Full export" (unit 6.4; done rule platform.md 8). Admins only:
 * the page decides, and every route checks again. Start export asks the
 * server for a zip of every table as CSV; while it is built the card shows
 * its progress (CSV files written of all, one per table plus files.csv; the
 * one being written; rows so far);
 * the last 10 exports are listed with when (US Eastern), who, tables, rows,
 * size and Download, or "Expired" after 7 days, or the error of a failed one.
 */
export function FullExportCard({ initial }: { initial: DataExportsOverview }) {
  const id = useId();
  const toast = useToast();
  const [overview, setOverview] = useState(initial);
  const [starting, setStarting] = useState(false);
  const google = useGoogleConnect();
  const active = overview.active;
  const activeId = active?.id ?? null;

  useEffect(() => {
    if (!activeId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch("/api/exports", { cache: "no-store" });
        if (response.ok && !stopped) {
          const next = (await response.json()) as DataExportsOverview;
          setOverview(next);
          const run = next.runs.find((r) => r.id === activeId);
          if (run && !isActiveExport(run.status)) {
            if (run.status === "done") {
              toast({ message: run.target === "sheet" ? "The full export is in a new Google Sheet in your Drive." : "The full export is ready to download." });
            }
            else toast({ message: `The full export failed: ${run.error ?? "unknown error"}`, tone: "error" });
            return;
          }
        }
      } catch {
        // A dropped connection: try again on the next poll.
      }
      if (!stopped) timer = setTimeout(poll, POLL_MS);
    };
    timer = setTimeout(poll, POLL_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeId, toast]);

  async function start(target: "zip" | "sheet" = "zip") {
    setStarting(true);
    try {
      const response = await fetch("/api/exports", {
        method: "POST",
        cache: "no-store",
        // Unit 6.5: one Google Sheet (a tab per table) in your Drive instead of a zip.
        ...(target === "sheet" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target }) } : {}),
      });
      const body = (await response.json().catch(() => null)) as (DataExportsOverview & { error?: string; code?: string }) | null;
      if (target === "sheet" && needsSheetsConnect(body?.code) && popupAllowed(window)) {
        // Unit 3.36: connect in a popup; once connected, the Sheet export starts.
        const href = "/api/sheets/connect?kind=person&returnTo=%2Fsettings";
        const started = google.start({
          href,
          service: "sheets",
          kind: "person",
          onResult: (found) => {
            if (found === "connected") void start("sheet");
            else if (isSheetsConnectResult(found)) toast({ message: sheetsResultText("person", found), tone: "error" });
          },
        });
        if (started === "blocked") {
          toast({
            message: `${GOOGLE_POPUP_BLOCKED_MESSAGE} Allow pop-ups for this site and press Send to Google Sheet again, or connect in this tab.`,
            tone: "error",
            // eslint-disable-next-line @next/next/no-location-assign-relative-destination
            action: { label: "Connect in this tab", run: () => window.location.assign(href) },
          });
        }
        return;
      }
      if (!response.ok || !body || body.error) {
        const toSettings = body?.code === "not_connected" || body?.code === "reconnect";
        toast({
          message: body?.error ?? "The export didn't start. Try again.",
          tone: "error",
          ...(toSettings ? { action: { label: "Open Google Sheets", run: () => document.getElementById("google-sheets")?.scrollIntoView() } } : {}),
        });
        // Show the run that is already going, if that was the reason.
        const list = await fetch("/api/exports", { cache: "no-store" }).catch(() => null);
        if (list?.ok) setOverview((await list.json()) as DataExportsOverview);
        return;
      }
      setOverview(body);
    } catch {
      toast({ message: "The export didn't start. Check your connection and try again.", tone: "error" });
    } finally {
      setStarting(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-full-export>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Full export
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        Every table as a CSV file in one zip, with a list of the files on leads (the files themselves stay in the CRM).
        Zips can be downloaded for {EXPORT_KEEP_DAYS} days. Or every table as a tab of one new Google Sheet in your own Drive.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void start("zip")}
          disabled={starting || Boolean(active)}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
          data-full-export-start
        >
          {starting ? "Starting…" : active ? "Export running…" : "Start export"}
        </button>
        <button
          type="button"
          onClick={() => void start("sheet")}
          disabled={starting || Boolean(active) || google.waiting}
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
          data-full-export-sheet
        >
          {google.waiting ? "Finish in the Google window…" : "Send to Google Sheet"}
        </button>
      </div>
      {active ? <ActiveExport run={active} /> : null}
      <h3 className="mt-4 text-sm font-semibold">Last {overview.runs.length === 1 ? "export" : "exports"}</h3>
      {overview.runs.length ? (
        <ul className="mt-1 divide-y divide-ruling border-y border-ruling" data-full-export-runs>
          {overview.runs.map((run) => (
            <ExportRow key={run.id} run={run} />
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-copy">No exports yet.</p>
      )}
    </section>
  );
}

function ActiveExport({ run }: { run: DataExportView }) {
  const total = Math.max(run.tableCount, 1);
  const done = Math.min(run.tablesDone, total);
  const words =
    run.status === "requested"
      ? "Waiting to start…"
      : run.target === "sheet"
        ? `${done} of ${run.tableCount || "…"} tabs of the Google Sheet${run.currentTable ? ` (now ${run.currentTable})` : ""}, ${run.rowCount.toLocaleString("en-US")} rows so far.`
        : `${done} of ${run.tableCount || "…"} files${run.currentTable ? ` (now ${run.currentTable}${run.currentTable.endsWith(".csv") ? "" : ".csv"})` : ""}, ${run.rowCount.toLocaleString("en-US")} rows so far.`;
  return (
    <div className="mt-3 min-w-0 rounded-chip bg-wash px-3 py-2" role="status" data-full-export-progress>
      <p className="text-sm font-semibold wrap-break-word">Exporting: {words}</p>
      <progress
        value={run.status === "requested" ? undefined : done}
        max={total}
        aria-label="Full export progress"
        className="mt-2 h-2 w-full overflow-hidden rounded-chip [&::-moz-progress-bar]:bg-carbon [&::-webkit-progress-bar]:bg-ruling [&::-webkit-progress-value]:bg-carbon"
      />
    </div>
  );
}

function ExportRow({ run }: { run: DataExportView }) {
  const sheet = run.target === "sheet";
  const counts =
    run.status === "done"
      ? sheet
        ? `Google Sheet: ${run.tableCount} tables, ${run.rowCount.toLocaleString("en-US")} rows`
        : `${Math.max(run.tableCount - 1, 0)} tables, ${run.rowCount.toLocaleString("en-US")} rows, ${formatFileSize(run.bytes)}`
      : null;
  return (
    <li className="py-3" data-export={run.id} data-export-status={run.status}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold wrap-break-word">
            {formatEastern(run.finishedAt ?? run.requestedAt)}, {run.requestedByName}
          </p>
          {counts ? <p className="text-sm text-copy">{counts}</p> : null}
          {run.status === "done" && run.expiresAt && !run.expired ? (
            <p className="text-xs text-copy">Until {formatEastern(run.expiresAt)}</p>
          ) : null}
        </div>
        {run.sheetUrl ? (
          <a
            href={run.sheetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 shrink-0 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
            data-export-sheet
          >
            Open the Sheet
          </a>
        ) : run.downloadable ? (
          <a
            href={`/api/exports/${run.id}/download`}
            download
            className="inline-flex min-h-11 shrink-0 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
            data-export-download
          >
            Download
          </a>
        ) : run.expired ? (
          <span className="shrink-0 text-sm text-copy" data-export-expired>
            Expired
          </span>
        ) : isActiveExport(run.status) ? (
          <span className="shrink-0 text-sm text-copy">Running</span>
        ) : null}
      </div>
      {run.status === "failed" ? (
        <p className="mt-1 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" data-export-error>
          <span className="font-semibold text-stop">Failed:</span> {run.error ?? "unknown error"}
        </p>
      ) : null}
    </li>
  );
}
