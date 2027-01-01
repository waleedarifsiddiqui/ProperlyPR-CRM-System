"use client";

import { useEffect, useState } from "react";
import { CALL_PROMPT_OUTCOMES, callOutcomeLabel } from "@/lib/call-outcome";
import { callDirectionLabel, formatCallDuration } from "@/lib/call-review";
import { askedLine } from "@/lib/call-scripts";
import { formatCallOffset, speakerLabel, type LeadCall, type LeadCalls } from "@/lib/calls";
import { CallCoachingBlock } from "./call-coaching";
import { ScriptQuestionList } from "./script-question-list";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { formatEasternMoment } from "@/lib/time";
import { OutcomeButtons, type OutcomeLead } from "@/components/leads/outcome-buttons";
import { DoNotCallMark } from "@/components/leads/status";
import { useCallChanges, useLeadChanges } from "@/components/workspace/live";

/**
 * A lead's Calls panel (unit 2.3): its JustCall calls, newest first, each
 * with when (US Eastern), who made or took it, how long, the disposition and
 * the call notes, a link to JustCall's recording, JustCall's AI notes and the
 * transcript (folded away until opened).
 *
 * Nothing here contacts anyone: there is no call button, no phone link and no
 * dial action (click-to-call is unit 2.6, and refuses do-not-call leads). The
 * recording is a plain link to JustCall's own URL, opened in a new tab; the
 * CRM never fetches it. A do-not-call lead's past calls are listed with the
 * "Do not call" mark.
 *
 * On the organization record the page passes the calls in and refreshes them
 * with the rest of the page on live events. The slide-over uses
 * `LeadCallsLoader`, which fetches them and fetches again when a call or the
 * lead changes.
 *
 * Unit 3.25 (docs/done/call-outcome-prompt.md rule 3): each outgoing call
 * shows its outcome (JustCall's disposition, or the one a person logged after
 * it), or "No outcome". The lead's newest outgoing call, while it has no
 * outcome, also offers "Log outcome", which opens the same outcome buttons as
 * the dock's prompt and the lead's status box (`OutcomeButtons`, the same
 * status action). Only that call: an outcome logged now counts for it
 * (`assignCallOutcomes`). A call skipped in the dock is one of these.
 *
 * Unit 4.6 (docs/done/call-scoring.md rule 2): under the script's ticks, the
 * call's "Coaching" block (`CallCoachingBlock`) for the call's rep and admins.
 */
export function LeadCallsPanel({
  data,
  headingLevel = 2,
  outcomeLead,
  onLogged,
}: {
  data: LeadCalls;
  /** h2 on the record, h3 in the slide-over. */
  headingLevel?: 2 | 3;
  /** Unit 3.25: the lead as the outcome buttons need it; without it, "Log outcome" isn't offered. */
  outcomeLead?: OutcomeLead;
  /** Unit 3.25: after an outcome was logged from a call's "Log outcome". */
  onLogged?: () => void;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const headingId = `lead-calls-${data.leadId}`;
  return (
    <section aria-labelledby={headingId} data-lead-calls={data.leadId}>
      <div className="flex flex-wrap items-center gap-2">
        <Heading
          id={headingId}
          className={headingLevel === 2 ? "text-lg font-bold" : "text-sm font-semibold text-copy"}
        >
          Calls
        </Heading>
        {data.doNotCall ? <DoNotCallMark /> : null}
      </div>
      {data.doNotCall ? (
        <p className="mt-1 text-sm text-copy">Past calls are kept here. This lead asked not to be contacted again.</p>
      ) : null}
      {data.calls.length === 0 ? (
        <p className="mt-2 text-[0.9375rem] text-copy">No calls with this lead yet. Calls made in JustCall appear here.</p>
      ) : (
        <ol aria-label="Calls with this lead" className="mt-2 divide-y divide-ruling border-y border-ruling">
          {data.calls.map((call) => (
            <CallEntry key={call.id} call={call} outcomeLead={outcomeLead} onLogged={onLogged} />
          ))}
        </ol>
      )}
      {data.more ? <p className="mt-2 text-sm text-copy">Showing the latest {data.calls.length} calls.</p> : null}
    </section>
  );
}

function CallEntry({ call, outcomeLead, onLogged }: { call: LeadCall; outcomeLead?: OutcomeLead; onLogged?: () => void }) {
  const [logging, setLogging] = useState(false);
  // Shown until the reloaded calls (with the outcome on them) arrive.
  const [justLogged, setJustLogged] = useState<LeadStatus | null>(null);
  // Unit 2.3b: "Missed incoming call · After hours".
  const direction = call.missed
    ? `Missed incoming call${call.missed.label ? ` · ${call.missed.label}` : ""}`
    : call.direction
      ? `${callDirectionLabel(call.direction)} call`
      : "Call";
  return (
    <li className="min-w-0 py-3" data-lead-call={call.id}>
      <p className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="font-semibold" data-call-field="when">
          {call.startedAt ? formatEasternMoment(call.startedAt) : "Time not known yet"}
        </span>
        <span className="text-sm text-copy">{direction}</span>
      </p>
      <dl className="mt-1.5 grid min-w-0 grid-cols-2 gap-x-4 gap-y-1.5 text-[0.9375rem]">
        <Fact label="Rep" field="rep">
          {call.agent ? (call.agentIsUser ? call.agent : `${call.agent} (not a CRM user)`) : "Not known"}
        </Fact>
        {/* Unit 3.10 (several-contacts.md 3): which contact, when the lead has several. */}
        {call.contactName ? (
          <Fact label="Contact" field="contact">
            {call.contactName}
          </Fact>
        ) : null}
        <Fact label="Duration" field="duration">
          {formatCallDuration(call.durationSeconds)}
        </Fact>
        <Fact label="Disposition" field="disposition">
          {call.disposition ?? "None set in JustCall yet"}
        </Fact>
        {call.outcome || call.outcomeAsked ? (
          <Fact label="Outcome" field="outcome">
            {call.outcome ? (
              callOutcomeLabel(call.outcome)
            ) : justLogged ? (
              `${statusLabel(justLogged)} (just logged)`
            ) : (
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span>No outcome</span>
                {call.outcomeLoggable && outcomeLead?.canEdit && !logging ? (
                  <button
                    type="button"
                    onClick={() => setLogging(true)}
                    data-call-log-outcome={call.id}
                    className="min-h-10 font-semibold underline underline-offset-2"
                  >
                    Log outcome
                  </button>
                ) : null}
              </span>
            )}
          </Fact>
        ) : null}
        <Fact label="Recording" field="recording">
          {call.recordingUrl ? (
            <a
              href={call.recordingUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold underline underline-offset-2"
            >
              Recording<span className="sr-only"> (opens JustCall in a new tab)</span>
            </a>
          ) : (
            "No recording"
          )}
        </Fact>
        {call.notes ? (
          <Fact label="Call notes" field="notes" wide>
            <span className="whitespace-pre-line">{call.notes}</span>
          </Fact>
        ) : null}
      </dl>
      {logging && outcomeLead && call.outcomeLoggable && !call.outcome ? (
        <div className="mt-2 rounded-panel border border-ruling bg-pad p-3" data-call-outcome-form={call.id}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">Log the outcome of this call</p>
            <button
              type="button"
              onClick={() => setLogging(false)}
              className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
            >
              Cancel
            </button>
          </div>
          <OutcomeButtons
            lead={outcomeLead}
            buttons={CALL_PROMPT_OUTCOMES}
            label="Outcome of this call"
            onLogged={(status) => {
              setLogging(false);
              setJustLogged(status);
              onLogged?.();
            }}
          />
        </div>
      ) : null}
      <ScriptSheet call={call} />
      {/* Unit 4.6: Claude's coaching notes on this call (the call's rep and admins only; null for anyone else). */}
      <CallCoachingBlock coaching={call.coaching} />
      <AiNotes call={call} />
      <Transcript call={call} />
    </li>
  );
}

/**
 * Unit 3.11 (docs/done/call-scripts.md rule 2): the questions the rep ticked on this call's script, as
 * the script read when they first ticked (its snapshot): "Questions asked: 2 of 4" with the script's name,
 * then every question, asked or not (folded until opened).
 */
function ScriptSheet({ call }: { call: LeadCall }) {
  const sheet = call.script;
  if (!sheet) return null;
  return (
    <details className="group mt-2 rounded-panel border border-ruling px-3" data-call-field="script" data-call-script-asked={`${sheet.asked}/${sheet.total}`}>
      <summary className="flex min-h-10 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5 text-sm">
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className="size-3 shrink-0 transition-transform group-open:rotate-90"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        >
          <path d="M4.5 3l3 3-3 3" />
        </svg>
        <span className="font-semibold">{askedLine(sheet)}</span>
        <span className="min-w-0 text-copy wrap-break-word">
          {sheet.scriptName} · {sheet.stepLabel}
        </span>
      </summary>
      <ScriptQuestionList questions={sheet.questions} />
    </details>
  );
}

function AiNotes({ call }: { call: LeadCall }) {
  const ai = call.ai;
  if (!ai) {
    return (
      <p className="mt-2 text-sm text-copy" data-call-field="ai-notes">
        No AI notes from JustCall for this call yet.
      </p>
    );
  }
  const lists: { label: string; items: string[] }[] = [
    { label: "Moments", items: ai.moments },
    { label: "Tags", items: ai.tags },
  ].filter((l) => l.items.length > 0);
  return (
    <div className="mt-2 rounded-panel bg-pad px-3 py-2.5" data-call-field="ai-notes">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="font-semibold">AI notes from JustCall</span>
        {ai.sentiment ? <span data-ai="sentiment">Sentiment: {ai.sentiment}</span> : null}
        {ai.score !== null && ai.score > 0 ? <span data-ai="score">Call score: {ai.score}</span> : null}
      </p>
      {ai.summary ? (
        <p className="mt-1.5 text-[0.9375rem] leading-relaxed break-words whitespace-pre-line" data-ai="summary">
          {ai.summary}
        </p>
      ) : (
        <p className="mt-1.5 text-sm text-copy">JustCall sent no summary for this call.</p>
      )}
      {ai.actionItems.length ? (
        <div className="mt-2">
          <p className="text-xs text-copy">Action items</p>
          <ul className="mt-0.5 list-disc pl-5 text-[0.9375rem]">
            {ai.actionItems.map((item, i) => (
              <li key={i} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {lists.map((list) => (
        <div key={list.label} className="mt-2">
          <p className="text-xs text-copy">{list.label}</p>
          <ul aria-label={list.label} className="mt-0.5 flex flex-wrap gap-1.5">
            {list.items.map((item, i) => (
              <li key={i} className="max-w-full rounded-chip border border-ruling bg-sheet px-2 py-0.5 text-sm break-words">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Transcript({ call }: { call: LeadCall }) {
  if (!call.transcript) {
    return (
      <p className="mt-2 text-sm text-copy" data-call-field="transcript">
        No transcript.
      </p>
    );
  }
  const lines = call.transcript;
  return (
    <details className="group mt-2" data-call-field="transcript">
      <summary className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-chip text-sm font-semibold underline-offset-2 hover:underline">
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className="size-3 shrink-0 transition-transform group-open:rotate-90"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        >
          <path d="M4.5 3l3 3-3 3" />
        </svg>
        Transcript ({lines.length} {lines.length === 1 ? "line" : "lines"})
      </summary>
      <ol aria-label="Transcript" className="mt-1 max-h-96 space-y-1.5 overflow-y-auto rounded-panel border border-ruling bg-sheet p-3 text-[0.9375rem]">
        {lines.map((line, i) => (
          <li key={i} className="min-w-0 break-words">
            <span className="text-sm text-copy tabular-nums">
              {line.start !== null ? `${formatCallOffset(line.start)} ` : ""}
              {speakerLabel(line.speaker)}:
            </span>{" "}
            {line.text}
          </li>
        ))}
      </ol>
    </details>
  );
}

function Fact({
  label,
  field,
  wide = false,
  children,
}: {
  label: string;
  field: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`min-w-0 ${wide ? "col-span-2" : ""}`}>
      <dt className="text-xs text-copy">{label}</dt>
      <dd className="break-words" data-call-field={field}>
        {children}
      </dd>
    </div>
  );
}

type Load = { state: "loading" } | { state: "ready"; data: LeadCalls } | { state: "error" };

/**
 * The slide-over's Calls panel: fetches the lead's calls
 * (GET /api/leads/[id]/calls) and fetches them again when one of them, or the
 * lead, changes on any screen (live updates).
 */
export function LeadCallsLoader({
  leadId,
  outcomeLead,
  onLogged,
}: {
  leadId: string;
  /** Unit 3.25: see `LeadCallsPanel`. */
  outcomeLead?: OutcomeLead;
  onLogged?: () => void;
}) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    fetch(`/api/leads/${encodeURIComponent(leadId)}/calls`, { cache: "no-store" })
      .then(async (response) => (response.ok ? ({ state: "ready", data: (await response.json()) as LeadCalls } as const) : null))
      .catch(() => null)
      .then((next) => {
        if (!current) return;
        // Keep what is shown if a background reload fails.
        setLoad((previous) => next ?? (previous.state === "ready" ? previous : { state: "error" }));
      });
    return () => {
      current = false;
    };
  }, [leadId, reload]);

  useLeadChanges((event) => {
    if (event.lead.id === leadId) setReload((n) => n + 1);
  });
  useCallChanges((event) => {
    if (event.leadId === leadId) setReload((n) => n + 1);
  });

  if (load.state === "ready") return <LeadCallsPanel data={load.data} headingLevel={3} outcomeLead={outcomeLead} onLogged={onLogged} />;
  return (
    <section aria-label="Calls">
      <h3 className="text-sm font-semibold text-copy">Calls</h3>
      {load.state === "loading" ? (
        <span aria-busy="true" className="mt-2 block h-16 rounded-panel bg-wash" />
      ) : (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-copy">
          The calls didn&apos;t load.
          <button
            type="button"
            onClick={() => {
              setLoad({ state: "loading" });
              setReload((n) => n + 1);
            }}
            className="min-h-10 rounded-chip border border-ruling px-3 font-semibold text-carbon hover:bg-wash"
          >
            Try again
          </button>
        </p>
      )}
    </section>
  );
}
