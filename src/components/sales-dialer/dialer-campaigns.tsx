"use client";

import Link from "next/link";
import {
  dialerCampaignHref,
  dialerPhoneLabel,
  dialerRemovedLabel,
  removedSummary,
  totalRemoved,
  type DialerCampaignDetail,
  type DialerCampaignLead,
  type DialerCampaignList,
} from "@/lib/sales-dialer-page";
import { formatEasternMoment } from "@/lib/time";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * The Sales Dialer page's screens (unit 2.18; done rules
 * docs/done/sales-dialer-page.md 1–3): the campaigns the CRM knows about and
 * one campaign's leads. Read only: nothing here adds, removes, calls or
 * changes anything (Add to Sales Dialer and removals stay on the record, the
 * slide-over, the bulk bar and Settings → JustCall). A lead row opens the
 * lead in the slide-over (`openLead`, full screen on a phone) and links to
 * the full record, as the other lists do. Numbers are plain text.
 *
 * A table on wider screens; on phones each row is a card, so nothing scrolls
 * sideways (all-features.md 3).
 */

const cell = "border-b border-ruling px-2 py-2.5 align-top max-md:border-0 max-md:p-0";
const rowClass =
  "bg-sheet hover:bg-pad max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1 max-md:rounded-panel max-md:p-3";

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

// --- The list ------------------------------------------------------------------------

export function DialerCampaignListView({ list }: { list: DialerCampaignList }) {
  if (list.campaigns.length === 0) {
    return (
      <div className="mt-6 rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
        <p className="text-base font-semibold">
          {list.forAdmin ? "No leads are in a Sales Dialer campaign yet" : "None of your leads are in a Sales Dialer campaign yet"}
        </p>
        <p className="mx-auto mt-1 max-w-[60ch] text-sm text-copy">
          {list.forAdmin
            ? "Use Add to Sales Dialer on a record, the slide-over, or the bulk bar on Organizations and Interested leads, or import a campaign's contacts in Settings, JustCall. The campaigns show here once a lead is in one."
            : "Use Add to Sales Dialer on a record, the slide-over, or the bulk bar on Organizations and Interested leads. The campaigns show here once one of your leads is in one."}
        </p>
      </div>
    );
  }

  return (
    <div className="mt-5">
      <p className="text-sm text-copy" aria-live="polite">
        {plural(list.campaigns.length, "campaign", "campaigns")}, the most recently added to first.
      </p>
      <table className="mt-3 w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block" data-dialer-campaigns>
        <caption className="sr-only">Sales Dialer campaigns</caption>
        <thead className="max-md:hidden">
          <tr className="text-left text-sm text-copy">
            {["Campaign", "In it now", "Removed", "Last added (ET)"].map((label) => (
              <th key={label} scope="col" className="border-b border-ruling px-2 py-2 font-normal first:pl-3">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="max-md:flex max-md:flex-col max-md:gap-2">
          {list.campaigns.map((c) => (
            <tr key={c.id} data-dialer-campaign={c.id} className={rowClass}>
              <td className={`${cell} pl-3 max-md:col-span-2`} data-cell="campaign">
                <Link href={dialerCampaignHref(c.id)} prefetch={false} className="font-semibold break-words underline-offset-2 hover:underline">
                  {c.name}
                </Link>
              </td>
              <td className={`${cell} max-md:text-sm md:whitespace-nowrap`} data-cell="in-now">
                <span className="text-copy md:hidden">In it now </span>
                {plural(c.inNow, "lead", "leads")}
              </td>
              <td className={`${cell} max-md:text-right max-md:text-sm`} data-cell="removed">
                <span className="text-copy md:hidden">Removed </span>
                {removedSummary(c.removed)}
              </td>
              <td className={`${cell} max-md:col-span-2 max-md:text-sm max-md:text-copy md:whitespace-nowrap`} data-cell="last-added">
                <span className="md:hidden">Last added </span>
                {c.lastAddedAt ? formatEasternMoment(c.lastAddedAt) : "No lead added yet"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- One campaign --------------------------------------------------------------------

export function BackToCampaigns() {
  return (
    <Link
      href={dialerCampaignHref(null)}
      prefetch={false}
      className="mb-3 inline-flex min-h-10 items-center text-sm font-semibold underline-offset-2 hover:underline"
    >
      All Sales Dialer campaigns
    </Link>
  );
}

export function DialerCampaignView({ detail }: { detail: DialerCampaignDetail }) {
  const { campaign, inNow, removed } = detail;
  const removedTotal = totalRemoved(campaign.removed);
  return (
    <div className="mt-5" data-dialer-campaign-view={campaign.id}>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-[0.9375rem] sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt className="text-copy">In it now</dt>
        <dd data-count="in-now">{plural(campaign.inNow, "lead", "leads")}</dd>
        <dt className="text-copy">Removed</dt>
        <dd data-count="removed">{removedSummary(campaign.removed)}</dd>
        <dt className="text-copy">Last added</dt>
        <dd>{campaign.lastAddedAt ? formatEasternMoment(campaign.lastAddedAt) : "No lead added yet"}</dd>
      </dl>

      <section aria-labelledby="dialer-in-now" className="mt-6">
        <h2 id="dialer-in-now" className="text-lg font-bold">
          In the campaign now
        </h2>
        {inNow.length === 0 ? (
          <p className="mt-2 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-6 text-sm text-copy">
            {campaign.lastAddedAt
              ? "No lead is in this campaign now. Leads come back here when someone adds them again with Add to Sales Dialer."
              : "No lead is in this campaign yet. It was created from the CRM; leads show here once someone adds them with Add to Sales Dialer."}
          </p>
        ) : (
          <>
            {campaign.inNow > inNow.length ? (
              <p className="mt-1 text-sm text-copy">
                Showing the {inNow.length.toLocaleString("en-US")} most recently added of {campaign.inNow.toLocaleString("en-US")}.
              </p>
            ) : null}
            <LeadTable leads={inNow} removed={false} caption="Leads in the campaign now, most recently added first" />
          </>
        )}
      </section>

      {removedTotal > 0 ? (
        <section aria-labelledby="dialer-removed" className="mt-8">
          <h2 id="dialer-removed" className="text-lg font-bold">
            Removed
          </h2>
          <p className="mt-1 text-sm text-copy">
            Taken out of the campaign by the CRM when the lead was marked do not call, paused or moved to Trash.
            {removedTotal > removed.length
              ? ` Showing the ${removed.length.toLocaleString("en-US")} most recent of ${removedTotal.toLocaleString("en-US")}.`
              : ""}
          </p>
          <LeadTable leads={removed} removed caption="Leads removed from the campaign, most recent first" />
        </section>
      ) : null}
    </div>
  );
}

function LeadTable({ leads, removed, caption }: { leads: DialerCampaignLead[]; removed: boolean; caption: string }) {
  const labels = ["Organization", "Phone", ...(removed ? ["Removed"] : []), "Added", "Status", "Last call"];
  return (
    <table
      className="mt-3 w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block"
      data-dialer-leads={removed ? "removed" : "in-now"}
    >
      <caption className="sr-only">{caption}</caption>
      <thead className="max-md:hidden">
        <tr className="text-left text-sm text-copy">
          {labels.map((label) => (
            <th key={label} scope="col" className="border-b border-ruling px-2 py-2 font-normal first:pl-3">
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="max-md:flex max-md:flex-col max-md:gap-2">
        {leads.map((lead) => (
          <LeadRow key={lead.leadId} lead={lead} removed={removed} />
        ))}
      </tbody>
    </table>
  );
}

function LeadRow({ lead, removed }: { lead: DialerCampaignLead; removed: boolean }) {
  const { openLead } = useWorkspace();
  return (
    <tr data-dialer-lead={lead.leadId} className={rowClass}>
      <td className={`${cell} pl-3 max-md:col-span-2`} data-cell="organization">
        {lead.inTrash ? (
          <span className="font-semibold break-words">{lead.organizationName}</span>
        ) : (
          <button
            type="button"
            onClick={() => openLead(lead.leadId)}
            className="text-left font-semibold break-words underline-offset-2 hover:underline"
          >
            {lead.organizationName}
          </button>
        )}
        <p className="text-sm text-copy">
          {lead.personName ?? "No contact name"}
          {lead.doNotCall ? (
            <span className="ml-2 align-middle">
              <DoNotCallMark />
            </span>
          ) : null}
          {lead.inTrash ? <span className="ml-2 align-middle font-semibold">In Trash</span> : null}
        </p>
        {lead.inTrash ? null : (
          <Link
            href={`/organizations/${lead.organizationId}`}
            prefetch={false}
            aria-label={`Full record of ${lead.organizationName}`}
            className="mt-0.5 inline-flex min-h-8 items-center text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
          >
            Full record
          </Link>
        )}
      </td>
      {/* Plain text: dialing happens in JustCall (done rule 2). */}
      <td className={`${cell} max-md:text-sm tabular-nums`} data-cell="phone">
        {lead.phones.map((p) => (
          <span key={p} className="block whitespace-nowrap">
            {dialerPhoneLabel(p)}
          </span>
        ))}
      </td>
      {removed ? (
        <td className={`${cell} max-md:text-right max-md:text-sm`} data-cell="removed">
          <span className="block font-semibold">{dialerRemovedLabel(lead.removedReason)}</span>
          {lead.removedAt ? <span className="block text-copy">{formatEasternMoment(lead.removedAt)}</span> : null}
        </td>
      ) : null}
      <td className={`${cell} max-md:col-span-2 max-md:text-sm`} data-cell="added">
        <span className="text-copy md:hidden">Added </span>
        {lead.addedBy ? `by ${lead.addedBy}, ` : ""}
        {formatEasternMoment(lead.addedAt)}
      </td>
      <td className={`${cell} max-md:text-sm md:whitespace-nowrap`} data-cell="status">
        <StatusTag status={lead.status} />
      </td>
      <td className={`${cell} max-md:text-right max-md:text-sm`} data-cell="last-call">
        {lead.lastCall ? (
          <>
            <span className="block break-words">{lead.lastCall.outcome}</span>
            <span className="block text-copy">{formatEasternMoment(lead.lastCall.at)}</span>
          </>
        ) : (
          <span className="text-copy">No calls yet</span>
        )}
      </td>
    </tr>
  );
}
