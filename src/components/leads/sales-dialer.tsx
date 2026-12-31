"use client";

import { startTransition, useCallback, useEffect, useId, useState } from "react";
import { addToSalesDialerAction, createDialerCampaignAction, dialerCampaignChoicesAction } from "@/app/actions/sales-dialer";
import type { ActionResult } from "@/lib/lead-types";
import {
  describeDialerAdd,
  describeDialerCreation,
  dialerSkipText,
  NEW_DIALER_CAMPAIGN_NAME_MAX,
  noDialerCampaignsText,
  type DialerAddResult,
  type DialerCampaignChoice,
  type DialerCampaignView,
} from "@/lib/sales-dialer";
import { formatEasternMoment } from "@/lib/time";
import { useLocalChanges } from "@/components/workspace/live";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * "Add to Sales Dialer" on screens (unit 2.16): the campaign picker, the
 * campaigns on the record's and the slide-over's JustCall row, the single
 * add with its toast, and the result panel the bulk bar opens. The server
 * decides who may be added and to which campaign (done rules sales-dialer.md
 * 2 and 3, all-features 2 and 5); the screens just don't offer the button for
 * leads they know it would refuse.
 */

/** Runs "Add to Sales Dialer" from this tab and applies the changed leads at once. */
export function useDialerAdd() {
  const toast = useToast();
  const local = useLocalChanges();
  return useCallback(
    async (leadIds: string[], campaignId: string): Promise<ActionResult<DialerAddResult>> => {
      leadIds.forEach((id) => local.begin(id));
      const result = await addToSalesDialerAction(leadIds, campaignId);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return result;
      }
      result.data.leads.forEach(local.apply);
      return result;
    },
    [local, toast],
  );
}

/**
 * Unit 3.24: runs "New campaign" from this tab (create it in JustCall, then add
 * the leads) and applies the changed leads at once.
 */
export function useDialerCreate() {
  const toast = useToast();
  const local = useLocalChanges();
  return useCallback(
    async (leadIds: string[], name: string): Promise<ActionResult<DialerAddResult>> => {
      leadIds.forEach((id) => local.begin(id));
      const result = await createDialerCampaignAction(leadIds, name);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return result;
      }
      result.data.leads.forEach(local.apply);
      return result;
    },
    [local, toast],
  );
}

/** The picker's value for "New campaign" (JustCall's campaign ids are digits). */
const NEW_CAMPAIGN = "new";

const DIALER_CLASS = "m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

type Choices =
  | { state: "loading" }
  | { state: "ready"; campaigns: DialerCampaignChoice[]; forAdmin: boolean }
  | { state: "error"; message: string };

/**
 * The picker: the Sales Dialer campaigns this person may add to (an admin
 * every active campaign, a rep the ones JustCall assigns to them), read when
 * it opens. `onPick` runs the add; the picker closes when it resolves.
 * With `onCreate` (the bulk bar, unit 3.24) it also offers "New campaign": a
 * name, then "Create campaign and add" creates it in JustCall and adds the
 * leads to it.
 */
export function DialerCampaignPicker({
  what,
  onPick,
  onCreate,
  onClose,
}: {
  /** "1 lead", "4 leads", or the organization's name. */
  what: string;
  onPick: (campaignId: string) => Promise<void>;
  onCreate?: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const id = useId();
  const [choices, setChoices] = useState<Choices>({ state: "loading" });
  const [chosen, setChosen] = useState<string>("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const creating = chosen === NEW_CAMPAIGN;
  const cleanName = newName.replace(/\s+/g, " ").trim();
  const canSubmit = creating ? cleanName.length > 0 && cleanName.length <= NEW_DIALER_CAMPAIGN_NAME_MAX : chosen !== "";

  useEffect(() => {
    let current = true;
    dialerCampaignChoicesAction().then((result) => {
      if (!current) return;
      if (!result.ok) setChoices({ state: "error", message: result.error });
      else if (result.data.error) setChoices({ state: "error", message: `JustCall's campaigns couldn't be read: ${result.data.error}` });
      else setChoices({ state: "ready", campaigns: result.data.campaigns, forAdmin: result.data.forAdmin });
    });
    return () => {
      current = false;
    };
  }, []);

  const title = "Add to Sales Dialer";
  return (
    <Modal label={title} onClose={onClose} className={DIALER_CLASS}>
      <form
        className="p-5"
        data-dialer-picker
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit || busy) return;
          const form = event.currentTarget;
          setBusy(true);
          startTransition(async () => {
            if (creating && onCreate) await onCreate(cleanName);
            else await onPick(chosen);
            setBusy(false);
            closeDialogOf(form);
          });
        }}
      >
        <h2 className="text-xl leading-tight font-bold">{title}</h2>
        <p className="mt-2 text-[0.9375rem] leading-relaxed wrap-break-word text-copy">
          JustCall&apos;s Sales Dialer calls {what} from the campaign you pick. Anything not in JustCall yet is exported first.
          Do-not-call, paused and trashed leads and leads without a phone are never added.
        </p>
        {choices.state === "loading" ? (
          <p className="mt-4 text-[0.9375rem] text-copy" aria-busy="true">
            Loading campaigns…
          </p>
        ) : null}
        {choices.state === "error" ? (
          <p role="alert" className="mt-4 rounded-chip border border-stop bg-stop-wash px-3 py-2 text-[0.9375rem] font-semibold wrap-break-word">
            {choices.message}
          </p>
        ) : null}
        {choices.state === "ready" && choices.campaigns.length === 0 ? (
          <p className="mt-4 rounded-panel border border-dashed border-ruling px-4 py-4 text-[0.9375rem] text-copy" data-dialer-none>
            {noDialerCampaignsText(choices.forAdmin)}
          </p>
        ) : null}
        {choices.state === "ready" && (choices.campaigns.length > 0 || onCreate) ? (
          <fieldset className="mt-4">
            <legend className="text-sm font-semibold text-copy">Campaign</legend>
            <ul className="mt-2 max-h-[50dvh] divide-y divide-ruling overflow-y-auto rounded-panel border border-ruling">
              {onCreate ? (
                <li data-dialer-new-campaign>
                  <label className="flex min-h-12 cursor-pointer items-start gap-3 px-3 py-2 hover:bg-wash">
                    <input
                      type="radio"
                      name={`${id}-dialer-campaign`}
                      value={NEW_CAMPAIGN}
                      checked={creating}
                      onChange={() => setChosen(NEW_CAMPAIGN)}
                      className="mt-1 size-4 shrink-0 accent-carbon"
                    />
                    <span className="min-w-0">
                      <span className="block font-semibold">New campaign</span>
                      <span className="block text-sm wrap-break-word text-copy">
                        JustCall creates it with the name you type, then the CRM adds the selection to it.
                      </span>
                    </span>
                  </label>
                  {creating ? (
                    <div className="px-3 pb-3">
                      <label htmlFor={`${id}-new-campaign-name`} className="block text-sm font-semibold">
                        Campaign name
                      </label>
                      <input
                        id={`${id}-new-campaign-name`}
                        type="text"
                        value={newName}
                        onChange={(event) => setNewName(event.target.value)}
                        maxLength={NEW_DIALER_CAMPAIGN_NAME_MAX}
                        autoComplete="off"
                        autoFocus
                        required
                        data-new-campaign-name
                        className="mt-1 block min-h-10 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-[0.9375rem]"
                      />
                    </div>
                  ) : null}
                </li>
              ) : null}
              {choices.campaigns.map((c) => (
                <li key={c.id}>
                  <label className="flex min-h-12 cursor-pointer items-start gap-3 px-3 py-2 hover:bg-wash">
                    <input
                      type="radio"
                      name={`${id}-dialer-campaign`}
                      value={c.id}
                      checked={chosen === c.id}
                      onChange={() => setChosen(c.id)}
                      className="mt-1 size-4 shrink-0 accent-carbon"
                    />
                    <span className="min-w-0">
                      <span className="block font-semibold wrap-break-word">{c.name}</span>
                      <span className="block text-sm wrap-break-word text-copy">
                        {c.agentNames.length ? `Assigned in JustCall to ${c.agentNames.join(", ")}` : "No agent assigned in JustCall"}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        ) : null}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={(event) => closeDialogOf(event.currentTarget)}
            className="inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit || busy}
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
          >
            {creating ? (busy ? "Creating…" : "Create campaign and add") : busy ? "Adding…" : "Add to campaign"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** The Sales Dialer campaigns the CRM put the lead in, on the JustCall row. */
export function DialerCampaignLines({ campaigns }: { campaigns: DialerCampaignView[] }) {
  if (!campaigns.length) return null;
  return (
    <span className="flex min-w-0 flex-col gap-1" data-dialer-campaigns>
      {campaigns.map((c) => (
        <span key={c.campaignId} data-dialer-campaign={c.campaignId} className="wrap-break-word">
          In Sales Dialer campaign “{c.campaignName}” since {formatEasternMoment(c.addedAt)}
        </span>
      ))}
    </span>
  );
}

/**
 * "Add to Sales Dialer" for one lead (the record and the slide-over): the
 * button, the picker and the toast saying what happened.
 */
export function AddToDialerButton({ leadId, organizationName, onAdded }: { leadId: string; organizationName: string; onAdded?: () => void }) {
  const add = useDialerAdd();
  const toast = useToast();
  const [picking, setPicking] = useState(false);

  const pick = async (campaignId: string) => {
    const result = await add([leadId], campaignId);
    if (!result.ok) return;
    const [item] = result.data.items;
    const where = result.data.campaignName ? `“${result.data.campaignName}”` : "the campaign";
    const first = item?.exported ? `Exported ${organizationName} to JustCall and ` : "";
    if (item?.outcome === "added") toast({ message: first ? `${first}added it to ${where}.` : `Added ${organizationName} to ${where}.` });
    else if (item?.outcome === "already") toast({ message: `${organizationName} is already in ${where}.` });
    else {
      toast({
        message: `${organizationName} wasn't added to ${where}: ${item ? dialerSkipText(item) : "unknown reason"}.`,
        tone: "error",
      });
    }
    if (item && (item.outcome !== "skipped" || item.exported)) onAdded?.();
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setPicking(true)}
        data-add-to-dialer
        className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
      >
        Add to Sales Dialer
      </button>
      {picking ? <DialerCampaignPicker what={organizationName} onPick={pick} onClose={() => setPicking(false)} /> : null}
    </>
  );
}

/**
 * What a bulk "Add to Sales Dialer" did: the counts, how many were exported
 * first, why it stopped early (if it did) and each lead that wasn't added,
 * with the reason (done rule 6). Wraps on phones.
 */
export function DialerAddPanel({ result, onClose }: { result: DialerAddResult; onClose: () => void }) {
  const skipped = result.items.filter((i) => i.outcome === "skipped");
  // Unit 3.24: "New campaign" says what happened to the campaign above the usual counts.
  const created = result.creation ? describeDialerCreation(result.creation, result.forAdmin ?? false) : "";
  return (
    <section aria-label="Add to Sales Dialer result" data-dialer-result className="mt-3 rounded-panel border border-ruling bg-sheet p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 font-semibold wrap-break-word" role="status">
          {describeDialerAdd(result)}
        </p>
        <button
          type="button"
          onClick={onClose}
          className="min-h-10 shrink-0 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
        >
          Close
        </button>
      </div>
      {created ? (
        <p className="mt-1 text-sm wrap-break-word" data-dialer-created={result.campaignId}>
          {created}
        </p>
      ) : null}
      {result.exported ? (
        <p className="mt-1 text-sm text-copy" data-dialer-exported={result.exported}>
          {result.exported === 1 ? "1 lead wasn't in JustCall and was exported first." : `${result.exported} leads weren't in JustCall and were exported first.`}
        </p>
      ) : null}
      {result.stopped ? <p className="mt-2 text-sm font-semibold wrap-break-word text-stop">{result.stopped}</p> : null}
      {skipped.length ? (
        <ul className="mt-3 divide-y divide-ruling border-y border-ruling text-[0.9375rem]">
          {skipped.map((item) => (
            <li key={item.leadId} className="py-2" data-dialer-skipped={item.reason ?? undefined}>
              <span className="font-semibold wrap-break-word">{item.organizationName ?? "A lead you can't see"}</span>
              <span className="block text-sm wrap-break-word text-copy">{dialerSkipText(item)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-2 text-sm text-copy">
        Do-not-call leads, leads paused because their phone matches one, leads in Trash and leads without a phone are never
        added to the Sales Dialer.
      </p>
    </section>
  );
}
