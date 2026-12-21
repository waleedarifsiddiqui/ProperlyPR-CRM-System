"use client";

import { startTransition, useCallback, useEffect, useId, useState } from "react";
import { addToInstantlyCampaignAction, instantlyCampaignChoicesAction } from "@/app/actions/instantly";
import {
  describeInstantlyAdd,
  instantlySkipText,
  noCampaignsText,
  type CampaignChoice,
  type InstantlyAddResult,
} from "@/lib/instantly-campaigns";
import type { ActionResult, LeadDetail } from "@/lib/lead-types";
import { formatEasternMoment } from "@/lib/time";
import { RemovalStatusLine, useRefreshOnRemoval } from "@/components/leads/outreach-removal";
import { useLocalChanges } from "@/components/workspace/live";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * "Add to Instantly campaign" on screens (unit 2.8): the record's and the
 * slide-over's Instantly row ("In Instantly campaign X since …" and the
 * button), the campaign picker, and the result panel the bulk bar opens.
 * The server decides who may be added: it refuses do-not-call, paused,
 * do-not-email and Email-allowed-No leads and unsubscribed addresses whatever
 * these show (done rules all-features 2 and 5, instantly 1 and 4); the
 * screens just don't offer the button for the ones they know about.
 */

/** Runs "Add to Instantly campaign" from this tab and applies the added leads at once. */
export function useInstantlyAdd() {
  const toast = useToast();
  const local = useLocalChanges();
  return useCallback(
    async (leadIds: string[], campaignId: string): Promise<ActionResult<InstantlyAddResult>> => {
      leadIds.forEach((id) => local.begin(id));
      const result = await addToInstantlyCampaignAction(leadIds, campaignId);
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

const DIALOG_CLASS =
  "m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

type Choices =
  | { state: "loading" }
  | { state: "ready"; campaigns: CampaignChoice[]; forAdmin: boolean }
  | { state: "error"; message: string };

/**
 * The campaign picker: the campaigns this person may add to (admins every
 * campaign, a rep those assigned to them, shared ones marked), loaded when it
 * opens. `onPick` runs the add; the picker closes when it resolves.
 */
export function CampaignPicker({
  what,
  onPick,
  onClose,
}: {
  /** "1 lead", "4 leads", or the organization's name. */
  what: string;
  onPick: (campaignId: string) => Promise<void>;
  onClose: () => void;
}) {
  const id = useId();
  const [choices, setChoices] = useState<Choices>({ state: "loading" });
  const [chosen, setChosen] = useState<string>("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    instantlyCampaignChoicesAction().then((result) => {
      if (!current) return;
      if (!result.ok) setChoices({ state: "error", message: result.error });
      else if (result.data.error) setChoices({ state: "error", message: `Instantly's campaigns couldn't be read: ${result.data.error}` });
      else setChoices({ state: "ready", campaigns: result.data.campaigns, forAdmin: result.data.forAdmin });
    });
    return () => {
      current = false;
    };
  }, []);

  const title = "Add to Instantly campaign";
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <form
        className="p-5"
        data-campaign-picker
        onSubmit={(event) => {
          event.preventDefault();
          if (!chosen || busy) return;
          const form = event.currentTarget;
          setBusy(true);
          startTransition(async () => {
            await onPick(chosen);
            setBusy(false);
            closeDialogOf(form);
          });
        }}
      >
        <h2 className="text-xl leading-tight font-bold">{title}</h2>
        <p className="mt-2 text-[0.9375rem] leading-relaxed wrap-break-word text-copy">
          Instantly sends the campaign&apos;s emails to {what}. Do-not-call, paused and do-not-email leads, leads whose
          Email allowed is No and addresses that unsubscribed are never added.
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
          <p className="mt-4 rounded-panel border border-dashed border-ruling px-4 py-4 text-[0.9375rem] text-copy">
            {noCampaignsText(choices.forAdmin)}
          </p>
        ) : null}
        {choices.state === "ready" && choices.campaigns.length > 0 ? (
          <fieldset className="mt-4">
            <legend className="text-sm font-semibold text-copy">Campaign</legend>
            <ul className="mt-2 max-h-[50dvh] divide-y divide-ruling overflow-y-auto rounded-panel border border-ruling">
              {choices.campaigns.map((c) => (
                <li key={c.id}>
                  <label className="flex min-h-12 cursor-pointer items-start gap-3 px-3 py-2 hover:bg-wash">
                    <input
                      type="radio"
                      name={`${id}-campaign`}
                      value={c.id}
                      checked={chosen === c.id}
                      onChange={() => setChosen(c.id)}
                      className="mt-1 size-4 shrink-0 accent-carbon"
                    />
                    <span className="min-w-0">
                      <span className="block font-semibold wrap-break-word">{c.name}</span>
                      <span className="block text-sm wrap-break-word text-copy">
                        {c.statusLabel}
                        {c.shared ? ` · Shared: ${c.assignedNames.join(", ")}` : c.assignedNames.length ? ` · ${c.assignedNames[0]}` : " · No reps assigned"}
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
            disabled={!chosen || busy}
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
          >
            {busy ? "Adding…" : "Add to campaign"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

type RowLead = Pick<
  LeadDetail,
  "id" | "organizationName" | "workingEmail" | "emailAllowed" | "doNotEmail" | "outreachBlock" | "canEdit" | "instantlyCampaigns"
> &
  Partial<Pick<LeadDetail, "outreachRemovals" | "canRetryRemovals">>;

/** Why the record offers no "Add to Instantly campaign" for this lead, or null. The server checks again. */
export function campaignBlockText(lead: Omit<RowLead, "id" | "organizationName" | "canEdit" | "instantlyCampaigns">): string | null {
  if (lead.outreachBlock === "do_not_call") return "Do not call: the CRM won't add it to a campaign.";
  if (lead.outreachBlock === "dnc_phone_review") return "Outreach paused: it can't be added to a campaign until the Review item is resolved.";
  if (lead.doNotEmail) return "Do not email: the CRM won't add it to a campaign.";
  if (lead.emailAllowed === "no") return "Email allowed is No: the CRM won't add it to a campaign.";
  if (!lead.workingEmail?.trim()) return "Add a working email to add it to a campaign.";
  return null;
}

/**
 * Shown under the campaign lines of a lead that must leave its campaigns (do
 * not call, paused, do not email, Email allowed No) when no removal is queued
 * or done for it: one blocked before the CRM took leads out by itself (unit
 * 2.12). An admin queues those with the back-fill on Settings.
 */
const STILL_IN_CAMPAIGN_TEXT =
  "Instantly may still be emailing it: it isn't queued for removal. An admin can queue it on Settings → Leaving outreach, or remove it from the campaign in Instantly.";

/** Whether the lead must leave its Instantly campaigns (unit 2.12's rule; the server's is the one that counts). */
function mustLeaveCampaigns(lead: Pick<RowLead, "outreachBlock" | "doNotEmail" | "emailAllowed">): boolean {
  return lead.outreachBlock !== null || lead.doNotEmail || lead.emailAllowed === "no";
}

/**
 * The Instantly row's value on the record and the slide-over: each campaign
 * the CRM put the lead in ("In Instantly campaign “X” since Dec 20, 2026,
 * 3:10 PM ET"), or "In no Instantly campaign", and the Add button for leads
 * the person may work that may be emailed.
 */
export function InstantlyCampaignValue({ lead, onAdded }: { lead: RowLead; onAdded?: () => void }) {
  const add = useInstantlyAdd();
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const hint = campaignBlockText(lead);
  const canAdd = !hint && lead.canEdit;
  useRefreshOnRemoval(lead.id);
  const stored = lead.outreachRemovals?.instantly ?? null;
  // A done removal speaks only while the lead is in no campaign the CRM knows of (added again since).
  const removal = stored && (stored.status !== "done" || !lead.instantlyCampaigns.length) ? stored : null;
  const stillIn = mustLeaveCampaigns(lead) && lead.instantlyCampaigns.length > 0 && !removal;

  const pick = async (campaignId: string) => {
    const result = await add([lead.id], campaignId);
    if (!result.ok) return;
    const [item] = result.data.items;
    const where = result.data.campaignName ? `“${result.data.campaignName}”` : "the campaign";
    if (item?.outcome === "added") toast({ message: `Added ${lead.organizationName} to ${where}.` });
    else if (item?.outcome === "already") toast({ message: `${lead.organizationName} is already in ${where}.` });
    else toast({ message: `${lead.organizationName} wasn't added: ${item ? instantlySkipText(item) : "unknown reason"}.`, tone: "error" });
    if (item && item.outcome !== "skipped") onAdded?.();
  };

  return (
    <span className="flex flex-col gap-2" data-instantly-row>
      <span className="flex flex-wrap items-center justify-between gap-2">
        {lead.instantlyCampaigns.length ? (
          <span className="flex min-w-0 flex-col gap-1">
            {lead.instantlyCampaigns.map((c) => (
              <span key={c.campaignId} data-instantly-campaign={c.campaignId} className="wrap-break-word">
                In Instantly campaign “{c.campaignName}” since {formatEasternMoment(c.addedAt)}
              </span>
            ))}
          </span>
        ) : (
          <span className="text-copy">In no Instantly campaign</span>
        )}
        {canAdd ? (
          <button
            type="button"
            onClick={() => setPicking(true)}
            className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
          >
            Add to Instantly campaign
          </button>
        ) : null}
      </span>
      <RemovalStatusLine removal={removal} place="Instantly" canRetry={Boolean(lead.canRetryRemovals)} onRetried={onAdded} />
      {hint ? <span className="text-sm text-copy">{hint}</span> : null}
      {stillIn ? (
        <span className="text-sm font-semibold wrap-break-word text-stop" data-instantly-still-in>
          {STILL_IN_CAMPAIGN_TEXT}
        </span>
      ) : null}
      {picking ? <CampaignPicker what={lead.organizationName} onPick={pick} onClose={() => setPicking(false)} /> : null}
    </span>
  );
}

/**
 * What a bulk "Add to Instantly campaign" did: the counts, why it stopped
 * early (if it did) and each lead that wasn't added, with the reason. Wraps
 * on phones.
 */
export function InstantlyAddPanel({ result, onClose }: { result: InstantlyAddResult; onClose: () => void }) {
  const skipped = result.items.filter((i) => i.outcome === "skipped");
  return (
    <section aria-label="Add to Instantly campaign result" data-instantly-result className="mt-3 rounded-panel border border-ruling bg-sheet p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 font-semibold wrap-break-word" role="status">
          {describeInstantlyAdd(result)}
        </p>
        <button
          type="button"
          onClick={onClose}
          className="min-h-10 shrink-0 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
        >
          Close
        </button>
      </div>
      {result.stopped ? <p className="mt-2 text-sm font-semibold wrap-break-word text-stop">{result.stopped}</p> : null}
      {skipped.length ? (
        <ul className="mt-3 divide-y divide-ruling border-y border-ruling text-[0.9375rem]">
          {skipped.map((item) => (
            <li key={item.leadId} className="py-2" data-instantly-skipped={item.reason ?? undefined}>
              <span className="font-semibold wrap-break-word">{item.organizationName ?? "A lead you can't see"}</span>
              <span className="block text-sm wrap-break-word text-copy">{instantlySkipText(item)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-2 text-sm text-copy">
        Do-not-call, paused and do-not-email leads, leads whose Email allowed is No and addresses that unsubscribed are never
        added to a campaign.
      </p>
    </section>
  );
}
