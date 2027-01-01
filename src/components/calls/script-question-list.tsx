import type { ScriptSheetSummary } from "@/lib/call-scripts";

/**
 * Unit 3.11: a saved tick sheet's questions, each marked Asked or Not asked (in words, not only by the mark),
 * on the call's log (the lead's Calls panel) and under the "Call started" row of the timeline.
 */
export function ScriptQuestionList({ questions }: { questions: ScriptSheetSummary["questions"] }) {
  return (
    <ul className="flex flex-col gap-1 pb-2 text-sm" data-script-questions>
      {questions.map((q, i) => (
        <li key={i} className="flex min-w-0 items-start gap-2" data-script-question={q.asked ? "asked" : "not-asked"}>
          <span aria-hidden="true" className={`mt-px w-4 shrink-0 text-center font-bold ${q.asked ? "text-focus" : "text-copy"}`}>
            {q.asked ? "✓" : "–"}
          </span>
          <span className="min-w-0 wrap-break-word">
            <span className="sr-only">{q.asked ? "Asked: " : "Not asked: "}</span>
            <span className={q.asked ? "" : "text-copy"}>{q.text}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
