"use client";

import Link from "next/link";
import { startTransition, useId, useState } from "react";
import { importDialerCampaignAction } from "@/app/actions/campaign-import";
import {
  campaignImportSkipText,
  describeCampaignImport,
  type CampaignImportItem,
  type CampaignImportResult,
} from "@/lib/campaign-import";
import { formatPhone } from "@/lib/phone";
import { noDialerCampaignsText, type DialerCampaignChoices } from "@/lib/sales-dialer";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → JustCall, "Import a Sales Dialer campaign" (unit 2.17; done rule
 * campaign-import.md 1): an admin picks one of JustCall's active Sales Dialer
 * campaigns and imports its contacts as leads; the result panel (the pattern
 * of Export's and Add to Sales Dialer's) says what was created, what was
 * already here and what was skipped and why, and how many calls left Review.
 * The server checks admin rights; this only shows the form.
 *
 * One column on every screen size, lists wrapping, so nothing scrolls sideways on a phone.
 */

const PRIMARY =
  "inline-flex min-h-11 items-center justify-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

export function CampaignImport({ choices }: { choices: DialerCampaignChoices }) {
  const id = useId();
  const toast = useToast();
  const [campaignId, setCampaignId] = useState(choices.campaigns[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CampaignImportResult | null>(null);
  const chosen = choices.campaigns.find((c) => c.id === campaignId) ?? null;

  const run = (startPage: number, which: string) => {
    if (!which) return;
    setBusy(true);
    startTransition(async () => {
      const answer = await importDialerCampaignAction(which, startPage);
      setBusy(false);
      if (!answer.ok) {
        toast({ message: answer.error, tone: "error" });
        return;
      }
      setResult(answer.data);
    });
  };

  return (
    <section aria-labelledby={`${id}-title`} className="rounded-panel bg-sheet px-4 py-4 sm:px-5">
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Import a Sales Dialer campaign
      </h2>
      <p className="mt-1 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
        Brings the contacts of a campaign loaded in JustCall into the CRM. Each number the CRM doesn&apos;t have becomes a New
        lead, recorded as in the campaign. A number already here is left as it is and only recorded as in the campaign. A
        do-not-call number makes no lead, and the CRM takes it out of the campaign. Calls on Review to numbers that now have a
        lead are attached to it.
      </p>
      <p className="mt-2 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
        Running the import again adds only what&apos;s new. A large campaign can take a few minutes.
      </p>

      {choices.error ? (
        <p role="alert" className="mt-3 text-[0.9375rem] font-semibold wrap-break-word text-stop">
          JustCall&apos;s campaigns couldn&apos;t be read: {choices.error}
        </p>
      ) : choices.campaigns.length === 0 ? (
        <p className="mt-3 text-[0.9375rem] font-semibold" data-campaign-import-empty>
          {noDialerCampaignsText(true)}
        </p>
      ) : (
        <form
          className="mt-4 flex max-w-160 flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setResult(null);
            run(0, campaignId);
          }}
        >
          <div className="min-w-0">
            <label htmlFor={`${id}-campaign`} className="text-sm font-semibold">
              Campaign
            </label>
            <select
              id={`${id}-campaign`}
              value={campaignId}
              onChange={(event) => {
                setCampaignId(event.target.value);
                setResult(null);
              }}
              disabled={busy}
              className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
              data-campaign-import-select
            >
              {choices.campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {chosen ? (
              <p className="mt-1 text-sm wrap-break-word text-copy">
                {chosen.agentNames.length
                  ? `JustCall assigns it to ${chosen.agentNames.join(", ")}.`
                  : "JustCall assigns it to no agent."}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className={PRIMARY} disabled={busy || !campaignId} data-campaign-import-run>
              {busy ? "Importing…" : "Import contacts"}
            </button>
            {busy ? (
              <span className="text-sm text-copy" role="status">
                Reading the campaign from JustCall. Keep this page open.
              </span>
            ) : null}
          </div>
        </form>
      )}

      {result ? (
        <ImportPanel
          result={result}
          busy={busy}
          onContinue={() => result.nextPage !== null && run(result.nextPage, result.campaignId)}
          onClose={() => setResult(null)}
        />
      ) : null}
    </section>
  );
}

function ImportPanel({
  result,
  busy,
  onContinue,
  onClose,
}: {
  result: CampaignImportResult;
  busy: boolean;
  onContinue: () => void;
  onClose: () => void;
}) {
  const of = (outcome: CampaignImportItem["outcome"]) => result.items.filter((i) => i.outcome === outcome);
  const skipped = of("skipped");
  const already = of("already");
  const created = of("created");
  return (
    <section
      aria-label="Import result"
      data-campaign-import-result
      className="mt-4 rounded-panel border border-ruling bg-sheet p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm text-copy wrap-break-word">“{result.campaignName}”</p>
          <p className="font-semibold wrap-break-word" role="status" data-campaign-import-summary>
            {describeCampaignImport(result)}
          </p>
        </div>
        <button type="button" onClick={onClose} className={`${SECONDARY} shrink-0`}>
          Close
        </button>
      </div>
      {result.created ? <p className="mt-1 text-sm wrap-break-word text-copy">{result.assignNote}</p> : null}
      {result.callsAttached ? (
        <p className="mt-1 text-sm font-semibold wrap-break-word" data-campaign-import-calls={result.callsAttached}>
          {result.callsAttached === 1
            ? "1 call on Review now matches a lead: it was attached to it and left Review."
            : `${result.callsAttached} calls on Review now match a lead: each was attached to it and left Review.`}
          {result.callsMore ? " More are waiting; run the import again to attach them." : ""}
        </p>
      ) : null}
      {result.stopped ? (
        <div className="mt-2">
          <p className="text-sm font-semibold wrap-break-word text-stop" data-campaign-import-stopped>
            {result.stopped}
          </p>
          {result.nextPage !== null ? (
            <button type="button" className={`${SECONDARY} mt-2`} disabled={busy} onClick={onContinue} data-campaign-import-continue>
              {busy ? "Importing…" : "Continue the import"}
            </button>
          ) : null}
        </div>
      ) : null}
      {result.batchId && result.created ? (
        <p className="mt-2 text-sm">
          <Link href={`/organizations?batch=${result.batchId}`} className="font-semibold underline underline-offset-2">
            View imported
          </Link>
        </p>
      ) : null}

      <Outcome title="Skipped" total={result.skipped} items={skipped} open data="skipped" describe={campaignImportSkipText} />
      <Outcome title="Already here" total={result.already} items={already} data="already" describe={(i) => i.note ?? ""} />
      <Outcome title="Created" total={result.created} items={created} data="created" describe={() => "New lead"} />
    </section>
  );
}

function Outcome({
  title,
  total,
  items,
  open = false,
  data,
  describe,
}: {
  title: string;
  total: number;
  items: CampaignImportItem[];
  open?: boolean;
  data: string;
  describe: (item: CampaignImportItem) => string;
}) {
  if (!total) return null;
  return (
    <details open={open} className="mt-3 border-t border-ruling pt-2" data-campaign-import-list={data}>
      <summary className="min-h-10 cursor-pointer py-2 text-[0.9375rem] font-semibold">
        {title} ({total})
      </summary>
      <ul className="divide-y divide-ruling text-[0.9375rem]">
        {items.map((item, index) => (
          <li key={`${item.phone ?? "none"}-${index}`} className="py-2" data-campaign-import-item={item.outcome}>
            {item.organizationId ? (
              <Link
                href={`/organizations/${item.organizationId}`}
                className="font-semibold wrap-break-word underline underline-offset-2"
              >
                {item.name}
              </Link>
            ) : (
              <span className="font-semibold wrap-break-word">{item.name}</span>
            )}
            {item.phone ? <span className="ml-2 text-sm text-copy">{formatPhone(item.phone)}</span> : null}
            <span className="block text-sm wrap-break-word text-copy">{describe(item)}</span>
          </li>
        ))}
      </ul>
      {total > items.length ? (
        <p className="py-2 text-sm text-copy">
          {total - items.length} more not listed here.
        </p>
      ) : null}
    </details>
  );
}
