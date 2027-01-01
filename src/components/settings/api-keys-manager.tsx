"use client";

import { startTransition, useState } from "react";
import { createApiKeyAction, revokeApiKeyAction } from "@/app/actions/public-api";
import type { ApiKeyView } from "@/lib/public-api-types";
import { formatEasternMoment } from "@/lib/time";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → API keys for admins (unit 6.2, done rule platform.md 4): "New
 * key" (asks for a name, then shows the whole key once with Copy), the keys
 * with their prefix, who made them and when, last used, Revoke (with a
 * confirmation), and each key's latest 20 requests under "Latest requests".
 * Every action is a Server Action that checks admin rights on the server.
 *
 * Cards on every screen size, so nothing scrolls sideways on a phone; long
 * keys and paths wrap.
 */

type Dialog = { kind: "create" } | { kind: "created"; key: ApiKeyView; secret: string } | { kind: "revoke"; key: ApiKeyView };

const PRIMARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const DANGER =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";
const DIALOG_CLASS =
  "m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

export function ApiKeysManager({ keys }: { keys: ApiKeyView[] }) {
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const active = keys.filter((k) => !k.revokedAt);
  const revoked = keys.filter((k) => k.revokedAt);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => setDialog({ kind: "create" })} className={PRIMARY}>
          New key
        </button>
        <p className="min-w-0 text-sm text-copy">
          One key per tool. The key is shown once. Up to 600 requests a minute per key; every request is logged.
        </p>
      </div>

      <section aria-labelledby="api-keys-title">
        <h2 id="api-keys-title" className="text-lg font-bold">
          Keys <span className="font-normal text-copy">({active.length})</span>
        </h2>
        {active.length === 0 ? (
          <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
            No keys yet. Requests to the API without a valid key are refused.
          </p>
        ) : (
          <ul aria-label="Active API keys" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
            {active.map((key) => (
              <KeyRow key={key.id} item={key} onRevoke={() => setDialog({ kind: "revoke", key })} />
            ))}
          </ul>
        )}
      </section>

      {revoked.length ? (
        <section aria-labelledby="api-revoked-title">
          <h2 id="api-revoked-title" className="text-lg font-bold">
            Revoked <span className="font-normal text-copy">({revoked.length})</span>
          </h2>
          <ul aria-label="Revoked API keys" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
            {revoked.map((key) => (
              <KeyRow key={key.id} item={key} />
            ))}
          </ul>
        </section>
      ) : null}

      {dialog?.kind === "create" ? (
        <CreateDialog onClose={() => setDialog(null)} onCreated={(key, secret) => setDialog({ kind: "created", key, secret })} />
      ) : null}
      {dialog?.kind === "created" ? <CreatedDialog name={dialog.key.name} secret={dialog.secret} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "revoke" ? <RevokeDialog item={dialog.key} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function KeyRow({ item, onRevoke }: { item: ApiKeyView; onRevoke?: () => void }) {
  return (
    <li data-api-key={item.name} className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <p className="font-semibold wrap-break-word">{item.name}</p>
          <p className="text-sm break-all text-copy">
            Key starts <code className="font-mono text-carbon">{item.keyPrefix}…</code>
          </p>
          <p className="text-sm text-copy">
            Created {formatEasternMoment(item.createdAt)}
            {item.createdByName ? ` by ${item.createdByName}` : ""}
          </p>
          <p className="text-sm text-copy">{item.lastUsedAt ? `Last used ${formatEasternMoment(item.lastUsedAt)}` : "Never used"}</p>
          {item.revokedAt ? (
            <p className="text-sm font-semibold text-stop">
              Revoked {formatEasternMoment(item.revokedAt)}
              {item.revokedByName ? ` by ${item.revokedByName}` : ""}
            </p>
          ) : null}
        </div>
        {onRevoke ? (
          <div>
            <button type="button" onClick={onRevoke} className={DANGER} aria-label={`Revoke the key ${item.name}`}>
              Revoke
            </button>
          </div>
        ) : null}
      </div>
      <details className="group rounded-chip border border-ruling">
        <summary className="flex min-h-10 cursor-pointer items-center px-3 text-sm font-semibold">
          Latest requests <span className="ml-1 font-normal text-copy">({item.requests.length})</span>
        </summary>
        {item.requests.length === 0 ? (
          <p className="border-t border-ruling px-3 py-2 text-sm text-copy">No requests with this key yet.</p>
        ) : (
          <ol aria-label={`Latest requests with ${item.name}`} className="divide-y divide-ruling border-t border-ruling">
            {item.requests.map((r) => (
              <li key={r.id} data-api-request={r.status} className="px-3 py-2 text-sm">
                <p className="flex flex-wrap items-baseline gap-x-2">
                  <span className={r.status < 400 ? "font-semibold" : "font-semibold text-stop"}>{r.status}</span>
                  <span className="font-mono">{r.method}</span>
                  <span className="min-w-0 font-mono break-all">{r.path}</span>
                </p>
                <p className="text-copy">
                  {formatEasternMoment(r.at)} · {r.ms} ms
                </p>
              </li>
            ))}
          </ol>
        )}
      </details>
    </li>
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

function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (key: ApiKeyView, secret: string) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  return (
    <Modal label="New API key" onClose={onClose} className={DIALOG_CLASS} initialFocus="#api-key-name">
      <DialogFrame title="New API key">
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const name = String(new FormData(event.currentTarget).get("name") ?? "");
            setPending(true);
            setError(null);
            startTransition(async () => {
              const result = await createApiKeyAction(name);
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
            Name it after the tool that will use it, so the request log says who asked. The key can read everything an
            admin sees, and nothing can be changed with it.
          </p>
          <label htmlFor="api-key-name" className="mt-4 block text-sm font-semibold">
            Name
          </label>
          <input
            id="api-key-name"
            name="name"
            type="text"
            autoComplete="off"
            required
            maxLength={80}
            placeholder="Reporting dashboard"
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

function CreatedDialog({ name, secret, onClose }: { name: string; secret: string; onClose: () => void }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <Modal label={`Key ${name}`} onClose={onClose} className={DIALOG_CLASS} initialFocus="#api-copy-key">
      <DialogFrame title={`Key “${name}”`}>
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Copy it now and send it as the header <code className="font-mono text-carbon">Authorization: Bearer &lt;key&gt;</code>.
          It won&apos;t be shown again; if it is lost, revoke it and create a new one.
        </p>
        <p data-api-secret className="mt-4 rounded-chip border border-ruling bg-pad px-3 py-2 font-mono text-sm break-all select-all">
          {secret}
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            id="api-copy-key"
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

function RevokeDialog({ item, onClose }: { item: ApiKeyView; onClose: () => void }) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const title = `Revoke the key “${item.name}”?`;
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <DialogFrame title={title}>
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Every request with this key is refused from now on. Its request log stays. This can&apos;t be undone.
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
                const result = await revokeApiKeyAction(item.id);
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                toast({ message: `Revoked the key “${item.name}”.` });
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
