import Link from "next/link";
import type { LeadSummary } from "@/lib/lead-types";
import {
  CONTACT_STOP_TEXT,
  contactStopActor,
  contactStopKind,
  DNC_PHONE_REVIEW_HREF,
  stopsEveryChannel,
  type ContactStop,
} from "@/lib/outreach";
import { formatEasternMoment } from "@/lib/time";

/**
 * R06 (done rules second-walkthrough-runs.md, Run 1): the lead's one
 * "Contact stopped" state, above the record and in the slide-over's pinned
 * header. It replaces the unit 2.3c banner and the record's separate "Do not
 * call" row: one place that says the contact is stopped, why, by whom and
 * when, what that blocks and who can clear it. There is no second "Mark do
 * not call" on a stopped lead (`OutcomeButtons` leaves it out).
 *
 * The stop comes from the lead's stored flags (`contactStopKind`), so it
 * shows the moment a live update marks the lead; who, when and why come with
 * the record (`contactStop`, src/server/contact-stop.ts) and appear on its
 * next load. Screens that show it leave out the Call and Email actions too;
 * the server refuses outreach either way (src/server/outreach.ts).
 */

/** The note's accessible name after "Contact stopped: " (the names screen readers and earlier screens used). */
const STOP_NAMES = {
  do_not_call: "Do not call",
  dnc_phone_review: "Outreach paused, phone matches a do-not-call lead",
  do_not_email: "Do not email",
} as const;

type BannerLead = Pick<LeadSummary, "doNotCall" | "outreachBlock" | "doNotEmail"> & {
  contactStop?: ContactStop | null;
  canClearDoNotCall?: boolean;
};

export function OutreachBanner({ lead, className = "" }: { lead: BannerLead; className?: string }) {
  const kind = contactStopKind(lead);
  if (!kind) return null;
  const text = CONTACT_STOP_TEXT[kind];
  // Who, when and why: only when the loaded record's stop is the same kind as the live flags say.
  const stop = lead.contactStop && lead.contactStop.kind === kind ? lead.contactStop : null;
  const everyChannel = stopsEveryChannel(kind);
  return (
    <div
      role="note"
      aria-label={`Contact stopped: ${STOP_NAMES[kind]}`}
      data-contact-stop={kind}
      data-outreach-block={everyChannel ? kind : undefined}
      className={`hatch rounded-panel border border-stop px-4 py-3 ${className}`}
    >
      <p className="font-bold wrap-break-word text-stop">{text.title}</p>
      {stop ? (
        <p className="mt-1 text-sm leading-relaxed wrap-break-word" data-contact-stop-by>
          <span className="font-semibold">
            {contactStopActor(stop)}
            {stop.at ? ` on ${formatEasternMoment(stop.at)}` : ""}
          </span>
          {stop.reason ? <>: &ldquo;{stop.reason}&rdquo;</> : stop.at || stop.byName ? "." : " (the CRM has no record of who or when)."}
        </p>
      ) : null}
      {stop?.askedBy ? (
        // Unit 3.10 (several-contacts.md 6): who asked; the stop is the lead's and blocks every contact.
        <p className="mt-1 text-sm leading-relaxed wrap-break-word" data-contact-stop-asked-by>
          Asked by <span className="font-semibold">{stop.askedBy}</span>. It blocks every contact of this lead.
        </p>
      ) : null}
      <p className="mt-1 text-sm leading-relaxed">{text.body}</p>
      {everyChannel && (lead.doNotEmail || stop?.alsoDoNotEmail) ? (
        <p className="mt-1 text-sm leading-relaxed">It is also marked do not email.</p>
      ) : null}
      <p className="mt-1 text-sm leading-relaxed text-copy">
        {text.release}
        {kind === "dnc_phone_review" ? (
          <>
            {" "}
            <Link href={DNC_PHONE_REVIEW_HREF} className="font-semibold text-carbon underline underline-offset-2">
              Open Review
            </Link>
          </>
        ) : kind === "do_not_call" && lead.canClearDoNotCall ? (
          <>
            {" "}
            <Link href="/do-not-call" className="font-semibold text-carbon underline underline-offset-2" data-contact-stop-clear>
              Open Do Not Call
            </Link>
          </>
        ) : null}
      </p>
    </div>
  );
}

/**
 * R06: what a stopped channel shows where its action would be (the pinned
 * header's and the record's Call and Email), so the action reads as stopped
 * rather than missing. `CallButton` and `EmailButton` render nothing for such
 * a lead; the server refuses it anyway.
 */
export function StoppedAction({
  lead,
  channel,
}: {
  lead: Pick<LeadSummary, "doNotCall" | "outreachBlock" | "doNotEmail">;
  channel: "call" | "email";
}) {
  const kind = contactStopKind(lead);
  if (!kind || (channel === "call" && !stopsEveryChannel(kind))) return null;
  return (
    <span className="text-sm font-semibold text-stop" data-stopped-action={channel}>
      {channel === "call" ? "Call stopped" : "Email stopped"}
    </span>
  );
}
