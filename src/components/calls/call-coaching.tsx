import {
  coachingAskedLine,
  NO_SCRIPT_NOTE,
  scoredLine,
  talkShareLine,
  type CallCoaching,
} from "@/lib/call-scoring";

/**
 * Unit 4.6 (docs/done/call-scoring.md rules 1-3): a call's "Coaching" block
 * on the lead's Calls panel (the organization record and the slide-over),
 * shown only to the call's rep and admins (the server sends nothing to anyone
 * else). Closed, it reads "Coaching · 3 of 4 questions asked · You spoke 62% of
 * the time"; open, Claude's short summary, the objections heard and how each
 * was handled, the script's questions as Claude read them (beside the rep's
 * own ticks when they ticked a sheet on this call), the talk share and when it
 * was scored (US Eastern). A score that is pending, failed or skipped says so
 * in a sentence. It only reads: nothing here changes the lead.
 */
export function CallCoachingBlock({ coaching }: { coaching: CallCoaching | null }) {
  if (!coaching) return null;
  if (coaching.state !== "done") {
    return (
      <p className="mt-2 rounded-panel border border-dashed border-ruling px-3 py-2 text-sm text-copy" data-call-field="coaching" data-coaching-state={coaching.state}>
        <span className="font-semibold text-carbon">Coaching: </span>
        {coaching.note}
      </p>
    );
  }
  const who = coaching.viewerIsAgent ? "You" : "The rep";
  const headline = [
    coaching.total ? coachingAskedLine(coaching.asked, coaching.total) : coaching.scriptName ? "No questions on the script" : NO_SCRIPT_NOTE,
    coaching.talkShare !== null ? talkShareLine(coaching.talkShare, coaching.viewerIsAgent) : null,
  ].filter((x): x is string => x !== null);
  return (
    <details className="group mt-2 rounded-panel border border-ruling px-3" data-call-field="coaching" data-coaching-state="done">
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
        <span className="font-semibold">Coaching</span>
        {headline.map((part) => (
          <span key={part} className="min-w-0 text-copy wrap-break-word">
            · {part}
          </span>
        ))}
      </summary>
      <div className="min-w-0 pb-3 text-[0.9375rem]">
        <p className="leading-relaxed break-words" data-coaching="summary">
          {coaching.summary}
        </p>

        <p className="mt-2 text-sm" data-coaching="talk">
          {coaching.talkShare !== null ? (
            <>
              <span className="font-semibold">{talkShareLine(coaching.talkShare, coaching.viewerIsAgent)}</span>
              <span className="text-copy">
                {" "}
                ({coaching.talkBasis === "words" ? "by words spoken; JustCall sent no timing" : "by speaking time"})
              </span>
            </>
          ) : (
            <span className="text-copy">Talk share: not known (the transcript doesn&apos;t say who spoke).</span>
          )}
        </p>

        <h4 className="mt-3 text-xs text-copy">Objections heard</h4>
        {coaching.objections.length ? (
          <ul className="mt-1 flex flex-col gap-1.5" data-coaching="objections">
            {coaching.objections.map((o, i) => (
              <li key={i} className="min-w-0 break-words">
                <span className="font-semibold">{o.objection}</span>
                {o.handled ? <span className="block text-sm text-copy">{o.handled}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-sm text-copy" data-coaching="objections">
            None heard.
          </p>
        )}

        <h4 className="mt-3 text-xs text-copy">
          Qualifying questions{coaching.scriptName ? <span className="wrap-break-word"> · {coaching.scriptName}</span> : null}
        </h4>
        {coaching.questions.length ? (
          <ul className="mt-1 flex flex-col gap-1.5 text-sm" data-coaching="questions">
            {coaching.questions.map((q, i) => (
              <li key={i} className="flex min-w-0 items-start gap-2" data-coaching-question={q.asked ? "asked" : "not-asked"}>
                <span aria-hidden="true" className={`mt-px w-4 shrink-0 text-center font-bold ${q.asked ? "text-focus" : "text-copy"}`}>
                  {q.asked ? "✓" : "–"}
                </span>
                <span className="min-w-0 wrap-break-word">
                  <span className="sr-only">{q.asked ? "Asked: " : "Not asked: "}</span>
                  <span className={q.asked ? "" : "text-copy"}>{q.text}</span>
                  {q.evidence ? <span className="block text-copy">“{q.evidence}”</span> : null}
                  {q.repTicked !== null ? (
                    <span className="mt-0.5 inline-block rounded-chip border border-ruling px-1.5 text-xs text-copy" data-coaching-rep-tick={q.repTicked ? "ticked" : "not-ticked"}>
                      {q.repTicked ? `${who} ticked it` : `${who} didn't tick it`}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-sm text-copy" data-coaching="questions">
            {coaching.scriptName ? "This script has no qualifying questions." : `${NO_SCRIPT_NOTE}.`}
          </p>
        )}

        <p className="mt-3 text-xs text-copy">
          {scoredLine(coaching.scoredAt)} · Claude&apos;s reading of JustCall&apos;s transcript, so it can be wrong. Only the call&apos;s rep and admins
          see this.
        </p>
      </div>
    </details>
  );
}
