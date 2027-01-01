"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { pickInboundLeadAction } from "@/app/actions/dock";
import { dispositionText } from "@/lib/call-outcome";
import type { DockCall } from "@/lib/dialer";
import { promptLeadOf, type CallerLead, type CallerLookup } from "@/lib/inbound-call";
import { formatPhone, normalizePhone } from "@/lib/phone";
import { statusLabel } from "@/lib/statuses";
import { formatEasternMoment } from "@/lib/time";
import { ObligationDue, ObligationLine } from "@/components/leads/obligation-parts";
import { StatusTag } from "@/components/leads/status";
import { useLeadChanges } from "@/components/workspace/live";

/**
 * Unit 3.9 (docs/done/inbound-calls.md): the caller card. While JustCall's
 * dialer in the dock reports an incoming call (`DockCall.direction`
 * "inbound", from `call-ringing` on), the dock shows what the CRM knows about
 * the caller, before the rep answers and through the call, until the ended
 * call leaves the dock (ENDED_CALL_SHOWN_MS).
 *
 * The lookup (GET /api/dock/caller, src/server/caller-lookup.ts) is async and
 * never holds up the dialer: "Looking up …", then the result; a failure shows
 * the number and "Couldn't look this number up" with Try again. It looks
 * again when a lead with the number changes (live updates), so a lead
 * created from this call shows here once saved.
 *
 * - Rule 1: organization and person, rep, status, last outcome and when, the
 *   open step, the last email, and "Open record" (the record page in this
 *   tab; the dock stays, and a call goes on, across pages).
 * - Rule 2: a number no lead has: "Not in the CRM" and "Create lead from this
 *   call" (Add organization with the number filled in). Saved during or after
 *   the call, the new lead has the number when JustCall's webhook arrives, so
 *   the call matches it and no "matched no lead" Review item is made.
 * - Rule 3: several leads: each listed, and "This call is about this lead"
 *   saves the pick on the server (`pickInboundLeadAction`) for the webhook.
 * - Rule 4: a do-not-call lead says so in red; nothing stops answering.
 * - Rule 5: once an answered call has ended, the card hands its lead (the
 *   only one, or the one picked) to the dock's outcome prompt (`onPrompt`),
 *   3.25's prompt, through the same status action.
 * - A lead the person may not open (another rep's) shows organization,
 *   person, rep and status only: no link, details, pick or outcome form
 *   (open question 360).
 *
 * Inside the dock: above JustCall's frame, at most 35% of the screen high
 * (its own scroll) and collapsible to one line, so the frame stays reachable;
 * on wide screens (lg) it sits beside the dock instead.
 */
type Load = { state: "loading" } | { state: "ready"; lookup: CallerLookup } | { state: "error" };

/** Below Tailwind's `lg`, where the card sits inside the dock rather than beside it. */
const NARROW_QUERY = "(max-width: 1023.98px)";
function subscribeNarrow(onChange: () => void) {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}
const isNarrow = () => window.matchMedia(NARROW_QUERY).matches;
const notNarrow = () => false;

export function InboundCallCard({
  call,
  onPrompt,
  onLead,
}: {
  call: DockCall;
  /** Rule 5: offer the outcome prompt for this ended, answered call on this lead. */
  onPrompt: (input: { callSid: string; leadId: string; label: string; since: string }) => void;
  /** Unit 3.11: the lead this call is about once known (the only one, or the one picked), for the dock's script. */
  onLead?: (leadId: string | null) => void;
}) {
  const titleId = useId();
  const detailsId = useId();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState(true);
  const [picked, setPicked] = useState<{ leadId: string | null; error: string | null; attachedNow: boolean } | null>(null);
  const [picking, startPicking] = useTransition();
  const prompted = useRef(new Set<string>());
  // The first lookup's server time: the outcome prompt's anchor. A later look-again (a lead changed) doesn't move it,
  // so an outcome logged during the call still counts as this call's.
  const anchor = useRef<string | null>(null);
  const promptRef = useRef(onPrompt);
  const leadRef = useRef(onLead);
  useEffect(() => {
    promptRef.current = onPrompt;
    leadRef.current = onLead;
  });

  const number = call.number;
  const sid = call.callSid;

  useEffect(() => {
    let current = true;
    const params = new URLSearchParams({ phone: number });
    if (sid) params.set("sid", sid);
    fetch(`/api/dock/caller?${params}`, { cache: "no-store" })
      .then(async (response) => (response.ok ? ((await response.json()) as CallerLookup) : null))
      .catch(() => null)
      .then((lookup) => {
        if (!current) return;
        if (lookup && anchor.current === null) anchor.current = lookup.checkedAt;
        // A failed look-again keeps what was already shown.
        setLoad((previous) => (lookup ? { state: "ready", lookup } : previous.state === "ready" ? previous : { state: "error" }));
      });
    return () => {
      current = false;
    };
  }, [number, sid, reload]);

  const lookup = load.state === "ready" ? load.lookup : null;
  useLeadChanges((event) => {
    if (!lookup) return;
    if ((lookup.phone && event.lead.phone === lookup.phone) || lookup.leads.some((l) => l.leadId === event.lead.id)) {
      setReload((n) => n + 1);
    }
  });

  // The pick on screen: this card's own, else the one the server remembers for this same call (a reload, another tab).
  const pickedLeadId = picked?.leadId ?? lookup?.pickedLeadId ?? null;
  const promptLead = lookup ? promptLeadOf(lookup, pickedLeadId) : null;
  // Unit 3.11: tell the dock which lead the call is about (its script shows beside the card).
  const promptLeadId = promptLead?.leadId ?? null;
  useEffect(() => {
    leadRef.current?.(promptLeadId);
  }, [promptLeadId]);

  // Rule 5: an answered call that ended asks for its outcome, once per lead (a new pick asks again).
  const endedAnswered = call.phase === "ended" && call.answeredAt !== null;

  // Below lg the card and that prompt share the dock's height: when the prompt is offered, the card folds to its
  // one line once, so the prompt, the number field and JustCall's frame stay in reach (Details opens it again).
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow, notNarrow);
  const foldKey = endedAnswered && promptLead ? `${call.callSid}:${promptLead.leadId}` : null;
  const [foldedFor, setFoldedFor] = useState<string | null>(null);
  if (foldKey !== null && foldKey !== foldedFor) {
    setFoldedFor(foldKey);
    if (narrow) setOpen(false);
  }
  useEffect(() => {
    if (!endedAnswered || !lookup || !promptLead) return;
    const key = `${call.callSid}:${promptLead.leadId}`;
    if (prompted.current.has(key)) return;
    prompted.current.add(key);
    promptRef.current({
      callSid: call.callSid,
      leadId: promptLead.leadId,
      label: promptLead.organizationName,
      since: anchor.current ?? lookup.checkedAt,
    });
  }, [endedAnswered, lookup, promptLead, call.callSid]);

  const pick = (lead: CallerLead) => {
    if (!lookup?.phone) return;
    const phone = lookup.phone;
    startPicking(async () => {
      const result = await pickInboundLeadAction({
        phone,
        leadId: lead.leadId,
        // If JustCall already reported the call (it is on Review, several leads), the server attaches this call now.
        callSid: call.callSid || undefined,
        since: anchor.current ?? lookup.checkedAt,
      });
      setPicked(
        result.ok
          ? { leadId: result.data.leadId, error: null, attachedNow: result.data.attachedNow }
          : { leadId: pickedLeadId, error: result.error, attachedNow: picked?.attachedNow ?? false },
      );
    });
  };

  const pickedLead = lookup && pickedLeadId ? (lookup.leads.find((l) => l.leadId === pickedLeadId) ?? null) : null;
  const digits = lookup?.phone ?? normalizePhone(number);
  const shownNumber = digits ? formatPhone(digits) : number || "an unknown number";
  const summary =
    load.state === "loading"
      ? `Looking up ${shownNumber}…`
      : load.state === "error"
        ? shownNumber
        : load.lookup.total === 0
          ? `${shownNumber} · Not in the CRM`
          : load.lookup.total === 1
            ? load.lookup.leads[0]?.organizationName ?? shownNumber
            : pickedLead
              ? `${pickedLead.organizationName} (picked; ${load.lookup.total} leads have ${shownNumber})`
              : `${load.lookup.total} leads have ${shownNumber}`;
  // Folded to one line, "Do not call" still shows: for the picked lead, else if any lead with the number is.
  const dnc = pickedLead ? pickedLead.doNotCall : (lookup?.leads.some((l) => l.doNotCall) ?? false);

  return (
    <section
      aria-labelledby={titleId}
      data-inbound-call-card={call.callSid || "call"}
      data-inbound-state={load.state === "ready" ? (load.lookup.total === 0 ? "unknown" : load.lookup.total === 1 ? "one" : "several") : load.state}
      className="max-h-[35dvh] shrink-0 overflow-y-auto border-b border-ruling bg-pad text-carbon lg:fixed lg:right-[calc(367px+1.5rem)] lg:bottom-[4.25rem] lg:z-40 lg:max-h-[calc(100dvh-5.5rem)] lg:w-80 lg:rounded-panel lg:border lg:shadow-[0_12px_40px_rgb(18_21_49/0.28)]"
    >
      <div className="sticky top-0 z-10 flex min-w-0 items-start gap-2 border-b border-ruling bg-pad px-3 py-2">
        <h3 id={titleId} className="min-w-0 flex-1 text-sm leading-snug">
          <span className="block text-copy">
            Incoming call{call.phase === "answered" ? " · on the call" : call.phase === "ended" ? " · ended" : ""}
          </span>
          <span className="block font-bold wrap-break-word" data-inbound-summary>
            {summary}
          </span>
          {dnc && !open ? <span className="block font-bold text-stop">Do not call</span> : null}
        </h3>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={detailsId}
          className="min-h-9 shrink-0 rounded-chip border border-ruling bg-sheet px-2.5 text-sm font-semibold hover:border-copy"
        >
          {open ? "Hide" : "Details"}
        </button>
      </div>
      <div id={detailsId} hidden={!open} className="px-3 py-2 text-sm leading-snug">
        {load.state === "loading" ? (
          <p aria-busy="true" className="text-copy">
            Looking up {shownNumber}…
          </p>
        ) : load.state === "error" ? (
          <p className="flex flex-wrap items-center gap-2" data-inbound-error>
            <span className="min-w-0 flex-1">
              {shownNumber}: Couldn&apos;t look this number up.
            </span>
            <button
              type="button"
              onClick={() => {
                setLoad({ state: "loading" });
                setReload((n) => n + 1);
              }}
              className="min-h-9 rounded-chip border border-ruling bg-sheet px-3 font-semibold hover:border-copy"
            >
              Try again
            </button>
          </p>
        ) : load.lookup.total === 0 ? (
          <Unknown lookup={load.lookup} number={number} />
        ) : load.lookup.total === 1 && load.lookup.leads[0] ? (
          <LeadBlock lead={load.lookup.leads[0]} />
        ) : (
          <div>
            <p className="text-copy">
              {load.lookup.total} leads have this number. Pick the one this call is about: the call is attached to it, now if
              JustCall has already reported it, else as soon as it does.
            </p>
            <ul className="mt-2 flex flex-col gap-2">
              {load.lookup.leads.map((lead) => (
                <li key={lead.leadId} className="rounded-panel border border-ruling bg-sheet p-2" data-inbound-lead={lead.leadId}>
                  <LeadBlock lead={lead} />
                  {lead.canOpen ? (
                    pickedLeadId === lead.leadId ? (
                      <p className="mt-2 font-semibold text-focus" data-inbound-picked>
                        This call is about this lead.
                        {picked?.leadId === lead.leadId && picked.attachedNow ? " The call is attached to it." : ""}
                      </p>
                    ) : (
                      <button
                        type="button"
                        onClick={() => pick(lead)}
                        disabled={picking}
                        className="mt-2 min-h-9 rounded-chip border border-ruling bg-sheet px-3 font-semibold hover:border-copy disabled:opacity-60"
                      >
                        This call is about this lead
                      </button>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
            {load.lookup.total > load.lookup.leads.length ? (
              <p className="mt-2 text-copy">and {load.lookup.total - load.lookup.leads.length} more not listed here.</p>
            ) : null}
            {picked?.error ? (
              <p role="alert" className="mt-2 font-semibold text-stop">
                {picked.error}
              </p>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

/** Rule 2: a number no lead has. */
function Unknown({ lookup, number }: { lookup: CallerLookup; number: string }) {
  const href = lookup.phone ? `/organizations/new?phone=${encodeURIComponent(lookup.phone)}` : "/organizations/new";
  return (
    <div data-inbound-unknown>
      <p className="font-semibold">Not in the CRM</p>
      <p className="mt-1 text-copy">
        {lookup.phone ? "No organization has this number." : `${number || "The number"} isn't a US number the CRM stores.`}
      </p>
      <Link
        href={href}
        prefetch={false}
        className="mt-2 inline-flex min-h-9 items-center rounded-chip border border-ruling bg-sheet px-3 font-semibold hover:border-copy"
      >
        Create lead from this call
      </Link>
      <p className="mt-2 text-copy">If you don&apos;t, an answered call goes to Review after it ends, as a call that matched no lead.</p>
    </div>
  );
}

/** One lead with the number: rules 1 and 4 (and the limited view of another rep's lead). */
function LeadBlock({ lead }: { lead: CallerLead }) {
  const details = lead.details;
  const person = lead.personName?.trim();
  return (
    <div className="min-w-0">
      <p className="font-bold wrap-break-word">{lead.organizationName}</p>
      {person ? <p className="text-copy wrap-break-word">{person}</p> : null}
      {lead.doNotCall ? (
        <p data-inbound-dnc className="hatch mt-1 rounded-chip border border-stop px-2 py-1 font-bold text-stop">
          Do not call. They called you, so you can answer; don&apos;t call back.
        </p>
      ) : null}
      <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        <dt className="text-copy">Rep</dt>
        <dd className="wrap-break-word">{lead.repName ?? "Unassigned"}</dd>
        <dt className="text-copy">Status</dt>
        <dd>
          <StatusTag status={lead.status} />
        </dd>
        {details ? (
          <>
            <dt className="text-copy">Last outcome</dt>
            <dd className="wrap-break-word" data-inbound-last-outcome>
              {details.lastOutcome
                ? details.lastOutcome.kind === "status"
                  ? `${statusLabel(details.lastOutcome.status)}, ${formatEasternMoment(details.lastOutcome.at)}${
                      details.lastOutcome.by ? ` (${details.lastOutcome.by})` : ""
                    }`
                  : `JustCall: ${dispositionText(details.lastOutcome.disposition)}, ${formatEasternMoment(details.lastOutcome.at)}`
                : "None yet"}
            </dd>
            <dt className="text-copy">Open step</dt>
            <dd className="min-w-0" data-inbound-open-step>
              <ObligationLine lead={{ obligation: details.obligation, assignedRepId: details.assignedRepId }} className="block" />
              {details.obligation.dueAt ? <ObligationDue obligation={details.obligation} withLabel className="block" /> : null}
            </dd>
            <dt className="text-copy">Last email</dt>
            <dd className="wrap-break-word" data-inbound-last-email>
              {details.lastEmail
                ? `${details.lastEmail.direction === "sent" ? "Sent" : "Received"}: “${details.lastEmail.subject || "(no subject)"}”, ${formatEasternMoment(
                    details.lastEmail.at,
                  )}`
                : "None"}
            </dd>
          </>
        ) : null}
      </dl>
      {lead.canOpen ? (
        <Link
          href={`/organizations/${lead.organizationId}`}
          prefetch={false}
          data-inbound-open
          className="mt-2 inline-flex min-h-9 items-center rounded-chip bg-focus px-3 font-semibold text-sheet hover:opacity-90"
        >
          Open record
        </Link>
      ) : (
        <p className="mt-1 text-copy">Assigned to another rep: you can&apos;t open this record.</p>
      )}
    </div>
  );
}
