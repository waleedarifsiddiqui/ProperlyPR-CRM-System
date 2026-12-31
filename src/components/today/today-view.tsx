"use client";

import { useCallback, useMemo, useState } from "react";
import type { ChangeEntry, LeadSummary, TodayData } from "@/lib/lead-types";
import type { TodayTasks } from "@/lib/task-summary";
import { DNC_PHONE_REVIEW_HREF } from "@/lib/outreach";
import { formatPhone } from "@/lib/phone";
import { CLOSED_STATUSES, statusLabel } from "@/lib/statuses";
import { describeDue, easternDate, easternInstant, easternParts, formatEasternDay, formatEasternTime } from "@/lib/time";
import { CallButton } from "@/components/leads/click-to-call";
import { StatusLamp, StatusTag } from "@/components/leads/status";
import { TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import Link from "next/link";
import { useFlashKey, useLeadChanges, useLiveLeads, usePendingUsers } from "@/components/workspace/live";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { TodayTasksSection } from "./today-tasks";
import { TodayMeetings } from "@/components/meetings/today-meetings";
import type { MeetingView } from "@/lib/meetings";

/**
 * Today, in US Eastern time: the day rail (agreed call-backs and meetings
 * placed on the working day, with a pink Now line; each one also shows the
 * agreed time in the lead's zone and the viewer's, unit 3.0), calls due today without a
 * time, overdue follow-ups, and what changed today across the team, which
 * streams in live. Since unit 3.1b, open tasks (in Pakistan time) near the
 * top: today-tasks.tsx.
 */

const DAY_START = 8;
const DAY_END = 19;

function isOpen(lead: LeadSummary) {
  return !lead.doNotCall && !CLOSED_STATUSES.has(lead.status);
}

/**
 * For admins: how many people are waiting for approval, live, with a link to
 * Settings → Users. Renders nothing when nobody is waiting.
 */
function PendingApprovals({ initial }: { initial: number }) {
  const count = usePendingUsers(initial) ?? 0;
  if (count <= 0) return null;
  return (
    <aside
      aria-label="Waiting for approval"
      className="mt-4 flex flex-col gap-2 rounded-panel border border-ruling bg-sheet px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="text-[0.9375rem]">
        <span className="font-semibold" data-pending-count={count}>
          {count === 1 ? "1 person is" : `${count} people are`}
        </span>{" "}
        waiting for approval to use the CRM.
      </p>
      <Link
        href="/settings/users"
        className="inline-flex min-h-10 shrink-0 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus"
      >
        Review sign-ups
      </Link>
    </aside>
  );
}

export function TodayView({
  data,
  scope,
  pendingApprovals = null,
  tasks = null,
  viewerId = "",
  meetings = null,
}: {
  data: TodayData;
  scope: "team" | "mine";
  /** Admins only: people waiting for approval when the page rendered. */
  pendingApprovals?: number | null;
  /** Unit 3.1b: the viewer's open tasks (or, for an admin who asked, everyone's). */
  tasks?: TodayTasks | null;
  viewerId?: string;
  /** Unit 5.6: the viewer's own meetings today, and cancellations awaiting their answer. */
  meetings?: MeetingView[] | null;
}) {
  const now = useNow();
  const agreed = useLiveLeads(data.agreed, isOpen, { addNew: false });
  const dueToday = useLiveLeads(data.dueToday, isOpen, { addNew: false });
  const overdue = useLiveLeads(data.overdue, isOpen, { addNew: false });
  const [streamed, setStreamed] = useState<ChangeEntry[]>([]);

  useLeadChanges(
    useCallback(
      (event) => {
        if (easternDate(new Date(event.change.at)) !== data.today) return;
        // Instantly's email events stay on the lead's timeline (as getToday leaves them out).
        if (event.change.kind === "instantly_event") return;
        setStreamed((list) => (list.some((c) => c.id === event.change.id) ? list : [event.change, ...list].slice(0, 40)));
      },
      [data.today],
    ),
  );

  const changes = useMemo(() => {
    const byId = new Map<string, ChangeEntry>();
    for (const c of [...streamed, ...data.changes]) if (!byId.has(c.id)) byId.set(c.id, c);
    return [...byId.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40);
  }, [streamed, data.changes]);
  const streamedIds = useMemo(() => new Set(streamed.map((c) => c.id)), [streamed]);

  const who = scope === "team" ? "The team has" : "You have";
  const summary = [
    agreed.length === 0
      ? `${who} no calls at agreed times today`
      : `${who} ${agreed.length} ${agreed.length === 1 ? "call" : "calls"} at agreed times today`,
    dueToday.length ? ` and ${dueToday.length} more due` : "",
    ".",
    overdue.length ? ` ${overdue.length} ${overdue.length === 1 ? "follow-up is" : "follow-ups are"} overdue.` : " Nothing is overdue.",
  ].join("");

  const nowMs = now ?? null;
  const nextUp = nowMs
    ? agreed.find((l) => new Date(l.agreedTime!).getTime() >= nowMs - 15 * 60_000)
    : agreed[0];

  return (
    <div>
      <header>
        <h1 className="text-2xl leading-tight font-bold sm:text-3xl">Today</h1>
        <p className="mt-1.5 max-w-[65ch] text-base leading-relaxed text-copy">
          <span className="font-semibold text-carbon">{formatEasternDay(easternInstant(data.today, 12))}.</span> {summary}
        </p>
      </header>

      {pendingApprovals !== null ? <PendingApprovals initial={pendingApprovals} /> : null}

      {nextUp ? <NextUp lead={nextUp} now={nowMs} /> : null}

      {/* Unit 5.6: the viewer's meetings today (done rule meetings.md 4). */}
      {meetings ? <TodayMeetings meetings={meetings} /> : null}

      {/* Unit 3.1b: open tasks, overdue first (done rule tasks.md 2). */}
      {tasks ? <TodayTasksSection data={tasks} viewerId={viewerId} /> : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <section aria-labelledby="rail-title" className="rounded-panel bg-sheet p-4 sm:p-5">
            <h2 id="rail-title" className="text-lg font-bold">
              Agreed times
            </h2>
            <p className="text-sm text-copy">
              Call-backs and meetings set for today, placed on Eastern time. Each shows the lead&apos;s time first, then yours.
            </p>
            <DayRail leads={agreed} today={data.today} now={nowMs} />
          </section>

          <section aria-labelledby="due-title" className="rounded-panel bg-sheet p-4 sm:p-5">
            <h2 id="due-title" className="text-lg font-bold">
              Due today
            </h2>
            {dueToday.length === 0 ? (
              <p className="mt-2 text-sm text-copy">Nothing else is due today. Overdue follow-ups are next to work through.</p>
            ) : (
              <ul className="mt-2 divide-y divide-ruling">
                {dueToday.map((lead) => (
                  <LeadLine key={lead.id} lead={lead} today={data.today} />
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <section aria-labelledby="overdue-title" className="rounded-panel bg-sheet p-4 sm:p-5">
            <h2 id="overdue-title" className="text-lg font-bold">
              Overdue follow-ups
            </h2>
            {overdue.length === 0 ? (
              <p className="mt-2 text-sm text-copy">No overdue follow-ups.</p>
            ) : (
              <ul className="mt-2 divide-y divide-ruling">
                {overdue.map((lead) => (
                  <LeadLine key={lead.id} lead={lead} today={data.today} />
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="changes-title" className="rounded-panel bg-sheet p-4 sm:p-5">
            <h2 id="changes-title" className="text-lg font-bold">
              Changed today
            </h2>
            <p className="text-sm text-copy">Status changes and notes from the whole team, as they happen.</p>
            {changes.length === 0 ? (
              <p className="mt-3 text-sm text-copy">No changes yet today.</p>
            ) : (
              <ol aria-label="Changes today" className="mt-2 divide-y divide-ruling">
                {changes.map((change) => (
                  <ChangeLine key={change.id} change={change} fresh={streamedIds.has(change.id)} />
                ))}
              </ol>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function minutesOf(iso: string): number {
  const p = easternParts(new Date(iso));
  return p.hour * 60 + p.minute;
}

type RailEntry =
  | { kind: "hour"; minute: number; hour: number; empty: boolean }
  | { kind: "lead"; minute: number; lead: LeadSummary }
  | { kind: "now"; minute: number };

/** The working day as a list: hour marks, agreed times in order, and the Now line. */
function DayRail({ leads, today, now }: { leads: LeadSummary[]; today: string; now: number | null }) {
  const leadMinutes = leads.map((l) => minutesOf(l.agreedTime!));
  const first = Math.min(DAY_START, ...leadMinutes.map((m) => Math.floor(m / 60)));
  const last = Math.max(DAY_END, ...leadMinutes.map((m) => Math.floor(m / 60)));
  const nowMinute = now && easternDate(new Date(now)) === today ? minutesOf(new Date(now).toISOString()) : null;

  const entries: RailEntry[] = [];
  for (let hour = first; hour <= last; hour++) {
    const empty = !leadMinutes.some((m) => Math.floor(m / 60) === hour) && !(nowMinute !== null && Math.floor(nowMinute / 60) === hour);
    entries.push({ kind: "hour", minute: hour * 60, hour, empty });
  }
  leads.forEach((lead, i) => entries.push({ kind: "lead", minute: leadMinutes[i], lead }));
  if (nowMinute !== null) entries.push({ kind: "now", minute: nowMinute });
  const order = { hour: 0, now: 1, lead: 2 } as const;
  entries.sort((a, b) => a.minute - b.minute || order[a.kind] - order[b.kind]);

  if (leads.length === 0) {
    return (
      <p className="mt-3 text-sm text-copy">
        No call-backs or meetings at agreed times today. When you agree a time with a lead, it shows up here.
      </p>
    );
  }

  return (
    <ol aria-label="Agreed times today" className="mt-3">
      {entries.map((entry) => {
        if (entry.kind === "hour") {
          return (
            <li
              key={`h${entry.hour}`}
              aria-hidden="true"
              className={`flex items-center gap-3 py-1 ${entry.empty ? "max-lg:hidden" : ""}`}
            >
              <span className="w-12 shrink-0 text-right text-xs text-copy tabular-nums">
                {formatEasternTime(easternInstant(today, entry.hour)).replace(":00", "")}
              </span>
              <span className="h-px flex-1 bg-ruling" />
            </li>
          );
        }
        if (entry.kind === "now") {
          return (
            <li key="now" className="flex items-center gap-3 py-1" data-now-line>
              <span className="w-12 shrink-0 text-right text-xs font-bold text-slip tabular-nums">Now</span>
              <span className="relative h-0.5 flex-1 rounded-full bg-slip">
                <span aria-hidden="true" className="absolute top-1/2 -left-1 size-2.5 -translate-y-1/2 rounded-full bg-slip" />
              </span>
              <span className="sr-only">It is now {formatEasternTime(new Date(now!))} Eastern.</span>
            </li>
          );
        }
        const past = nowMinute !== null && entry.minute < nowMinute - 15;
        return <RailLead key={entry.lead.id} lead={entry.lead} past={past} />;
      })}
    </ol>
  );
}

function RailLead({ lead, past }: { lead: LeadSummary; past: boolean }) {
  const { openLead } = useWorkspace();
  const flashKey = useFlashKey(lead.id);
  const zone = useLeadZone(lead);
  return (
    <li key={flashKey} className={`flex items-stretch gap-3 py-1 ${flashKey ? "animate-flash rounded-chip" : ""}`}>
      {/* Where it sits on the Eastern ruler; the card says the time in the lead's zone and the viewer's (unit 3.0). */}
      <span
        aria-hidden="true"
        title="Eastern time"
        className={`w-12 shrink-0 pt-2 text-right text-sm tabular-nums ${past ? "text-copy" : "font-semibold"}`}
      >
        {formatEasternTime(lead.agreedTime!).replace(" AM", "a").replace(" PM", "p")}
      </span>
      <button
        type="button"
        onClick={() => openLead(lead.id)}
        className={`flex min-w-0 flex-1 items-center gap-3 rounded-chip border border-ruling px-3 py-2 text-left hover:border-copy ${past ? "opacity-70" : ""}`}
      >
        <StatusLamp status={lead.status} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold">{lead.organizationName}</span>
          <span className="block truncate text-sm text-copy">
            {statusLabel(lead.status)}
            {lead.personName ? `, ${lead.personName}` : ""}
          </span>
          {/* Unit 3.0: the agreed time in the lead's zone first, then the viewer's. */}
          <span className="block text-sm text-copy" data-rail-agreed>
            <TwoZoneTime instant={lead.agreedTime!} zone={zone} leadClassName="font-semibold text-carbon" />
          </span>
        </span>
        <span className="shrink-0 text-sm text-copy tabular-nums max-sm:hidden">{formatPhone(lead.phone)}</span>
      </button>
    </li>
  );
}

/** The next agreed time, with the actions a rep needs to make the call. */
function NextUp({ lead, now }: { lead: LeadSummary; now: number | null }) {
  const { openLead } = useWorkspace();
  const zone = useLeadZone(lead);
  const at = new Date(lead.agreedTime!).getTime();
  const minutes = now ? Math.round((at - now) / 60_000) : null;
  const when =
    minutes === null ? "at" : minutes <= 0 ? "now, agreed for" : minutes < 60 ? `in ${minutes} min, at` : "at";
  return (
    <section
      aria-label="Next up"
      className="mt-5 flex flex-col gap-3 rounded-panel border-l-4 border-slip bg-sheet p-4 sm:flex-row sm:items-center sm:p-5"
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm text-copy" data-next-up-when>
          Next up {when}{" "}
          {/* Unit 3.0: the lead's zone first, then the viewer's. */}
          <TwoZoneTime instant={lead.agreedTime!} zone={zone} leadClassName="font-semibold text-carbon" />
        </p>
        <p className="mt-0.5 text-xl leading-tight font-bold break-words">{lead.organizationName}</p>
        <p className="mt-0.5 text-[0.9375rem] text-copy">
          <StatusTag status={lead.status} className="text-carbon" />
          {lead.personName ? `, ${lead.personName}` : ""}
          {lead.nextStep ? `. ${lead.nextStep}` : ""}
        </p>
        {/* The number as plain text, for anyone who dials by hand. */}
        {lead.phone ? (
          <p className="mt-1 text-base font-semibold tracking-wide tabular-nums" data-contact="phone">
            {formatPhone(lead.phone)}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:max-w-88 sm:justify-end">
        {/* Today never lists do-not-call leads; CallButton shows nothing for them or for a
            lead with no phone, and the server refuses them (unit 2.6, done rules 2 and 5).
            Outreach paused (phone matches a do-not-call lead, unit 2.3c): no Call, and why. */}
        {lead.phone && !lead.outreachBlock ? (
          <CallButton lead={lead} />
        ) : lead.outreachBlock === "dnc_phone_review" ? (
          <Link
            href={DNC_PHONE_REVIEW_HREF}
            data-outreach-block={lead.outreachBlock}
            className="inline-flex min-h-11 items-center rounded-chip border border-stop px-4 text-sm font-semibold text-stop"
          >
            Outreach paused: see Review
          </Link>
        ) : null}
        <button
          type="button"
          onClick={() => openLead(lead.id)}
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:border-copy"
        >
          Open
        </button>
      </div>
    </section>
  );
}

function LeadLine({ lead, today }: { lead: LeadSummary; today: string }) {
  const { openLead } = useWorkspace();
  const flashKey = useFlashKey(lead.id);
  const overdue = lead.dueDate !== null && lead.dueDate < today;
  return (
    <li key={flashKey} className={flashKey ? "animate-flash" : ""}>
      <button
        type="button"
        onClick={() => openLead(lead.id)}
        className="flex w-full items-start gap-3 rounded-chip px-1 py-2.5 text-left hover:bg-pad"
      >
        <StatusLamp status={lead.status} className="mt-1.5" />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold break-words">{lead.organizationName}</span>
          <span className="block truncate text-sm text-copy">
            {statusLabel(lead.status)}
            {lead.nextStep ? `. ${lead.nextStep}` : ""}
          </span>
        </span>
        <span className="shrink-0 text-right text-sm">
          {lead.dueDate ? (
            <span className={`block ${overdue ? "font-semibold text-stop" : "text-copy"}`}>{describeDue(lead.dueDate, today)}</span>
          ) : null}
          <span className="block text-copy">{lead.assignedRepName ?? "Unassigned"}</span>
        </span>
      </button>
    </li>
  );
}

function ChangeLine({ change, fresh }: { change: ChangeEntry; fresh: boolean }) {
  const { openLead } = useWorkspace();
  // A JustCall change has no author: name its source, as the lead's timeline does.
  // N8N's changes carry "N8N (workflow name)" as their author (unit 2.5).
  // Instantly's (unit 2.7) carry "Instantly".
  const who =
    change.actorName ??
    (change.source === "justcall"
      ? "JustCall"
      : change.source === "n8n"
        ? "N8N"
        : change.source === "instantly"
          ? "Instantly"
          : change.source === "crm"
            ? "CRM (automatic)"
            : "The CRM");
  let what: React.ReactNode;
  if (change.kind === "note") what = <>added a note to</>;
  else if (change.kind === "dne_cleared") what = <>cleared do not email on</>;
  else if (change.kind === "assignment") what = <>changed the rep of</>;
  else if (change.kind === "edit") what = <>edited the details of</>;
  else if (change.kind === "trashed") what = <>moved to Trash:</>;
  else if (change.kind === "restored") what = <>restored from Trash:</>;
  else if (change.kind === "dnc_cleared") what = <>cleared do not call on</>;
  else if (change.kind === "justcall_export") what = <>exported to JustCall:</>;
  else if (change.kind === "justcall_call") what = <>started a JustCall call to</>;
  else if (change.kind === "instantly_campaign_add") what = <>added to an Instantly campaign:</>;
  else if (change.kind === "email_sent") what = <>sent an email to</>;
  else if (change.kind === "instantly_reply_sent") what = <>replied through Instantly to</>;
  // Unit 5.4: an email that reached the shared mailbox (the author is its sender).
  else if (change.kind === "email_received") what = <>replied by email to</>;
  else if (change.kind === "outreach_removed") what = <>took out of outreach (JustCall or Instantly):</>;
  // Unit 2.16: JustCall's Sales Dialer campaigns.
  else if (change.kind === "dialer_campaign_added") what = <>added to a Sales Dialer campaign:</>;
  else if (change.kind === "dialer_campaign_removed") what = <>took out of a Sales Dialer campaign:</>;
  // Unit 3.1a: tasks on the lead.
  else if (change.kind === "task_created") what = <>added a task to</>;
  else if (change.kind === "task_completed") what = <>completed a task on</>;
  else if (change.kind === "task_edited") what = <>changed a task on</>;
  else if (change.kind === "task_deleted") what = <>deleted a task on</>;
  else if (change.kind === "task_cancelled") what = <>cancelled open tasks (do not call) on</>;
  // Unit 3.7a-1: the follow-up system's rows (by "CRM (automatic)").
  else if (change.kind === "track_started") what = <>started a follow-up on</>;
  else if (change.kind === "track_step") what = <>set the next follow-up step on</>;
  else if (change.kind === "track_ended") what = <>ended the follow-up on</>;
  // Unit 5.6: a meeting moved, cancelled or its outcome logged.
  else if (change.kind === "meeting") what = <>updated a meeting with</>;
  else if (change.kind === "status_change" && change.fromStatus === change.toStatus) what = <>logged an outcome again on</>;
  else if (change.fromStatus === null) what = <>added</>;
  else what = <>moved</>;
  // A follow-up row that moved the lead (to Nurture or Closed for now) names where, like a status change.
  const moved = change.fromStatus !== change.toStatus && change.fromStatus !== null;
  const showsStatus = change.kind === "status_change" || (moved && change.kind.startsWith("track_"));
  return (
    <li className={`py-2.5 ${fresh ? "animate-flash" : ""}`} data-change-id={change.id}>
      <p className="text-[0.9375rem] leading-snug">
        <span className="font-semibold">{who}</span> {what}{" "}
        <button
          type="button"
          onClick={() => openLead(change.leadId)}
          className="font-semibold underline-offset-2 hover:underline"
        >
          {change.organizationName}
        </button>
        {showsStatus ? (
          <>
            {" "}
            {change.kind === "status_change" && change.fromStatus === change.toStatus ? "as" : "to"}{" "}
            <StatusTag status={change.toStatus} className="align-middle font-semibold" />
          </>
        ) : null}
        {change.kind === "assignment" && change.note ? <span className="text-copy">: {change.note}</span> : null}
      </p>
      {change.kind === "note" && change.note ? (
        <p className="mt-1 line-clamp-2 text-sm text-copy">{change.note}</p>
      ) : null}
      <p className="mt-0.5 text-xs text-copy">
        <time dateTime={change.at}>{formatEasternTime(change.at)} ET</time>
      </p>
    </li>
  );
}
