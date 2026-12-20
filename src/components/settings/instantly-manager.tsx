"use client";

import { startTransition, useState } from "react";
import { connectInstantlyAction, removeInstantlyWebhookAction, setInstantlyCampaignRepsAction } from "@/app/actions/instantly";
import { campaignMailboxesText, type CampaignAssignments, type CampaignAssignmentView } from "@/lib/instantly-campaigns";
import type { InstantlyConnectionView, InstantlyDeliveryView, InstantlyOverview } from "@/lib/instantly-types";
import { formatEasternMoment } from "@/lib/time";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → Instantly for admins (unit 2.7): the connection ("Connect
 * webhooks" when there is none; what Instantly says about it and "Remove"
 * when there is), any other webhooks in the Instantly workspace, what the CRM
 * does with each event, and the latest deliveries, refused ones included.
 * Every action is a Server Action that checks admin rights on the server.
 *
 * Cards on every screen size, so nothing scrolls sideways on a phone; long
 * addresses and details wrap.
 */

const PRIMARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const DANGER =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";
const DIALOG_CLASS =
  "m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";
const EMPTY = "mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy";

export function InstantlyManager({ overview, campaigns }: { overview: InstantlyOverview; campaigns: CampaignAssignments }) {
  const [removing, setRemoving] = useState<InstantlyConnectionView | null>(null);
  const [editing, setEditing] = useState<CampaignAssignmentView | null>(null);
  return (
    <div className="flex flex-col gap-8">
      <Connection overview={overview} onRemove={setRemoving} />
      <Campaigns data={campaigns} configured={overview.configured} onEdit={setEditing} />
      {editing ? <RepsDialog campaign={editing} reps={campaigns.reps} onClose={() => setEditing(null)} /> : null}
      {overview.others.length ? <OtherWebhooks overview={overview} /> : null}
      <Events overview={overview} />
      <Deliveries deliveries={overview.deliveries} />
      {removing ? <RemoveDialog item={removing} onClose={() => setRemoving(null)} /> : null}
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

const STATE_WORDS: Record<InstantlyConnectionView["remoteState"], string> = {
  active: "Active in Instantly",
  disabled: "Disabled by Instantly",
  missing: "No longer in Instantly",
  unknown: "Instantly couldn't be asked",
};

function Connection({
  overview,
  onRemove,
}: {
  overview: InstantlyOverview;
  onRemove: (item: InstantlyConnectionView) => void;
}) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const live = overview.connections.filter((c) => c.remoteState !== "missing");
  const connect = () => {
    setPending(true);
    setError(null);
    startTransition(async () => {
      const result = await connectInstantlyAction();
      setPending(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast({ message: "Connected. Instantly now sends every email event to the CRM." });
    });
  };

  return (
    <section aria-labelledby="connection-title">
      <h2 id="connection-title" className="text-lg font-bold">
        Webhooks
      </h2>
      {!overview.configured ? (
        <p className={EMPTY}>
          Instantly isn&apos;t set up on this server: INSTANTLY_API_KEY isn&apos;t in its variables. Once it is,
          connect the webhooks here.
        </p>
      ) : null}
      {overview.remoteError ? <ErrorLine message={`Instantly's list couldn't be read: ${overview.remoteError}`} /> : null}
      {overview.connections.length === 0 ? (
        <p className={EMPTY}>
          Not connected. Instantly&apos;s events don&apos;t reach the CRM until an admin connects the webhooks.
        </p>
      ) : (
        <ul aria-label="Connected webhooks" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
          {overview.connections.map((c) => (
            <li
              key={c.id}
              data-instantly-connection={c.remoteState}
              className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center"
            >
              <div className="min-w-0 flex-1">
                <p className={c.remoteState === "active" ? "font-semibold" : "font-semibold text-stop"}>
                  {STATE_WORDS[c.remoteState]}
                  {c.disableReason ? ` (${c.disableReason})` : ""}
                </p>
                <p className="text-sm break-all text-copy">
                  Posts to <code className="font-mono text-carbon">{c.targetUrl}</code>
                </p>
                <p className="text-sm text-copy">
                  Every event · connected {formatEasternMoment(c.createdAt)}
                  {c.createdByName ? ` by ${c.createdByName}` : ""}
                </p>
              </div>
              <div>
                <button type="button" onClick={() => onRemove(c)} className={DANGER}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {overview.configured && live.length === 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" onClick={connect} disabled={pending} className={PRIMARY}>
            {pending ? "Connecting…" : "Connect webhooks"}
          </button>
          <p className="min-w-0 text-sm wrap-break-word text-copy">
            {overview.webhookUrl ? (
              <>
                Instantly will post to <code className="font-mono break-all text-carbon">{overview.webhookUrl}</code>{" "}
                with a secret only this server can check.
              </>
            ) : (
              "This server doesn't know its public address: set AUTH_URL first."
            )}
          </p>
        </div>
      ) : null}
      <ErrorLine message={error} />
    </section>
  );
}

/**
 * Unit 2.8: the workspace's campaigns and the reps each is assigned to. A rep
 * sees (and adds leads to) exactly the campaigns assigned to them, shared
 * when two or more reps have it; admins see every campaign.
 */
function Campaigns({
  data,
  configured,
  onEdit,
}: {
  data: CampaignAssignments;
  configured: boolean;
  onEdit: (campaign: CampaignAssignmentView) => void;
}) {
  return (
    <section aria-labelledby="campaigns-title">
      <h2 id="campaigns-title" className="text-lg font-bold">
        Campaigns <span className="font-normal text-copy">({data.campaigns.length})</span>
      </h2>
      <p className="text-sm text-copy">
        A rep can add leads only to the campaigns assigned to them; a campaign with two or more reps is shared. Admins see
        every campaign. A campaign with no reps is for admins only.
      </p>
      {configured && data.error ? <ErrorLine message={`Instantly's campaigns couldn't be read: ${data.error}`} /> : null}
      {data.campaigns.length === 0 ? (
        <p className={EMPTY}>{configured ? "No campaigns in Instantly yet." : "Instantly isn't set up on this server."}</p>
      ) : (
        <ul aria-label="Campaigns" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
          {data.campaigns.map((c) => (
            <li key={c.id} data-instantly-campaign-row={c.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="font-semibold wrap-break-word">{c.name}</p>
                <p className={c.inInstantly ? "text-sm text-copy" : "text-sm font-semibold text-stop"}>
                  {c.inInstantly ? c.statusLabel : "No longer in Instantly"} ·{" "}
                  <code className="font-mono text-xs break-all">{c.id}</code>
                </p>
                <p className="text-sm wrap-break-word" data-campaign-reps>
                  {c.reps.length === 0
                    ? "No reps: admins only"
                    : `${c.reps.length >= 2 ? "Shared: " : "Rep: "}${c.reps.map((r) => r.name).join(", ")}`}
                </p>
                {campaignMailboxesText(c) ? (
                  // Unit 2.9: replies from the CRM go out from the mailbox in the conversation, one of these.
                  <p className="text-sm text-copy break-all" data-campaign-mailboxes>
                    {campaignMailboxesText(c)}
                  </p>
                ) : null}
              </div>
              <div>
                <button type="button" onClick={() => onEdit(c)} className={SECONDARY} aria-label={`Assign reps to ${c.name}`}>
                  Assign reps
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RepsDialog({
  campaign,
  reps,
  onClose,
}: {
  campaign: CampaignAssignmentView;
  reps: { id: string; name: string }[];
  onClose: () => void;
}) {
  const toast = useToast();
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(campaign.reps.map((r) => r.id)));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Reps assigned before but no longer approved reps stay listed so they can be taken off.
  const options = [...reps, ...campaign.reps.filter((r) => !reps.some((o) => o.id === r.id))];
  const title = `Reps for ${campaign.name}`;
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <form
        className="p-5"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          setPending(true);
          setError(null);
          startTransition(async () => {
            const result = await setInstantlyCampaignRepsAction(campaign.id, [...chosen]);
            setPending(false);
            if (!result.ok) {
              setError(result.error);
              return;
            }
            const n = result.data.reps.length;
            toast({ message: n ? `${campaign.name}: ${n === 1 ? "1 rep" : `${n} reps`}.` : `${campaign.name}: admins only.` });
            closeDialogOf(form);
          });
        }}
      >
        <h2 className="text-xl leading-tight font-bold wrap-break-word">{title}</h2>
        <p className="mt-2 text-[0.9375rem] leading-relaxed text-copy">
          Ticked reps see this campaign and can add their leads to it. Two or more makes it shared.
        </p>
        {options.length === 0 ? (
          <p className={EMPTY}>There are no approved reps yet.</p>
        ) : (
          <fieldset className="mt-4">
            <legend className="sr-only">Reps</legend>
            <ul className="max-h-[50dvh] divide-y divide-ruling overflow-y-auto rounded-panel border border-ruling">
              {options.map((r) => (
                <li key={r.id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-wash">
                    <input
                      type="checkbox"
                      checked={chosen.has(r.id)}
                      onChange={(event) => {
                        const on = event.currentTarget.checked;
                        setChosen((current) => {
                          const next = new Set(current);
                          if (on) next.add(r.id);
                          else next.delete(r.id);
                          return next;
                        });
                      }}
                      className="size-4 shrink-0 accent-carbon"
                    />
                    <span className="min-w-0 wrap-break-word">{r.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        )}
        <ErrorLine message={error} />
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
            Cancel
          </button>
          <button type="submit" disabled={pending} className={PRIMARY}>
            {pending ? "Saving…" : "Save reps"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function OtherWebhooks({ overview }: { overview: InstantlyOverview }) {
  return (
    <section aria-labelledby="others-title">
      <h2 id="others-title" className="text-lg font-bold">
        Other webhooks in Instantly <span className="font-normal text-copy">({overview.others.length})</span>
      </h2>
      <p className="text-sm text-copy">Not created by this CRM. Manage them in Instantly if they aren&apos;t needed.</p>
      <ul aria-label="Other webhooks" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
        {overview.others.map((w) => (
          <li key={w.id} className="px-4 py-3 text-[0.9375rem]">
            <p className="font-semibold wrap-break-word">{w.name ?? "Unnamed"}</p>
            <p className="text-sm break-all text-copy">{w.targetUrl ?? "No address"}</p>
            <p className="text-sm text-copy">
              {w.eventType ?? "Unknown event"} · {w.active ? "active" : "disabled"}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Events({ overview }: { overview: InstantlyOverview }) {
  return (
    <section aria-labelledby="events-title">
      <h2 id="events-title" className="text-lg font-bold">
        What each event does
      </h2>
      <p className="text-sm text-copy">Any other event is logged and ignored.</p>
      <ul aria-label="Events" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
        {overview.events.map((e) => (
          <li key={e.type} className="flex flex-col px-4 py-2 text-[0.9375rem] sm:flex-row sm:gap-3">
            <code className="font-mono text-sm break-all sm:w-56 sm:shrink-0">{e.type}</code>
            <span className="text-copy">{e.effect}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const OUTCOME_WORDS: Record<InstantlyDeliveryView["outcome"], string> = {
  processed: "Done",
  ignored: "Ignored",
  refused: "Refused",
  error: "Failed",
};

const REMOVAL_WORDS: Record<string, string> = {
  removed: "Removed from Instantly's campaigns",
  none: "In no Instantly campaign",
  failed: "Couldn't remove from Instantly's campaigns",
};

function Deliveries({ deliveries }: { deliveries: InstantlyDeliveryView[] }) {
  return (
    <section aria-labelledby="deliveries-title">
      <h2 id="deliveries-title" className="text-lg font-bold">
        Latest deliveries
      </h2>
      <p className="text-sm text-copy">Every delivery is logged, refused ones too. The latest 20.</p>
      {deliveries.length === 0 ? (
        <p className={EMPTY}>Nothing has arrived from Instantly yet.</p>
      ) : (
        <ol aria-label="Latest deliveries" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
          {deliveries.map((d) => (
            <li key={d.id} data-instantly-delivery={d.outcome} className="px-4 py-3 text-[0.9375rem]">
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className={d.outcome === "refused" || d.outcome === "error" ? "font-semibold text-stop" : "font-semibold"}>
                  {OUTCOME_WORDS[d.outcome]} ({d.httpStatus})
                </span>
                {d.eventType ? <span className="break-all">{d.eventType}</span> : null}
                {d.leadEmail ? <span className="break-all text-copy">{d.leadEmail}</span> : null}
              </p>
              {d.detail ? <p className="mt-0.5 text-sm wrap-break-word text-copy">{d.detail}</p> : null}
              {d.campaignRemoval ? (
                <p className={d.campaignRemoval === "failed" ? "text-sm font-semibold text-stop" : "text-sm text-copy"}>
                  {REMOVAL_WORDS[d.campaignRemoval] ?? d.campaignRemoval}
                </p>
              ) : null}
              <p className="text-sm text-copy">{formatEasternMoment(d.at)}</p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function RemoveDialog({ item, onClose }: { item: InstantlyConnectionView; onClose: () => void }) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const title = "Remove the Instantly webhook?";
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <div className="p-5">
        <h2 className="text-xl leading-tight font-bold">{title}</h2>
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          Instantly stops sending events to the CRM, and any delivery with this connection&apos;s secret is refused
          from now on. What already arrived stays on the timelines. You can connect again at any time.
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
                const result = await removeInstantlyWebhookAction(item.id);
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                toast({ message: "Removed. Instantly's events no longer reach the CRM." });
                closeDialogOf(button);
              });
            }}
          >
            {pending ? "Removing…" : "Remove webhook"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
