"use client";

import { startTransition, useState } from "react";
import { createN8nKeyAction, revokeN8nKeyAction } from "@/app/actions/n8n";
import type { N8nKeyView, N8nOverview, N8nPushView } from "@/lib/n8n-types";
import { formatEasternMoment } from "@/lib/time";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → N8N for admins (unit 2.5): the keys, one per workflow, with
 * "New key" (asks for the workflow's name, then shows the whole key once with
 * a Copy button) and "Revoke" (with a confirmation). Below, the latest
 * requests to the endpoint, refused ones included. Every action is a Server
 * Action that checks admin rights on the server.
 *
 * Cards on every screen size, so nothing scrolls sideways on a phone; long
 * keys and details wrap.
 */

type Dialog = { kind: "create" } | { kind: "created"; key: N8nKeyView; secret: string } | { kind: "revoke"; key: N8nKeyView };

const PRIMARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const DANGER =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";
const DIALOG_CLASS =
  "m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

export function N8nKeysManager({ overview }: { overview: N8nOverview }) {
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const active = overview.keys.filter((k) => !k.revokedAt);
  const revoked = overview.keys.filter((k) => k.revokedAt);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => setDialog({ kind: "create" })} className={PRIMARY}>
          New key
        </button>
        <p className="text-sm text-copy">
          One key per workflow. The key is shown once; how to use it is in the team&apos;s N8N guide (docs/n8n.md).
        </p>
      </div>

      <section aria-labelledby="keys-title">
        <h2 id="keys-title" className="text-lg font-bold">
          Keys <span className="font-normal text-copy">({active.length})</span>
        </h2>
        {active.length === 0 ? (
          <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
            No workflow has a key yet. Pushes without a valid key are refused.
          </p>
        ) : (
          <ul aria-label="Active keys" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
            {active.map((key) => (
              <KeyRow key={key.id} item={key} onRevoke={() => setDialog({ kind: "revoke", key })} />
            ))}
          </ul>
        )}
      </section>

      {revoked.length ? (
        <section aria-labelledby="revoked-title">
          <h2 id="revoked-title" className="text-lg font-bold">
            Revoked <span className="font-normal text-copy">({revoked.length})</span>
          </h2>
          <ul aria-label="Revoked keys" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
            {revoked.map((key) => (
              <KeyRow key={key.id} item={key} />
            ))}
          </ul>
        </section>
      ) : null}

      <RecentPushes pushes={overview.pushes} />

      {dialog?.kind === "create" ? (
        <CreateDialog
          onClose={() => setDialog(null)}
          onCreated={(key, secret) => setDialog({ kind: "created", key, secret })}
        />
      ) : null}
      {dialog?.kind === "created" ? (
        <CreatedDialog workflowName={dialog.key.workflowName} secret={dialog.secret} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "revoke" ? <RevokeDialog item={dialog.key} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function KeyRow({ item, onRevoke }: { item: N8nKeyView; onRevoke?: () => void }) {
  return (
    <li data-n8n-key={item.workflowName} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p className="font-semibold wrap-break-word">{item.workflowName}</p>
        <p className="text-sm break-all text-copy">
          Key starts <code className="font-mono text-carbon">{item.keyPrefix}…</code>
        </p>
        <p className="text-sm text-copy">
          Created {formatEasternMoment(item.createdAt)}
          {item.createdByName ? ` by ${item.createdByName}` : ""}
        </p>
        <p className="text-sm text-copy">
          {item.lastUsedAt ? `Last used ${formatEasternMoment(item.lastUsedAt)}` : "Never used"}
        </p>
        {item.revokedAt ? (
          <p className="text-sm font-semibold text-stop">
            Revoked {formatEasternMoment(item.revokedAt)}
            {item.revokedByName ? ` by ${item.revokedByName}` : ""}
          </p>
        ) : null}
      </div>
      {onRevoke ? (
        <div>
          <button type="button" onClick={onRevoke} className={DANGER} aria-label={`Revoke the key for ${item.workflowName}`}>
            Revoke
          </button>
        </div>
      ) : null}
    </li>
  );
}

const OUTCOME_WORDS: Record<N8nPushView["outcome"], string> = {
  processed: "Saved",
  refused: "Refused",
  error: "Failed",
};

function RecentPushes({ pushes }: { pushes: N8nPushView[] }) {
  return (
    <section aria-labelledby="pushes-title">
      <h2 id="pushes-title" className="text-lg font-bold">
        Latest pushes
      </h2>
      <p className="text-sm text-copy">Every request is logged, refused ones too. The latest 20.</p>
      {pushes.length === 0 ? (
        <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
          Nothing has been pushed yet.
        </p>
      ) : (
        <ol aria-label="Latest pushes" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
          {pushes.map((p) => (
            <li key={p.id} data-n8n-push={p.outcome} className="px-4 py-3 text-[0.9375rem]">
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className={p.outcome === "processed" ? "font-semibold" : "font-semibold text-stop"}>
                  {OUTCOME_WORDS[p.outcome]} ({p.httpStatus})
                </span>
                <span className="wrap-break-word">{p.workflowName ?? "Unknown key"}</span>
                {p.kind ? <span className="text-copy">{p.kind}</span> : null}
              </p>
              {p.detail ? <p className="mt-0.5 text-sm wrap-break-word text-copy">{p.detail}</p> : null}
              <p className="text-sm text-copy">{formatEasternMoment(p.at)}</p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function DialogFrame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="p-5">
      <h2 className="text-xl leading-tight font-bold">{title}</h2>
      {children}
    </div>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="mt-3 rounded-chip border border-stop bg-stop-wash px-3 py-2 text-[0.9375rem] font-semibold">
      {message}
    </p>
  );
}

function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (key: N8nKeyView, secret: string) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  return (
    <Modal label="New N8N key" onClose={onClose} className={DIALOG_CLASS} initialFocus="#n8n-workflow-name">
      <DialogFrame title="New N8N key">
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const name = String(new FormData(event.currentTarget).get("workflowName") ?? "");
            setPending(true);
            setError(null);
            startTransition(async () => {
              const result = await createN8nKeyAction(name);
              setPending(false);
              if (!result.ok) {
                setError(result.error);
                return;
              }
              onCreated(result.data.key, result.data.secret);
            });
          }}
        >
          <p className="text-[0.9375rem] leading-relaxed text-copy">
            Name the workflow that will use the key. Everything it adds shows on the timeline as &ldquo;N8N (its
            name)&rdquo;.
          </p>
          <label htmlFor="n8n-workflow-name" className="mt-4 block text-sm font-semibold">
            Workflow name
          </label>
          <input
            id="n8n-workflow-name"
            name="workflowName"
            type="text"
            autoComplete="off"
            required
            maxLength={80}
            placeholder="Prospect research"
            className="mt-1 block min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
          <ErrorLine message={error} />
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
              Cancel
            </button>
            <button type="submit" disabled={pending} className={PRIMARY}>
              {pending ? "Creating…" : "Create key"}
            </button>
          </div>
        </form>
      </DialogFrame>
    </Modal>
  );
}

function CreatedDialog({ workflowName, secret, onClose }: { workflowName: string; secret: string; onClose: () => void }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <Modal label={`Key for ${workflowName}`} onClose={onClose} className={DIALOG_CLASS} initialFocus="#n8n-copy-key">
      <DialogFrame title={`Key for ${workflowName}`}>
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Copy it into the workflow&apos;s HTTP Request node now, as the header{" "}
          <code className="font-mono text-carbon">Authorization: Bearer &lt;key&gt;</code>. It won&apos;t be shown
          again; if it is lost, revoke it and create a new one.
        </p>
        <p
          data-n8n-secret
          className="mt-4 rounded-chip border border-ruling bg-pad px-3 py-2 font-mono text-sm break-all select-all"
        >
          {secret}
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            id="n8n-copy-key"
            type="button"
            className={SECONDARY}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(secret);
                setCopied(true);
              } catch {
                toast({ message: "Couldn't copy. Select the key and copy it by hand." });
              }
            }}
          >
            {copied ? "Copied" : "Copy key"}
          </button>
          <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={PRIMARY}>
            Done
          </button>
        </div>
      </DialogFrame>
    </Modal>
  );
}

function RevokeDialog({ item, onClose }: { item: N8nKeyView; onClose: () => void }) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const title = `Revoke the key for ${item.workflowName}?`;
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <DialogFrame title={title}>
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Every push with this key is refused from now on, so the workflow stops adding research until it gets a new
          key. What it already added stays. This can&apos;t be undone.
        </p>
        <ErrorLine message={error} />
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
            Cancel
          </button>
          <button
            type="button"
            disabled={pending}
            className={DANGER}
            onClick={(event) => {
              const button = event.currentTarget;
              setPending(true);
              setError(null);
              startTransition(async () => {
                const result = await revokeN8nKeyAction(item.id);
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                toast({ message: `Revoked the key for ${item.workflowName}.` });
                closeDialogOf(button);
              });
            }}
          >
            {pending ? "Revoking…" : "Revoke key"}
          </button>
        </div>
      </DialogFrame>
    </Modal>
  );
}
