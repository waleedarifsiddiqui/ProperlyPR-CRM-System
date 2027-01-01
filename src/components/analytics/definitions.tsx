import { METRIC_GROUPS, METRICS } from "@/lib/analytics";

/**
 * "How each number is counted" and where the numbers come from (done rule
 * reporting.md 9): everything from the CRM's own records, nothing fetched
 * from JustCall or Instantly for this page.
 */
export function AnalyticsDefinitions() {
  return (
    <details className="mt-6 rounded-panel border border-ruling bg-sheet px-4 py-3" data-tour="analytics-definitions">
      <summary className="min-h-8 cursor-pointer font-semibold">How each number is counted</summary>
      <div className="mt-3 grid gap-5 md:grid-cols-2">
        {METRIC_GROUPS.map((group) => (
          <section key={group.id} aria-labelledby={`def-${group.id}`}>
            <h3 id={`def-${group.id}`} className="font-semibold">
              {group.label}
            </h3>
            <dl className="mt-1 space-y-2 text-sm">
              {group.metrics.map((key) => (
                <div key={key}>
                  <dt className="font-semibold">{METRICS[key].label}</dt>
                  <dd className="text-copy">{METRICS[key].note}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <p className="mt-4 text-sm text-copy">
        Team average: counts and talk time are the team&apos;s total divided by the number of people on the table; rates, days to first
        follow-up, talk share and objections per call are the whole team&apos;s own figure (all its scored calls together). The trend shows the
        last eight weeks, Monday to Sunday, the last one being this week so far.
      </p>
    </details>
  );
}

/** The page's footnote on where the numbers come from. */
export function AnalyticsSource() {
  return (
    <p className="mt-4 max-w-[75ch] text-sm text-copy" data-analytics-source>
      Every number here comes from what the CRM already stores: the calls JustCall sends it, status changes, follow-up steps and tasks, and the
      emails sent and received in the CRM, and the coaching notes the CRM already made from JustCall&apos;s call transcripts with the Claude
      API. Nothing is fetched from JustCall, Instantly or Anthropic for this page. Days, weeks and months are US Eastern. Texts are shown as —
      because texting isn&apos;t built in the CRM yet.
    </p>
  );
}
