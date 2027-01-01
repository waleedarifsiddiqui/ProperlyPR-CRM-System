"use client";

import { startTransition, useState } from "react";
import {
  createWebhookAction,
  deleteWebhookAction,
  retryWebhookDeliveryAction,
  sendWebhookTestAction,
  setWebhookActiveAction,
  updateWebhookAction,
} from "@/app/actions/public-api";
import {
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENT_NAMES,
  type WebhookDeliveryView,
  type WebhookEventName,
  type WebhookView,
} from "@/lib/public-api-types";
import { formatEasternMoment } from "@/lib/time";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → Webhooks for admins (unit 6.2, done rule platform.md 6): "Add
 * webhook" (URL, a secret typed by the admin or made by the CRM and shown
 * once, the events), and per webhook: Send test, Pause/Resume, Edit (URL and
 * events), Delete, and the latest 20 deliveries with status, the answer's
 * code and first 500 characters, attempts, and Retry now. Every action is a
 * Server Action that checks admin rights on the server.
 *
 * Cards on every screen size, so nothing scrolls sideways on a phone; URLs
 * and answers wrap.
 */

type Dialog =
  | { kind: "create" }
  | { kind: "created"; url: string; secret: string }
  | { kind: "edit"; hook: WebhookView }
  | { kind: "delete"; hook: WebhookView };

const PRIMARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const DANGER =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";
const DIALOG_CLASS =
  "m-auto w-[min(34rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

export function WebhooksManager({ webhooks }: { webhooks: WebhookView[] }) {
  const [dialog, setDialog] = useState<Dialog | null>(null);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => setDialog({ kind: "create" })} className={PRIMARY}>
          Add webhook
        </button>
        <p className="min-w-0 text-sm text-copy">
          Each post carries an <code className="font-mono text-carbon">X-ProperlyPR-Signature</code> header made with the
          webhook&apos;s secret; check it before trusting the post.
        </p>
      </div>

      <section aria-labelledby="webhooks-title">
        <h2 id="webhooks-title" className="text-lg font-bold">
          Webhooks <span className="font-normal text-copy">({webhooks.length})</span>
        </h2>
        {webhooks.length === 0 ? (
          <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
            No webhooks yet. Nothing is sent anywhere until one is added.
          </p>
        ) : (
          <ul aria-label="Webhooks" className="mt-3 flex flex-col gap-4">
            {webhooks.map((hook) => (
              <WebhookCard
                key={hook.id}
                hook={hook}
                onEdit={() => setDialog({ kind: "edit", hook })}
                onDelete={() => setDialog({ kind: "delete", hook })}
              />
            ))}
          </ul>
        )}
      </section>

      {dialog?.kind === "create" ? (
        <WebhookFormDialog
          onClose={() => setDialog(null)}
          onCreated={(url, secret) => (secret ? setDialog({ kind: "created", url, secret }) : setDialog(null))}
        />
      ) : null}
      {dialog?.kind === "edit" ? <WebhookFormDialog hook={dialog.hook} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "created" ? <SecretDialog url={dialog.url} secret={dialog.secret} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "delete" ? <DeleteDialog hook={dialog.hook} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function WebhookCard({ hook, onEdit, onDelete }: { hook: WebhookView; onEdit: () => void; onDelete: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<"test" | "active" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = (kind: "test" | "active") => {
    setBusy(kind);
    setError(null);
    startTransition(async () => {
      const result = kind === "test" ? await sendWebhookTestAction(hook.id) : await setWebhookActiveAction(hook.id, !hook.active);
      setBusy(null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (kind === "test") {
        const last = result.data.deliveries[0];
        toast({
          message:
            last?.status === "delivered"
              ? `Test delivered (${last.responseStatus}).`
              : `Test not delivered: ${last?.lastError ?? "no answer"}`,
        });
      } else {
        toast({ message: result.data.active ? "Webhook resumed." : "Webhook paused. New events aren't sent to it." });
      }
    });
  };

  return (
    <li data-webhook={hook.url} className="rounded-panel bg-sheet px-4 py-3">
      <div className="flex flex-col gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <span
              className={
                hook.active
                  ? "rounded-chip border border-ruling px-2 py-0.5 text-xs font-semibold"
                  : "rounded-chip border border-stop px-2 py-0.5 text-xs font-semibold text-stop"
              }
            >
              {hook.active ? "Active" : "Paused"}
            </span>
            <span className="min-w-0 font-mono text-sm break-all">{hook.url}</span>
          </p>
          <p className="mt-1 text-sm text-copy">
            Events: {hook.events.map((e) => WEBHOOK_EVENT_LABELS[e]).join(", ")}
          </p>
          <p className="text-sm break-all text-copy">
            Secret starts <code className="font-mono text-carbon">{hook.secretPrefix}…</code>
          </p>
          <p className="text-sm text-copy">
            Added {formatEasternMoment(hook.createdAt)}
            {hook.createdByName ? ` by ${hook.createdByName}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => act("test")}>
            {busy === "test" ? "Sending…" : "Send test"}
          </button>
          <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => act("active")}>
            {busy === "active" ? "Saving…" : hook.active ? "Pause" : "Resume"}
          </button>
          <button type="button" className={SECONDARY} onClick={onEdit}>
            Edit
          </button>
          <button type="button" className={DANGER} onClick={onDelete} aria-label={`Delete the webhook ${hook.url}`}>
            Delete
          </button>
        </div>
        <ErrorLine message={error} />
      </div>
      <details className="mt-3 rounded-chip border border-ruling" open={hook.deliveries.length > 0}>
        <summary className="flex min-h-10 cursor-pointer items-center px-3 text-sm font-semibold">
          Latest deliveries <span className="ml-1 font-normal text-copy">({hook.deliveries.length})</span>
        </summary>
        {hook.deliveries.length === 0 ? (
          <p className="border-t border-ruling px-3 py-2 text-sm text-copy">Nothing sent yet. Send test tries the URL now.</p>
        ) : (
          <ol aria-label={`Latest deliveries to ${hook.url}`} className="divide-y divide-ruling border-t border-ruling">
            {hook.deliveries.map((d) => (
              <DeliveryRow key={d.id} delivery={d} />
            ))}
          </ol>
        )}
      </details>
    </li>
  );
}

const STATUS_WORDS: Record<WebhookDeliveryView["status"], string> = {
  pending: "Retrying",
  delivered: "Delivered",
  failed: "Failed",
};

function DeliveryRow({ delivery: d }: { delivery: WebhookDeliveryView }) {
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = d.status === "pending" && d.attempts === 0;
  return (
    <li data-delivery={d.status} data-event={d.event} className="px-3 py-2 text-sm">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className={d.status === "delivered" ? "font-semibold" : d.status === "failed" ? "font-semibold text-stop" : "font-semibold"}>
          {waiting ? "Queued" : STATUS_WORDS[d.status]}
          {d.responseStatus !== null ? ` (${d.responseStatus})` : ""}
        </span>
        <span className="font-mono">{d.event}</span>
        <span className="text-copy">
          {d.attempts} {d.attempts === 1 ? "attempt" : "attempts"}
        </span>
      </p>
      <p className="text-copy">
        {formatEasternMoment(d.createdAt)}
        {d.lastAttemptAt ? ` · last tried ${formatEasternMoment(d.lastAttemptAt)}` : ""}
        {d.nextAt && !waiting ? ` · next try ${formatEasternMoment(d.nextAt)}` : ""}
      </p>
      {d.lastError && d.status !== "delivered" ? <p className="wrap-break-word text-stop">{d.lastError}</p> : null}
      {d.responseBody ? (
        <pre className="mt-1 max-h-32 overflow-y-auto rounded-chip bg-pad px-2 py-1 font-mono text-xs break-all whitespace-pre-wrap">
          {d.responseBody}
        </pre>
      ) : null}
      {d.status !== "delivered" ? (
        <div className="mt-1">
          <button
            type="button"
            className={SECONDARY}
            disabled={pending}
            onClick={() => {
              setPending(true);
              setError(null);
              startTransition(async () => {
                const result = await retryWebhookDeliveryAction(d.id);
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                const again = result.data.deliveries.find((x) => x.id === d.id);
                toast({ message: again?.status === "delivered" ? "Delivered." : `Not delivered: ${again?.lastError ?? "no answer"}` });
              });
            }}
          >
            {pending ? "Sending…" : "Retry now"}
          </button>
          <ErrorLine message={error} />
        </div>
      ) : null}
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

function WebhookFormDialog({
  hook,
  onClose,
  onCreated,
}: {
  hook?: WebhookView;
  onClose: () => void;
  onCreated?: (url: string, secret: string | null) => void;
}) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const title = hook ? "Edit webhook" : "Add webhook";
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS} initialFocus="#webhook-url">
      <DialogFrame title={title}>
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const url = String(data.get("url") ?? "");
            const events = data.getAll("events").map(String);
            const secret = String(data.get("secret") ?? "");
            setPending(true);
            setError(null);
            startTransition(async () => {
              if (hook) {
                const result = await updateWebhookAction(hook.id, { url, events });
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                toast({ message: "Webhook saved." });
                closeDialogOf(form);
                return;
              }
              const result = await createWebhookAction({ url, events, secret });
              setPending(false);
              if (!result.ok) {
                setError(result.error);
                return;
              }
              toast({ message: "Webhook added." });
              onCreated?.(result.data.webhook.url, result.data.secret);
            });
          }}
        >
          <label htmlFor="webhook-url" className="block text-sm font-semibold">
            URL
          </label>
          <input
            id="webhook-url"
            name="url"
            type="url"
            inputMode="url"
            autoComplete="off"
            required
            maxLength={2000}
            defaultValue={hook?.url ?? ""}
            placeholder="https://example.com/properlypr-webhook"
            className="mt-1 block min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
          {hook ? null : (
            <>
              <label htmlFor="webhook-secret" className="mt-4 block text-sm font-semibold">
                Secret <span className="font-normal text-copy">(optional)</span>
              </label>
              <input
                id="webhook-secret"
                name="secret"
                type="text"
                autoComplete="off"
                maxLength={200}
                className="mt-1 block min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 font-mono text-base"
              />
              <p className="mt-1 text-sm text-copy">
                16 characters or more. Leave it empty and the CRM makes one and shows it once.
              </p>
            </>
          )}
          <fieldset className="mt-4">
            <legend className="text-sm font-semibold">Events</legend>
            <div className="mt-1 grid gap-1 sm:grid-cols-2">
              {WEBHOOK_EVENT_NAMES.map((e: WebhookEventName) => (
                <label key={e} className="flex min-h-10 items-center gap-2 text-[0.9375rem]">
                  <input
                    type="checkbox"
                    name="events"
                    value={e}
                    defaultChecked={hook ? hook.events.includes(e) : true}
                    className="size-4"
                  />
                  <span>
                    {WEBHOOK_EVENT_LABELS[e]} <span className="font-mono text-xs text-copy">{e}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <ErrorLine message={error} />
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
              Cancel
            </button>
            <button type="submit" disabled={pending} className={PRIMARY}>
              {pending ? "Saving…" : hook ? "Save" : "Add webhook"}
            </button>
          </div>
        </form>
      </DialogFrame>
    </Modal>
  );
}

function SecretDialog({ url, secret, onClose }: { url: string; secret: string; onClose: () => void }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <Modal label="The webhook's secret" onClose={onClose} className={DIALOG_CLASS} initialFocus="#webhook-copy-secret">
      <DialogFrame title="The webhook's secret">
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Give this to the receiver at <span className="font-mono break-all">{url}</span> so it can check each post&apos;s
          signature. It won&apos;t be shown again; if it is lost, delete the webhook and add it again.
        </p>
        <p data-webhook-secret className="mt-4 rounded-chip border border-ruling bg-pad px-3 py-2 font-mono text-sm break-all select-all">
          {secret}
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            id="webhook-copy-secret"
            type="button"
            className={SECONDARY}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(secret);
                setCopied(true);
              } catch {
                toast({ message: "Couldn't copy. Select the secret and copy it by hand." });
              }
            }}
          >
            {copied ? "Copied" : "Copy secret"}
          </button>
          <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={PRIMARY}>
            Done
          </button>
        </div>
      </DialogFrame>
    </Modal>
  );
}

function DeleteDialog({ hook, onClose }: { hook: WebhookView; onClose: () => void }) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  return (
    <Modal label="Delete this webhook?" onClose={onClose} className={DIALOG_CLASS}>
      <DialogFrame title="Delete this webhook?">
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Nothing more is sent to <span className="font-mono break-all">{hook.url}</span>, deliveries still waiting are
          dropped, and its delivery log goes too. To stop it for a while instead, pause it.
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
                const result = await deleteWebhookAction(hook.id);
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                toast({ message: "Webhook deleted." });
                closeDialogOf(button);
              });
            }}
          >
            {pending ? "Deleting…" : "Delete webhook"}
          </button>
        </div>
      </DialogFrame>
    </Modal>
  );
}
