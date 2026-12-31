import { callDirectionLabel, callNumberLabel, formatCallDuration } from "@/lib/call-review";
import type { CallReviewView } from "@/lib/import-types";
import { formatEasternMoment } from "@/lib/time";

/**
 * What Review knows about a call that matched no lead or several (unit 2.2):
 * the number, direction, agent, when (US Eastern), duration, disposition,
 * notes and the recording. The recording is a plain link to JustCall's own
 * URL in a new tab; the CRM doesn't fetch or proxy it, and nothing here
 * calls anyone. Shared by Review and "Add organization from this call".
 */
export function CallDetails({ call }: { call: CallReviewView }) {
  const agent = call.agent ? (call.agentIsUser ? call.agent : `${call.agent} (not a CRM user)`) : "Not known";
  return (
    <dl className="mt-2 grid min-w-0 gap-x-6 gap-y-2 text-[0.9375rem] sm:grid-cols-2" data-call-details={call.callId}>
      <Fact label="Number" field="phone">
        {call.phone ? callNumberLabel(call.phone) : "Not known"}
      </Fact>
      {call.contactName ? (
        <Fact label="Name in JustCall" field="contact">
          {call.contactName}
        </Fact>
      ) : null}
      <Fact label="Direction" field="direction">
        {callDirectionLabel(call.direction)}
      </Fact>
      <Fact label="Agent" field="agent">
        {agent}
      </Fact>
      <Fact label="When" field="when">
        {call.startedAt ? formatEasternMoment(call.startedAt) : "Not known"}
      </Fact>
      <Fact label="Duration" field="duration">
        {formatCallDuration(call.durationSeconds)}
      </Fact>
      <Fact label="Disposition" field="disposition">
        {call.disposition ?? "None set in JustCall yet"}
      </Fact>
      <Fact label="Call notes" field="notes" wide>
        {call.notes ? <span className="whitespace-pre-line">{call.notes}</span> : "None"}
      </Fact>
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
    </dl>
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
    <div className={`min-w-0 ${wide ? "sm:col-span-2" : ""}`}>
      <dt className="text-xs text-copy">{label}</dt>
      <dd className="break-words" data-call-field={field}>
        {children}
      </dd>
    </div>
  );
}
