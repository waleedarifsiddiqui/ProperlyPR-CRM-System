"use client";

import Link from "next/link";
import { useId, useRef, useState, useSyncExternalStore } from "react";
import type {
  ImportCounts,
  ImportPreview,
  ImportPreviewRow,
  ImportReasonCount,
  ImportResult,
} from "@/lib/import-types";
import type { SheetsErrorCode } from "@/lib/google-sheets";
import { IMPORT_MAX_BYTES } from "@/lib/org-import";
import { formatPhone } from "@/lib/phone";
import { formatEasternMoment, formatShortDate } from "@/lib/time";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";

/**
 * The three steps of the CSV import on one screen: choose a file, check the
 * preview, import. The file goes to POST /api/imports twice (preview, then
 * import), so nothing is saved until the person presses Import, and the
 * import re-checks everything against the CRM as it is at that moment.
 *
 * Unit 6.5: or a Google Sheet link. POST /api/imports/sheet reads the tab on
 * the server with the person's Google Sheets connection, for the preview and
 * again for the import, which goes ahead only if the tab still holds what was
 * previewed (otherwise the new preview is shown and nothing is saved).
 */

/** Unit 6.5: what the import reads, a CSV file or a Google Sheet's tab (read on the server with the person's connection). */
type Source = { kind: "file"; file: File } | { kind: "sheet"; url: string; sheet: SheetInfo };

type ChooseError = { message: string; code: SheetsErrorCode | null };

type Step =
  | { name: "choose"; error: ChooseError | null }
  | { name: "previewing"; label: string }
  | { name: "preview"; source: Source; preview: ImportPreview; error: string | null }
  | { name: "importing"; source: Source; preview: ImportPreview }
  | { name: "done"; result: ImportResult };

interface SheetInfo {
  title: string;
  tabs: { sheetId: number; title: string }[];
  tab: number;
  hash: string;
}

const STEPS = ["Choose a file or Sheet", "Check the preview", "Import"] as const;

function stepIndex(step: Step): number {
  if (step.name === "choose" || step.name === "previewing") return 0;
  if (step.name === "preview") return 1;
  return 2;
}

async function send<T>(file: File, step: "preview" | "import"): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const response = await fetch(`/api/imports?step=${step}&name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "Content-Type": "text/csv" },
      body: file,
    });
    const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!response.ok || !body) {
      return { ok: false, error: body?.error ?? "The server didn't answer. Check your connection and try again." };
    }
    return { ok: true, data: body };
  } catch {
    return { ok: false, error: "The file couldn't be sent. Check your connection and try again." };
  }
}

/** Unit 6.5: the same two steps for a Google Sheet link (POST /api/imports/sheet). */
async function sendSheet<T>(
  body: { step: "preview" | "import"; url: string; tab?: number | null; hash?: string },
): Promise<{ ok: true; data: T } | { ok: false; error: string; code: SheetsErrorCode | null }> {
  try {
    const response = await fetch("/api/imports/sheet", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => null)) as (T & { error?: string; code?: SheetsErrorCode }) | null;
    if (!response.ok || !data) {
      return { ok: false, error: data?.error ?? "The server didn't answer. Check your connection and try again.", code: data?.code ?? null };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, error: "The Sheet couldn't be read. Check your connection and try again.", code: null };
  }
}

type SheetPreview = ImportPreview & { sheet: SheetInfo };

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true. */
function useHydrated(): boolean {
  return useSyncExternalStore(noSubscribe, () => true, () => false);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * `isAdmin` only changes wording (what a rep will and won't see afterwards);
 * what an import may do is decided on the server.
 */
export function ImportWizard({ isAdmin = true }: { isAdmin?: boolean }) {
  const [step, setStep] = useState<Step>({ name: "choose", error: null });
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const hydrated = useHydrated();
  const current = stepIndex(step);

  const [sheetUrl, setSheetUrl] = useState("");

  const choose = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > IMPORT_MAX_BYTES) {
      setStep({
        name: "choose",
        error: { message: `${file.name} is larger than 10 MB. Split it into smaller files and import them one at a time.`, code: null },
      });
      return;
    }
    setStep({ name: "previewing", label: file.name });
    const result = await send<ImportPreview>(file, "preview");
    setStep(
      result.ok
        ? { name: "preview", source: { kind: "file", file }, preview: result.data, error: null }
        : { name: "choose", error: { message: result.error, code: null } },
    );
  };

  // Unit 6.5: preview a Sheet's tab (the link's tab, else the first; `tab` when the person picks another).
  const previewSheet = async (url: string, tab: number | null, error: string | null = null) => {
    const link = url.trim();
    if (!link) return;
    setStep({ name: "previewing", label: "the Google Sheet" });
    const result = await sendSheet<SheetPreview>({ step: "preview", url: link, tab });
    if (!result.ok) {
      setStep({ name: "choose", error: { message: result.error, code: result.code } });
      return;
    }
    const { sheet, ...preview } = result.data;
    setStep({ name: "preview", source: { kind: "sheet", url: link, sheet }, preview, error });
  };

  const pickTab = (tab: number) => {
    if (step.name === "preview" && step.source.kind === "sheet") void previewSheet(step.source.url, tab);
  };

  const startOver = () => {
    if (inputRef.current) inputRef.current.value = "";
    setStep({ name: "choose", error: null });
  };

  const runImport = async () => {
    if (step.name !== "preview") return;
    const { source, preview } = step;
    setStep({ name: "importing", source, preview });
    if (source.kind === "file") {
      const result = await send<ImportResult>(source.file, "import");
      setStep(result.ok ? { name: "done", result: result.data } : { name: "preview", source, preview, error: result.error });
      return;
    }
    const result = await sendSheet<ImportResult>({ step: "import", url: source.url, tab: source.sheet.tab, hash: source.sheet.hash });
    if (result.ok) {
      setStep({ name: "done", result: result.data });
    } else if (result.code === "changed") {
      // The tab changed since the preview: nothing was saved; show the new preview with the reason.
      await previewSheet(source.url, source.sheet.tab, result.error);
    } else {
      setStep({ name: "preview", source, preview, error: result.error });
    }
  };

  return (
    <div className="min-w-0">
      <ol aria-label="Import steps" className="flex flex-wrap gap-x-5 gap-y-1 text-sm" data-tour="import-steps">
        {STEPS.map((label, i) => (
          <li
            key={label}
            aria-current={i === current ? "step" : undefined}
            className={i === current ? "font-semibold text-carbon" : "text-copy"}
          >
            <span
              aria-hidden="true"
              className={[
                "mr-1.5 inline-block size-2 rounded-full align-middle",
                i < current ? "bg-copy" : i === current ? "bg-carbon" : "border border-copy",
              ].join(" ")}
            />
            {label}
          </li>
        ))}
      </ol>

      {step.name === "choose" || step.name === "previewing" ? (
        <section aria-labelledby={`${inputId}-heading`} className="mt-4 rounded-panel bg-sheet p-4 sm:p-5">
          <h2 id={`${inputId}-heading`} className="text-lg font-bold">
            Choose a CSV file
          </h2>
          <p className="mt-1 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
            The same columns as the organizations sheet (Organization, EIN, Person name, Phone, Assigned rep, Status
            and the rest). Only Organization is required. Up to 10 MB. A file from Download CSV works too.
          </p>
          <label htmlFor={inputId} className="mt-4 block text-sm font-semibold">
            CSV file
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="file"
            accept=".csv,text/csv"
            // Until the page is interactive a chosen file would go nowhere.
            disabled={!hydrated || step.name === "previewing"}
            onChange={(event) => void choose(event.target.files?.[0])}
            data-tour="import-file"
            className="mt-1 block w-full max-w-full min-w-0 text-sm file:mr-3 file:min-h-11 file:rounded-chip file:border-0 file:bg-carbon file:px-4 file:font-semibold file:text-sheet disabled:opacity-60"
          />
          {/* Unit 6.5 (done rule google-sheets.md 2): the same import from a Google Sheet link. */}
          <form
            className="mt-5 border-t border-ruling pt-4"
            data-tour="import-sheet"
            onSubmit={(event) => {
              event.preventDefault();
              void previewSheet(sheetUrl, null);
            }}
          >
            <label htmlFor={`${inputId}-sheet`} className="block text-sm font-semibold">
              Or paste a Google Sheet link
            </label>
            <p className="mt-1 max-w-[65ch] text-sm leading-relaxed text-copy">
              The same columns and rules as a CSV. The tab the link opens on is read (the first tab otherwise); you can pick another
              tab in the preview. Connect Google Sheets on <Link href="/settings#google-sheets" className="font-semibold underline underline-offset-2">Settings</Link> first.
            </p>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <input
                id={`${inputId}-sheet`}
                type="url"
                inputMode="url"
                autoComplete="off"
                placeholder="https://docs.google.com/spreadsheets/d/…"
                value={sheetUrl}
                onChange={(event) => setSheetUrl(event.target.value)}
                disabled={!hydrated || step.name === "previewing"}
                data-sheet-link-input
                className="min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-sm disabled:opacity-60 sm:flex-1"
              />
              <button
                type="submit"
                disabled={!hydrated || step.name === "previewing" || !sheetUrl.trim()}
                data-sheet-preview
                className="min-h-11 shrink-0 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
              >
                Preview the Sheet
              </button>
            </div>
          </form>
          {step.name === "previewing" ? (
            <p role="status" className="mt-3 text-sm text-copy">
              Reading {step.label}…
            </p>
          ) : null}
          {step.name === "choose" && step.error ? (
            <p role="alert" className="mt-3 rounded-chip bg-stop-wash px-3 py-2 text-sm font-semibold wrap-break-word text-stop" data-import-error={step.error.code ?? "error"}>
              {step.error.message}
              {step.error.code === "not_connected" || step.error.code === "reconnect" ? (
                <>
                  {" "}
                  <Link href="/settings#google-sheets" className="underline underline-offset-2">
                    Open Settings
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
        </section>
      ) : null}

      {step.name === "preview" || step.name === "importing" ? (
        <PreviewPanel
          preview={step.preview}
          busy={step.name === "importing"}
          error={step.name === "preview" ? step.error : null}
          onImport={() => void runImport()}
          onStartOver={startOver}
          sheet={step.source.kind === "sheet" ? step.source.sheet : null}
          onPickTab={pickTab}
        />
      ) : null}

      {step.name === "done" ? <ResultPanel result={step.result} isAdmin={isAdmin} onStartOver={startOver} /> : null}
    </div>
  );
}

// --- Preview --------------------------------------------------------------------

/** The counts, worded for the preview (what will happen) or the result (what happened). */
function CountRows({ counts, done = false }: { counts: ImportCounts; done?: boolean }) {
  const rows: [string, number, string?][] = [
    ["Rows in the file", counts.total],
    [done ? "Imported cleanly" : "Will import cleanly", counts.clean],
    [done ? "Imported with review items" : "Will import with review items", counts.withReview],
    [
      done ? "Already in the CRM: empty fields filled in" : "Already in the CRM: only empty fields are filled in",
      counts.updated,
      counts.unchanged ? `${counts.unchanged} with nothing new` : undefined,
    ],
    ["Same organization as an earlier row: folded into it", counts.merged],
    ["Invalid and skipped", counts.invalid],
  ];
  if (counts.doNotCallOnly) {
    rows.push([
      done ? "Already in the CRM: marked do not call by a skipped row" : "Already in the CRM: will be marked do not call by a skipped row",
      counts.doNotCallOnly,
    ]);
  }
  if (counts.otherReps) {
    rows.push([
      done ? "Another rep's organization: left as it was" : "Another rep's organization: left as it is",
      counts.otherReps,
      counts.otherRepsDoNotCall
        ? `${counts.otherRepsDoNotCall} ${done ? "marked" : "will be marked"} do not call`
        : undefined,
    ]);
  }
  if (counts.assignedToOthers) {
    rows.push([
      done ? "Assigned to other reps: no longer on your lists" : "Will be assigned to other reps: they leave your lists",
      counts.assignedToOthers,
    ]);
  }
  return (
    <dl className="divide-y divide-ruling border-y border-ruling" data-testid="import-counts">
      {rows.map(([term, value, note]) => (
        <div key={term} className="flex items-baseline justify-between gap-4 py-2 text-[0.9375rem]">
          <dt className="min-w-0 text-copy">{term}</dt>
          <dd className="shrink-0 text-right font-semibold tabular-nums">
            {value.toLocaleString("en-US")}
            {note ? <span className="block text-xs font-normal text-copy">{note}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Reasons({ reasons, title }: { reasons: ImportReasonCount[]; title: string }) {
  if (!reasons.length) return null;
  return (
    <section className="mt-5" aria-label={title}>
      <h3 className="text-sm font-semibold text-copy">{title}</h3>
      <ul className="mt-2 divide-y divide-ruling border-y border-ruling">
        {reasons.map((r) => (
          <li key={`${r.reason}:${r.label}`} className="flex items-baseline justify-between gap-4 py-2 text-[0.9375rem]">
            <span className="min-w-0 break-words">{r.label}</span>
            <span className="shrink-0 font-semibold tabular-nums">×{r.count.toLocaleString("en-US")}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function PreviewPanel({
  preview,
  busy,
  error,
  onImport,
  onStartOver,
  sheet = null,
  onPickTab,
}: {
  preview: ImportPreview;
  busy: boolean;
  error: string | null;
  onImport: () => void;
  onStartOver: () => void;
  /** Unit 6.5: the Google Sheet the preview was read from, with its tabs. */
  sheet?: SheetInfo | null;
  onPickTab?: (tab: number) => void;
}) {
  const tabId = useId();
  const { counts, columns } = preview;
  const importable = counts.created + counts.updated;
  // Do not call from skipped rows, or onto another rep's organization.
  const dncOnly = counts.doNotCallOnly + counts.otherRepsDoNotCall;
  // A file whose only effect is do not call can still be imported.
  const action =
    importable === 0 && dncOnly > 0
      ? `Mark ${plural(dncOnly, "organization")} do not call`
      : `Import ${plural(importable, "organization")}`;
  return (
    <section aria-labelledby="preview-heading" aria-busy={busy} className="mt-4 rounded-panel bg-sheet p-4 sm:p-5">
      <h2 id="preview-heading" className="text-lg font-bold break-words">
        Preview of {preview.fileName}
      </h2>
      {sheet ? (
        <div className="mt-2 flex flex-col gap-1 text-sm sm:flex-row sm:flex-wrap sm:items-center sm:gap-3" data-sheet-source>
          <span className="min-w-0 text-copy wrap-break-word">From the Google Sheet &ldquo;{sheet.title}&rdquo;.</span>
          {sheet.tabs.length > 1 && onPickTab ? (
            <span className="flex min-w-0 items-center gap-2">
              <label htmlFor={tabId} className="font-semibold">
                Tab
              </label>
              <select
                id={tabId}
                value={sheet.tab}
                disabled={busy}
                onChange={(event) => onPickTab(Number(event.target.value))}
                data-sheet-tab
                className="min-h-10 max-w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-sm"
              >
                {sheet.tabs.map((t) => (
                  <option key={t.sheetId} value={t.sheetId}>
                    {t.title}
                  </option>
                ))}
              </select>
            </span>
          ) : null}
        </div>
      ) : null}
      {preview.blocked ? (
        <p role="alert" className="mt-3 rounded-chip bg-stop-wash px-3 py-2 text-[0.9375rem] font-semibold text-stop">
          {preview.blocked}
        </p>
      ) : (
        <p className="mt-1 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
          Nothing is saved yet. The file has {plural(counts.created, "new organization")}, and{" "}
          {counts.updated.toLocaleString("en-US")} that {counts.updated === 1 ? "is" : "are"} already in the CRM.
          {counts.otherReps
            ? ` ${plural(counts.otherReps, "organization belongs", "organizations belong")} to another rep and ${counts.otherReps === 1 ? "is" : "are"} left as ${counts.otherReps === 1 ? "it is" : "they are"}.`
            : ""}{" "}
          Every new lead starts as New.
        </p>
      )}

      <div className="mt-4 grid gap-x-8 gap-y-2 lg:grid-cols-2">
        <div className="min-w-0">
          <CountRows counts={counts} />
          <Reasons reasons={preview.reasons} title="Why rows need review or are skipped" />
        </div>
        <ColumnReport columns={columns} />
      </div>

      {error ? (
        <p role="alert" className="mt-4 rounded-chip bg-stop-wash px-3 py-2 text-sm font-semibold text-stop">
          {error}
        </p>
      ) : null}

      <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <button
          type="button"
          onClick={onImport}
          disabled={busy || Boolean(preview.blocked) || importable + dncOnly === 0}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
        >
          {busy ? "Importing…" : action}
        </button>
        <button
          type="button"
          onClick={onStartOver}
          disabled={busy}
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:border-copy disabled:opacity-50"
        >
          {sheet ? "Choose another file or Sheet" : "Choose another file"}
        </button>
      </div>

      {preview.rows.length ? (
        <section className="mt-6" aria-labelledby="preview-rows">
          <h3 id="preview-rows" className="text-base font-bold">
            {preview.rows.length < counts.total
              ? `The first ${preview.rows.length} rows, as they will be stored`
              : "Every row, as it will be stored"}
          </h3>
          <ul className="mt-2 grid gap-2 lg:grid-cols-2">
            {preview.rows.map((row) => (
              <PreviewRowCard key={row.line} row={row} />
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}

function ColumnReport({ columns }: { columns: ImportPreview["columns"] }) {
  return (
    <section aria-label="Columns" className="min-w-0 text-[0.9375rem]" data-tour="import-columns">
      <h3 className="text-sm font-semibold text-copy">Columns</h3>
      <p className="mt-2">
        {columns.matched.length} of 24 columns found.
        {columns.missingRequired.length ? (
          <span className="font-semibold text-stop"> Missing and required: {columns.missingRequired.join(", ")}.</span>
        ) : null}
      </p>
      {columns.missingOptional.length ? (
        <p className="mt-1 break-words text-copy">
          Not in the file (left empty): {columns.missingOptional.join(", ")}.
        </p>
      ) : null}
      {columns.ignored.length ? (
        <p className="mt-1 break-words text-copy">Ignored, not a CRM column: {columns.ignored.join(", ")}.</p>
      ) : null}
    </section>
  );
}

const ACTION_TEXT = {
  create: "New",
  update: "Already in the CRM",
  merge: "Same as an earlier row",
  skip: "Skipped",
} as const;

function PreviewRowCard({ row }: { row: ImportPreviewRow }) {
  const detail = (term: string, value: React.ReactNode) =>
    value ? (
      <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2">
        <dt className="text-copy">{term}</dt>
        <dd className="min-w-0 break-words">{value}</dd>
      </div>
    ) : null;
  const skipped = row.action === "skip";
  return (
    <li
      data-preview-line={row.line}
      className={`min-w-0 rounded-panel border p-3 text-sm ${skipped ? "border-stop/40 bg-stop-wash/40" : "border-ruling"}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="min-w-0 font-semibold break-words">{row.organization || "(no organization name)"}</p>
        <p className="shrink-0 text-xs text-copy">
          Row {row.line}: <span className={skipped ? "font-semibold text-stop" : "font-semibold text-carbon"}>{ACTION_TEXT[row.action]}</span>
        </p>
      </div>
      {row.action === "update" && row.matchedName ? (
        <p className="mt-1 text-copy">Fills in empty fields of {row.matchedName}.</p>
      ) : null}
      {row.otherRep ? (
        <p className="mt-1 text-copy" data-other-rep>
          Belongs to another rep, so it is left as it is.
          {row.doNotCall ? " The file says do not call, so it is still marked do not call." : ""}
        </p>
      ) : null}
      {row.action === "merge" && row.mergedIntoLine ? (
        <p className="mt-1 text-copy">Folded into row {row.mergedIntoLine}.</p>
      ) : null}
      {skipped ? (
        <ul className="mt-1 list-disc pl-5 text-stop">
          {row.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
          {row.skippedDoNotCall === "in_file" ? (
            <li>The row says do not call: the same organization elsewhere in this file is marked do not call.</li>
          ) : row.skippedDoNotCall === "in_crm" ? (
            <li>The row says do not call: the same organization already in the CRM is marked do not call.</li>
          ) : row.skippedDoNotCall === "not_found" ? (
            <li>
              The row says do not call, but it matches no lead in the CRM or in this file, so nothing is marked. Fix the row and import it again.
            </li>
          ) : null}
        </ul>
      ) : row.otherRep ? (
        row.doNotCall ? (
          <p className="mt-2">
            <DoNotCallMark />
          </p>
        ) : null
      ) : (
        <dl className="mt-2 space-y-1">
          {detail(
            "Status",
            <span className="inline-flex flex-wrap items-center gap-x-2">
              <StatusTag status="new" />
              {row.importedStatus ? <span className="text-copy">(file: {row.importedStatus})</span> : null}
              {row.doNotCall ? <DoNotCallMark /> : null}
            </span>,
          )}
          {detail("Phone", row.phone ? formatPhone(row.phone) : <span className="text-copy">None</span>)}
          {detail("Contact", row.personName)}
          {detail(
            "Rep",
            row.repName ?? <span className="text-copy">{row.repCell ? `Unassigned (no match for "${row.repCell}")` : "Unassigned"}</span>,
          )}
          {detail("EIN", row.ein)}
          {detail("Work tab", row.workTab)}
          {detail("Next step", row.nextStep)}
          {detail("Due", row.dueDate ? formatShortDate(row.dueDate) : null)}
          {detail("Agreed time", row.agreedTime ? formatEasternMoment(row.agreedTime) : null)}
        </dl>
      )}
      {row.reviews.length ? (
        <ul className="mt-2 space-y-0.5 border-t border-ruling pt-2" aria-label="Review items">
          {row.reviews.map((r) => (
            <li key={r} className="break-words">
              <span className="font-semibold">Review:</span> {r}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

// --- Result ---------------------------------------------------------------------

function ResultPanel({
  result,
  isAdmin,
  onStartOver,
}: {
  result: ImportResult;
  isAdmin: boolean;
  onStartOver: () => void;
}) {
  const { counts } = result;
  const parts = [
    counts.created ? `added ${plural(counts.created, "new organization")}` : null,
    counts.updated ? `matched ${plural(counts.updated, "organization")} already in the CRM` : null,
    counts.doNotCallOnly ? `marked ${plural(counts.doNotCallOnly, "organization")} do not call from skipped rows` : null,
    counts.otherRepsDoNotCall
      ? `marked ${plural(counts.otherRepsDoNotCall, "organization")} of other reps do not call`
      : null,
  ].filter(Boolean);
  // What a rep's lists won't show afterwards, said plainly.
  const repNotes = [
    // Unit 3.3 (done rule lead-assignment.md 1): rows with no rep went to the next reps in the rotation.
    result.assignedByRules
      ? `${plural(result.assignedByRules, "new organization", "new organizations")} with no rep in the file ${result.assignedByRules === 1 ? "was" : "were"} given one by the assignment rules (round-robin).`
      : null,
    counts.assignedToOthers
      ? `${plural(counts.assignedToOthers, "organization was", "organizations were")} assigned to other reps, so ${counts.assignedToOthers === 1 ? "it isn't" : "they aren't"} on your lists.`
      : null,
    counts.otherReps
      ? `${plural(counts.otherReps, "organization already belongs", "organizations already belong")} to another rep and ${counts.otherReps === 1 ? "was" : "were"} left as ${counts.otherReps === 1 ? "it was" : "they were"}.`
      : null,
  ].filter(Boolean);
  return (
    <section aria-labelledby="result-heading" className="mt-4 rounded-panel bg-sheet p-4 sm:p-5" data-tour="import-result">
      <h2 id="result-heading" className="text-lg font-bold" tabIndex={-1}>
        Import finished
      </h2>
      <p role="status" className="mt-1 max-w-[65ch] text-[0.9375rem] leading-relaxed">
        {result.fileName}: {parts.length ? parts.join(" and ") : "nothing new"}.
        {counts.invalid ? ` ${plural(counts.invalid, "row was", "rows were")} skipped.` : ""}{" "}
        {counts.reviewItems ? `${plural(counts.reviewItems, "item")} to review.` : "Nothing to review."}
      </p>
      {repNotes.length ? (
        <p className="mt-2 max-w-[65ch] text-[0.9375rem] leading-relaxed" data-testid="import-rep-notes">
          {repNotes.join(" ")}
        </p>
      ) : null}
      {!isAdmin && counts.reviewItems ? (
        <p className="mt-2 max-w-[65ch] text-sm leading-relaxed text-copy">
          Review shows you the items on your own and unassigned leads. Skipped rows and items on other reps&apos; leads
          are for admins.
        </p>
      ) : null}
      <div className="mt-4">
        <CountRows counts={counts} done />
        <Reasons reasons={result.reasons} title="Review items created" />
      </div>
      <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {counts.created ? (
          <Link
            href={`/organizations?batch=${result.batchId}`}
            className="inline-flex min-h-11 items-center justify-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
          >
            View imported
          </Link>
        ) : null}
        {counts.reviewItems ? (
          <Link
            href="/review"
            className="inline-flex min-h-11 items-center justify-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:border-copy"
          >
            Review {plural(counts.reviewItems, "item")}
          </Link>
        ) : null}
        <button
          type="button"
          onClick={onStartOver}
          className="min-h-11 rounded-chip px-4 text-sm font-semibold underline-offset-2 hover:underline"
        >
          Import another file
        </button>
      </div>
    </section>
  );
}
