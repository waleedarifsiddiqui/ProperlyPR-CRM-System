"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  FILE_PICKER_ACCEPT,
  FILE_RULE,
  formatFileSize,
  MAX_FILE_BYTES,
  type LeadFilesData,
  type LeadFileView,
  type UploadAnswer,
} from "@/lib/files";
import { formatEasternMoment } from "@/lib/time";
import { useLeadChanges } from "@/components/workspace/live";

/**
 * The Files section of a lead (unit 3.6; done rules `docs/done/files.md`),
 * on the full record (the organization record) and the slide-over.
 *
 * - Everyone who can see the lead sees its files: name, type, size, who
 *   added it and when (rule 3). Long names wrap; the full name is also the
 *   row's tooltip.
 * - "Download" asks the server for a link made on request
 *   (POST /api/files/:id/link, 10 minutes, this person only) and opens it at
 *   once; the link is never kept or shown. Images (not HEIC, which most
 *   browsers can't show) also have "View", which
 *   opens the image inline in a new tab (rule 3: images may be previewed).
 * - Anyone who can edit the lead adds files with "Add files" or by dropping
 *   them on the section, several at once (rule 2). Each goes to
 *   POST /api/leads/:id/files on its own, one after another, with its
 *   progress; a refused file stays in the list with the server's reason.
 * - The uploader and admins see "Remove", with a confirmation (rule 4).
 * - It reloads when the lead changes anywhere (`lead.changed`: an upload or
 *   removal in another tab, by another person).
 */

type Load = { state: "loading" } | { state: "ready"; data: LeadFilesData } | { state: "missing" } | { state: "error" };

type Upload = {
  key: string;
  name: string;
  size: number;
  state: "waiting" | "uploading" | "refused";
  /** 0–1 while uploading. */
  progress: number;
  error?: string;
};

const BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

function sendFile(leadId: string, file: File, onProgress: (fraction: number) => void): Promise<UploadAnswer> {
  return new Promise((resolve) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/leads/${encodeURIComponent(leadId)}/files?name=${encodeURIComponent(file.name)}`);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    // The server's fallback if a proxy forwards the body without Content-Length.
    request.setRequestHeader("X-File-Size", String(file.size));
    request.responseType = "json";
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    request.onload = () => {
      const body = request.response as Partial<UploadAnswer> & { error?: string } | null;
      if (body && body.ok === true && "file" in body) resolve(body as UploadAnswer);
      else if (request.status === 401) resolve({ ok: false, error: "You're signed out. Sign in again, then add the file." });
      else resolve({ ok: false, error: body?.error ?? "The file wasn't saved. Try again." });
    };
    request.onerror = () => resolve({ ok: false, error: "The upload didn't finish. Check your connection and try again." });
    request.send(file);
  });
}

async function askForLink(fileId: string, preview: boolean): Promise<{ url: string } | { error: string }> {
  try {
    const response = await fetch(`/api/files/${encodeURIComponent(fileId)}/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preview }),
      cache: "no-store",
    });
    const body = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
    if (response.ok && body.url) return { url: body.url };
    return { error: body.error ?? "The download link couldn't be made. Try again." };
  } catch {
    return { error: "The download link couldn't be made. Check your connection." };
  }
}

export function LeadFiles({
  leadId,
  headingLevel = 2,
  onChanged,
}: {
  leadId: string;
  /** h2 on the record, h3 in the slide-over. */
  headingLevel?: 2 | 3;
  /** After this person added or removed a file (the slide-over reloads its timeline). */
  onChanged?: () => void;
}) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const queue = useRef<{ key: string; file: File }[]>([]);
  const running = useRef(false);
  const inputId = useId();
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const headingId = `lead-files-${leadId}`;

  useEffect(() => {
    let current = true;
    fetch(`/api/leads/${encodeURIComponent(leadId)}/files`, { cache: "no-store" })
      .then(async (response): Promise<Load | null> => {
        if (response.ok) return { state: "ready", data: (await response.json()) as LeadFilesData };
        if (response.status === 404 || response.status === 401) return { state: "missing" };
        return null;
      })
      .catch(() => null)
      .then((next) => {
        if (!current) return;
        // Keep what is shown if a background reload fails.
        setLoad((previous) => next ?? (previous.state === "ready" ? previous : { state: "error" }));
      });
    return () => {
      current = false;
    };
  }, [leadId, reload]);

  const refresh = useCallback(() => setReload((n) => n + 1), []);

  useLeadChanges((event) => {
    if (event.lead.id === leadId) refresh();
  });

  const update = useCallback((key: string, patch: Partial<Upload> | null) => {
    setUploads((list) => (patch === null ? list.filter((u) => u.key !== key) : list.map((u) => (u.key === key ? { ...u, ...patch } : u))));
  }, []);

  const runQueue = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      for (let next = queue.current.shift(); next; next = queue.current.shift()) {
        const { key, file } = next;
        update(key, { state: "uploading", progress: 0 });
        const answer = await sendFile(leadId, file, (progress) => update(key, { progress }));
        if (answer.ok) {
          update(key, null);
          refresh();
          onChanged?.();
        } else {
          update(key, { state: "refused", error: answer.error });
        }
      }
    } finally {
      running.current = false;
    }
  }, [leadId, onChanged, refresh, update]);

  const addFiles = useCallback(
    (files: FileList | File[]) => {
      const added: Upload[] = [];
      for (const file of Array.from(files)) {
        const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        // The same limits as the server's, so an obvious refusal doesn't wait for an upload.
        if (file.size > MAX_FILE_BYTES) {
          added.push({ key, name: file.name, size: file.size, state: "refused", progress: 0, error: `${FILE_RULE}. This file is ${formatFileSize(file.size)}.` });
        } else if (file.size === 0) {
          added.push({ key, name: file.name, size: 0, state: "refused", progress: 0, error: "This file is empty." });
        } else {
          added.push({ key, name: file.name, size: file.size, state: "waiting", progress: 0 });
          queue.current.push({ key, file });
        }
      }
      setUploads((list) => [...list, ...added]);
      void runQueue();
    },
    [runQueue],
  );

  const heading = (
    <Heading id={headingId} className={headingLevel === 2 ? "text-lg font-bold" : "text-sm font-semibold text-copy"}>
      Files
    </Heading>
  );

  if (load.state === "missing") return null;
  if (load.state !== "ready") {
    return (
      <section aria-labelledby={headingId}>
        {heading}
        {load.state === "loading" ? (
          <span aria-busy="true" className="mt-2 block h-12 rounded-panel bg-wash" />
        ) : (
          <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-copy">
            The files didn&apos;t load.
            <button
              type="button"
              onClick={() => {
                setLoad({ state: "loading" });
                refresh();
              }}
              className={BUTTON}
            >
              Try again
            </button>
          </p>
        )}
      </section>
    );
  }

  const { files, canUpload } = load.data;
  const busy = uploads.some((u) => u.state === "waiting" || u.state === "uploading");

  return (
    <section
      aria-labelledby={headingId}
      data-lead-files={leadId}
      className={`min-w-0 rounded-panel ${dragging ? "outline-2 outline-offset-4 outline-focus outline-dashed" : ""}`}
      onDragOver={
        canUpload
          ? (event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setDragging(true);
            }
          : undefined
      }
      onDragLeave={
        canUpload
          ? (event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
            }
          : undefined
      }
      onDrop={
        canUpload
          ? (event) => {
              if (!event.dataTransfer.files.length) return;
              event.preventDefault();
              setDragging(false);
              addFiles(event.dataTransfer.files);
            }
          : undefined
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        {canUpload ? (
          <>
            <input
              ref={inputRef}
              id={inputId}
              type="file"
              multiple
              accept={FILE_PICKER_ACCEPT}
              className="sr-only"
              tabIndex={-1}
              data-lead-files-input
              onChange={(event) => {
                if (event.currentTarget.files?.length) addFiles(event.currentTarget.files);
                event.currentTarget.value = "";
              }}
            />
            <button type="button" onClick={() => inputRef.current?.click()} className={BUTTON} data-lead-files-add>
              Add files
            </button>
          </>
        ) : null}
      </div>
      {canUpload ? (
        <p className="mt-1 text-sm text-copy">
          <span className="hidden sm:inline">Drop files here or choose Add files. </span>
          PDF, Word, Excel, PowerPoint, images, text and CSV, up to 25 MB each.
        </p>
      ) : null}

      {uploads.length ? (
        <ul aria-label="Files being added" aria-busy={busy} className="mt-2 space-y-2" data-lead-files-uploads>
          {uploads.map((upload) => (
            <li
              key={upload.key}
              className={`min-w-0 rounded-chip border px-3 py-2 text-[0.9375rem] ${upload.state === "refused" ? "border-stop" : "border-ruling"}`}
              data-upload-state={upload.state}
            >
              <div className="flex min-w-0 items-start justify-between gap-2">
                <p className="min-w-0 font-semibold [overflow-wrap:anywhere]" title={upload.name}>
                  {upload.name}
                </p>
                {upload.state === "refused" ? (
                  <button type="button" onClick={() => update(upload.key, null)} className="shrink-0 text-sm font-semibold underline underline-offset-2">
                    Dismiss
                  </button>
                ) : null}
              </div>
              {upload.state === "refused" ? (
                <p role="alert" className="mt-1 text-sm break-words text-stop" data-upload-error>
                  {upload.error}
                </p>
              ) : (
                <>
                  <p className="mt-1 text-sm text-copy">
                    {upload.state === "waiting" ? "Waiting…" : `Adding… ${Math.round(upload.progress * 100)}%`} ({formatFileSize(upload.size)})
                  </p>
                  <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-wash">
                    <span className="block h-full bg-carbon transition-[width]" style={{ width: `${Math.round(upload.progress * 100)}%` }} />
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {files.length === 0 ? (
        <p className="mt-2 text-[0.9375rem] text-copy">
          {canUpload ? "No files yet. Add a proposal, a contract or a photo here." : "No files on this lead."}
        </p>
      ) : (
        <ul aria-label="Files on this lead" className="mt-2 divide-y divide-ruling border-y border-ruling">
          {files.map((file) => (
            <FileRow key={file.id} file={file} onRemoved={() => {
              refresh();
              onChanged?.();
            }} />
          ))}
        </ul>
      )}
    </section>
  );
}

function FileRow({ file, onRemoved }: { file: LeadFileView; onRemoved: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState<null | "download" | "view" | "remove">(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [gone, setGone] = useState(false);

  async function open(preview: boolean) {
    setProblem(null);
    // A tab opened during the click, so a pop-up blocker allows it; it gets the link once the server makes it.
    const tab = preview ? window.open("about:blank", "_blank") : null;
    setWorking(preview ? "view" : "download");
    const answer = await askForLink(file.id, preview);
    setWorking(null);
    if ("error" in answer) {
      tab?.close();
      setProblem(answer.error);
      return;
    }
    if (preview) {
      if (!tab) {
        setProblem("Your browser blocked the new tab. Allow pop-ups for the CRM, or use Download.");
        return;
      }
      tab.opener = null;
      tab.location.replace(answer.url);
      return;
    }
    // Served as an attachment: the browser saves it and this page stays where it is.
    const link = document.createElement("a");
    link.href = answer.url;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function remove() {
    setProblem(null);
    setWorking("remove");
    try {
      const response = await fetch(`/api/files/${encodeURIComponent(file.id)}`, { method: "DELETE", cache: "no-store" });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (response.ok) {
        // Rule 4: it leaves the list at once; the reload confirms it.
        setGone(true);
        onRemoved();
        return;
      }
      setProblem(body.error ?? "The file wasn't removed. Try again.");
    } catch {
      setProblem("The file wasn't removed. Check your connection and try again.");
    } finally {
      setWorking(null);
      setConfirming(false);
    }
  }

  if (gone) return null;
  return (
    <li className="min-w-0 py-3" data-lead-file={file.id}>
      <p className="font-semibold [overflow-wrap:anywhere]" title={file.name} data-file-name>
        {file.name}
      </p>
      <p className="mt-0.5 text-sm text-copy">
        {file.typeLabel} · {formatFileSize(file.sizeBytes)} · {file.uploadedByName ?? "A former user"} · {formatEasternMoment(file.uploadedAt)}
      </p>
      {confirming ? (
        <div className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label={`Remove ${file.name}?`}>
          <span className="text-sm">Remove this file?</span>
          <button
            type="button"
            onClick={() => void remove()}
            disabled={working !== null}
            className="inline-flex min-h-10 items-center rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-50"
            data-file-remove-confirm
          >
            {working === "remove" ? "Removing…" : "Remove"}
          </button>
          <button type="button" onClick={() => setConfirming(false)} disabled={working !== null} className={BUTTON}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void open(false)} disabled={working !== null} className={BUTTON} data-file-download>
            {working === "download" ? "Preparing…" : "Download"}
          </button>
          {file.canPreview ? (
            <button type="button" onClick={() => void open(true)} disabled={working !== null} className={BUTTON} data-file-view>
              {working === "view" ? "Opening…" : "View"}
            </button>
          ) : null}
          {file.canRemove ? (
            <button type="button" onClick={() => setConfirming(true)} disabled={working !== null} className={BUTTON} data-file-remove>
              Remove
            </button>
          ) : null}
        </div>
      )}
      {problem ? (
        <p role="alert" className="mt-1 text-sm break-words text-stop">
          {problem}
        </p>
      ) : null}
    </li>
  );
}
