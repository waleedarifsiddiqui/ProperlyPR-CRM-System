"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useSyncExternalStore, useTransition } from "react";
import type { TeamMember } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import {
  checkInsText,
  CONTACT_LABELS,
  daysAgoText,
  formatEasternDayWithYear,
  NURTURE_MAX,
  NURTURE_PAGE_SIZE,
  NURTURE_UNASSIGNED,
  nurtureHref,
  type NurtureList,
  type NurtureRow,
} from "@/lib/nurture";
import { overdueFor } from "@/lib/task-summary";
import { formatEastern } from "@/lib/tasks";
import { CallButton } from "@/components/leads/click-to-call";
import { FilterMenu } from "@/components/leads/filter-bar";
import { StateTag } from "@/components/leads/obligation-parts";
import { OverdueChip } from "@/components/leads/lead-tasks";
import { PausedStepChip } from "@/components/leads/follow-up-paused";
import { DoNotCallMark } from "@/components/leads/status";
import { EasternDueTime, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * The Nurture page's list (unit 3.7d; done rules nurture.md 1–3): every lead
 * in Nurture the person may see, soonest check-in first. Each row: the
 * organization (opens the lead's slide-over, which fills the screen on a
 * phone, as on the Interested leads list and the Sales inbox) and "Full
 * record", the person, the owner, the last contact, the next check-in (ET,
 * with the lead's time under it; overdue in red with the Overdue chip, as
 * Today shows overdue steps) and how many check-ins are done. Admins filter
 * by owner. Nothing here changes a lead: check-ins are done, and statuses
 * changed, on the lead.
 *
 * Wide screens: a table. Phones: each row a card with labelled lines, so
 * nothing scrolls sideways.
 *
 * "Overdue" and "days ago" are worked out against the server's time while
 * hydrating, then the browser's 15-second clock, as on Today and Emails due.
 */
export function NurtureLeads({ data, team }: { data: NurtureList; team: TeamMember[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const hydrated = useHydrated();
  const clock = useNow();
  const now = useMemo(() => new Date(clock ?? data.now), [clock, data.now]);
  const everyone = data.scope === "everyone";
  const overdue = data.rows.filter((r) => r.nextCheckIn && !r.nextCheckIn.pausedBy && new Date(r.nextCheckIn.dueAt).getTime() < now.getTime()).length;
  // Run 4, R10: the rows in the order shown, for the slide-over's Previous and Next.
  useRegisterLeadSequence(data.rows.map((r) => r.lead.id));
  const ownerOptions = [{ value: NURTURE_UNASSIGNED, label: "Unassigned" }, ...team.map((t) => ({ value: t.id, label: t.name }))];
  const setOwner = (owner: string | null) => startTransition(() => router.replace(nurtureHref({ owner }), { scroll: false }));

  return (
    <div className="mt-4" data-nurture={data.scope} data-tour="nurture-list">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-sm text-copy" aria-live="polite" data-nurture-summary>
          {data.total === 0
            ? data.owner
              ? `No leads in Nurture for ${data.owner.name}.`
              : "No leads in Nurture."
            : `${data.total} ${data.total === 1 ? "lead" : "leads"} in Nurture${data.owner ? ` for ${data.owner.name}` : ""}${
                overdue
                  ? data.total > data.rows.length
                    ? `, ${overdue} of the ${data.rows.length} listed with the check-in overdue`
                    : `, ${overdue} with the check-in overdue`
                  : ""
              }.`}
        </p>
        {everyone ? (
          <div className="flex flex-wrap items-center gap-2">
            <FilterMenu
              label="Owner"
              summary={data.owner?.name ?? null}
              options={ownerOptions}
              selected={data.owner ? [data.owner.id] : []}
              onChange={(values) => setOwner(values[0] ?? null)}
              single
            />
            {data.owner ? (
              <button
                type="button"
                onClick={() => setOwner(null)}
                className="min-h-10 rounded-chip px-2 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
              >
                Clear filter
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={`mt-3 transition-opacity ${pending ? "opacity-60" : ""}`} aria-busy={pending}>
        {data.rows.length === 0 ? (
          <EmptyState filtered={Boolean(data.owner)} onClear={() => setOwner(null)} />
        ) : (
          <table className="w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block" data-nurture-list>
            <caption className="sr-only">Leads in Nurture, soonest check-in first</caption>
            <thead className="max-md:hidden">
              <tr className="text-left text-sm text-copy">
                <th scope="col" className="border-b border-ruling px-2 py-2 pl-3 font-normal">
                  Organization
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-2 font-normal">
                  Owner
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-2 font-normal">
                  Last contact
                </th>
                <th scope="col" aria-sort="ascending" className="border-b border-ruling px-2 py-2 font-normal">
                  Next check-in
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-2 pr-3 font-normal">
                  Check-ins done
                </th>
              </tr>
            </thead>
            <tbody className="max-md:flex max-md:flex-col max-md:gap-2">
              {data.rows.map((row) => (
                <NurtureLeadRow key={row.lead.id} row={row} now={now} hydrated={hydrated} />
              ))}
            </tbody>
          </table>
        )}
        {data.total > data.rows.length ? (
          data.limit < NURTURE_MAX ? (
            <Link
              href={nurtureHref({ owner: data.owner?.id ?? null, limit: data.limit + NURTURE_PAGE_SIZE })}
              scroll={false}
              prefetch={false}
              className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold underline-offset-2 hover:underline"
              data-nurture-more
            >
              Show {Math.min(NURTURE_PAGE_SIZE, data.total - data.rows.length)} more
            </Link>
          ) : (
            <p className="mt-3 text-sm text-copy">
              Showing the {NURTURE_MAX.toLocaleString("en-US")} with the soonest check-ins.{everyone ? " Filter by owner to see the rest." : ""}
            </p>
          )
        ) : null}
      </div>
    </div>
  );
}

function NurtureLeadRow({ row, now, hydrated }: { row: NurtureRow; now: Date; hydrated: boolean }) {
  const { openLead } = useWorkspace();
  const { lead, nextCheckIn, lastContact } = row;
  const zone = useLeadZone(lead);
  // Unit 5.5a: a check-in paused after the lead replied isn't overdue.
  const overdue = nextCheckIn !== null && !nextCheckIn.pausedBy && new Date(nextCheckIn.dueAt).getTime() < now.getTime();
  const cell = "border-b border-ruling px-2 py-2.5 align-top max-md:border-0 max-md:p-0";

  return (
    <tr
      data-nurture-row={lead.id}
      data-lead-row={lead.id}
      data-overdue={overdue ? "true" : undefined}
      className="bg-sheet hover:bg-pad max-md:grid max-md:grid-cols-[minmax(0,1fr)] max-md:gap-y-1.5 max-md:rounded-panel max-md:p-3"
    >
      <td className={`${cell} pl-3 max-md:pl-0`}>
        <button
          type="button"
          onClick={() => openLead(lead.id)}
          disabled={!hydrated}
          className="text-left font-semibold wrap-break-word underline-offset-2 hover:underline disabled:opacity-60"
          data-nurture-lead
        >
          {lead.organizationName}
        </button>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-copy">
          <span className="min-w-0 wrap-break-word">{lead.personName ?? "No contact name"}</span>
          {/* Run 2 (lead-states.md 2): the do-not-call mark, else the lead's state, as on every list. */}
          {lead.doNotCall ? <DoNotCallMark /> : lead.state ? <StateTag state={lead.state} className="align-middle" /> : null}
          {!lead.doNotCall && lead.phone ? (
            // Unit 3.26 (sales-small-fixes.md 5): the number, and Call from the row (none for a paused lead).
            <span className="inline-flex items-center gap-2">
              <span className="text-carbon tabular-nums" data-contact="phone">
                {formatPhone(lead.phone)}
              </span>
              <span inert={!hydrated} className="contents">
                <CallButton
                  lead={{ id: lead.id, organizationName: lead.organizationName, phone: lead.phone, outreachBlock: lead.outreachBlock ?? null }}
                  variant="icon"
                />
              </span>
            </span>
          ) : null}
        </p>
        {/* Run 4, R10: the row opens the lead in the slide-over only; no "Full record" link. */}
      </td>
      <td className={`${cell} max-md:text-sm`} data-cell="owner">
        <span className="text-copy md:hidden">Owner: </span>
        {lead.ownerName ?? <span className="text-copy">Unassigned</span>}
      </td>
      <td className={`${cell} max-md:text-sm md:min-w-36`} data-cell="last-contact">
        <span className="text-copy md:hidden">Last contact: </span>
        {lastContact ? (
          <span className="md:block">
            <span className="md:block">{formatEasternDayWithYear(lastContact.at)}</span>
            <span className="text-sm text-copy md:block">
              <span className="md:hidden"> · </span>
              {CONTACT_LABELS[lastContact.kind]}, {daysAgoText(lastContact.at, now)}
            </span>
          </span>
        ) : (
          <span className="text-copy">None recorded</span>
        )}
      </td>
      <td className={`${cell} max-md:text-sm md:min-w-52`} data-cell="next-check-in">
        <span className="text-copy md:hidden">Next check-in</span>
        {nextCheckIn ? (
          <>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="wrap-break-word" data-nurture-step>
                {nextCheckIn.title}
              </span>
              {overdue ? <OverdueChip>{` · ${overdueFor(nextCheckIn.dueAt, now)}`}</OverdueChip> : null}
              {nextCheckIn.pausedBy ? <PausedStepChip by={nextCheckIn.pausedBy} /> : null}
            </span>
            {nextCheckIn.pausedBy ? (
              <span className="mt-0.5 block text-copy">Was due {formatEastern(nextCheckIn.dueAt)}. Resume or end it on the lead.</span>
            ) : (
              <EasternDueTime instant={nextCheckIn.dueAt} zone={zone} className="mt-0.5" timeClassName={overdue ? "font-semibold text-stop" : ""} />
            )}
          </>
        ) : (
          <span className="block text-copy" data-nurture-step="none">
            None running: log Nurture on the lead to start the check-ins.
          </span>
        )}
      </td>
      <td className={`${cell} pr-3 max-md:pr-0 max-md:text-sm md:whitespace-nowrap`} data-cell="check-ins">
        <span className="text-copy md:hidden">Check-ins done: </span>
        <span data-nurture-check-ins={row.checkInsDone}>{row.checkInsDone === 0 ? "None yet" : String(row.checkInsDone)}</span>
        <span className="sr-only"> ({checkInsText(row.checkInsDone)})</span>
      </td>
    </tr>
  );
}

function EmptyState({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return (
    <div className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center" data-nurture-empty>
      {filtered ? (
        <>
          <p className="text-base font-semibold">No leads in Nurture for this owner</p>
          <p className="mt-1 text-sm text-copy">Clear the filter to see everyone&apos;s.</p>
          <button type="button" onClick={onClear} className="mt-4 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
            Clear filter
          </button>
        </>
      ) : (
        <>
          <p className="text-base font-semibold">No leads in Nurture</p>
          <p className="mt-1 text-sm text-copy">
            A lead comes here when someone logs Nurture or Not interested on it, or when its follow-up ends in Nurture. Its
            check-ins then show here, soonest first.
          </p>
        </>
      )}
    </div>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
