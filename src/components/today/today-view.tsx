"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEntry } from "@/lib/lead-types";
import type { MeetingView } from "@/lib/meetings";
import type { TodayTasks } from "@/lib/task-summary";
import { DNC_PHONE_REVIEW_HREF } from "@/lib/outreach";
import { formatPhone } from "@/lib/phone";
import { easternDate, easternInstant, formatEasternDay, formatEasternTime } from "@/lib/time";
import {
  arrangeTodayWork,
  describeTodayDue,
  TODAY_SECTION_LABELS,
  TODAY_SECTIONS,
  todayRowsInOrder,
  type TodaySection,
  type TodayWork,
  type TodayWorkRow,
} from "@/lib/today-work";
import { CallButton } from "@/components/leads/click-to-call";
import { EmailButton } from "@/components/email/email-button";
import { FollowUpChip } from "@/components/leads/follow-up-chip";
import { OutcomeButtons } from "@/components/leads/outcome-buttons";
import { StateTag } from "@/components/leads/obligation-parts";
import { StatusTag } from "@/components/leads/status";
import { TodayMeetings } from "@/components/meetings/today-meetings";
import { leadHalfText, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import { useLeadChanges, usePendingUsers } from "@/components/workspace/live";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { TodayTasksSection, useHydrated } from "./today-tasks";
// Unit 8.4 (rep-workflow-fixes.md 4): the meeting's state, blockers and recovery on a Today row.
import { CheckCalendarButton, LeadMeetingState, MeetingBlockers } from "@/components/meetings/meeting-state-badge";
import { useLeadMeeting } from "@/components/meetings/meeting-calendar-context";
import { MissedInviteActions } from "@/components/meetings/pending-slot";

/**
 * Today (Run 4, R09; done rules second-walkthrough-runs.md R09 and
 * today-sections.md 2): the signed-in person's own work, in US Eastern time,
 * in this order: missed agreed times, upcoming agreed times, emails to send,
 * follow-up calls, first calls. All of it comes from one server function,
 * `todayWork` (src/server/today-work.ts); never from the imported due date.
 *
 * Each row: the organization (opens the slide-over), the contact, the phone,
 * what is owed, when it is due in Eastern time (and how late) with the
 * lead's own time under it (unit 3.15; lead-time.md 4), Call (and
 * Email for an email row), and the outcome buttons (R08). Logging an outcome
 * takes the lead's rows away at once and puts the focus on the next row
 * (R09-B); the server's next Today (the save's refresh) then replaces the
 * list, with whatever the outcome made owed (a callback at the agreed time,
 * an email to send) in its section.
 *
 * Each section's heading has its count, and the header has the overdue count
 * (the sidebar's Today entry shows the same number, live). Admins can switch
 * to the Everyone view, where each row names its owner and "Changed today"
 * shows the team's changes; a rep has no Everyone view.
 *
 * The browser's clock takes over after hydration (every 15 seconds), so an
 * upcoming agreed time turns missed, and a row turns late, without a refresh.
 * Today streams in its own Suspense boundary, so its controls are inert until
 * it has hydrated (a tap before then would be lost without a word).
 */

export function TodayView({
  work,
  pendingApprovals = null,
  tasks = null,
  viewerId = "",
  meetings = null,
  changes = null,
  pace = null,
}: {
  work: TodayWork;
  /** Admins only: people waiting for approval when the page rendered. */
  pendingApprovals?: number | null;
  /** Unit 3.1b: open tasks; here only the ones the sections above don't list. */
  tasks?: TodayTasks | null;
  viewerId?: string;
  /** Unit 5.6: the viewer's own meetings today, and cancellations awaiting their answer. */
  meetings?: MeetingView[] | null;
  /** Admins' Everyone view only: the team's changes today. */
  changes?: { today: string; changes: ChangeEntry[] } | null;
  /** Unit 4.5a: the goals block (the rep's pace and streak, or the team goal), rendered on the server. */
  pace?: React.ReactNode;
}) {
  const hydrated = useHydrated();
  const clock = useNow();
  const now = useMemo(() => new Date(clock ?? work.now), [clock, work.now]);
  const everyone = work.scope === "everyone";

  // R09-B: leads whose outcome was just logged here. Their rows go at once, and stay away only until the
  // server's next Today arrives (the save's own refresh, or a live one): from then on the server decides,
  // so the follow-up step the outcome started (a callback at the agreed time, an email to send) shows.
  const [logged, setLogged] = useState<{ work: TodayWork; leads: ReadonlySet<string> }>(() => ({ work, leads: new Set() }));
  const hiddenLeads = logged.work === work ? logged.leads : null;
  const focusKey = useRef<string | null>(null);

  const all = useMemo(() => todayRowsInOrder(work), [work]);
  const remaining = useMemo(() => (hiddenLeads ? all.filter((row) => !hiddenLeads.has(row.lead.id)) : all), [all, hiddenLeads]);
  const arranged = useMemo(() => {
    const goneFirstCalls = work.sections.first_calls.length - remaining.filter((r) => r.kind === "first_call").length;
    return arrangeTodayWork(remaining, now, { firstCallsTotal: work.counts.first_calls - goneFirstCalls });
  }, [remaining, now, work]);
  const ordered = useMemo(() => todayRowsInOrder(arranged), [arranged]);

  // The slide-over's Previous / Next follow Today's order; a lead logged in the panel moves it on.
  useRegisterLeadSequence(useMemo(() => [...new Set(ordered.map((r) => r.lead.id))], [ordered]));

  const onLogged = useCallback(
    (row: TodayWorkRow) => {
      const at = ordered.findIndex((r) => r.key === row.key);
      const next = ordered.slice(at + 1).find((r) => r.lead.id !== row.lead.id) ?? ordered.slice(0, Math.max(at, 0)).findLast((r) => r.lead.id !== row.lead.id);
      focusKey.current = next?.key ?? "none";
      setLogged((prev) => ({ work, leads: new Set(prev.work === work ? prev.leads : []).add(row.lead.id) }));
    },
    [ordered, work],
  );

  // After the render that took the rows away: the focus goes to the next row (or the first heading).
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const key = focusKey.current;
    if (!key) return;
    focusKey.current = null;
    const root = list.current;
    const target =
      key === "none"
        ? root?.querySelector<HTMLElement>("[data-today-heading]")
        : root?.querySelector<HTMLElement>(`[data-today-row="${CSS.escape(key)}"] [data-today-focus]`);
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  }, [logged]);

  // R02-C: a header count opens only its own rows (the agreed-time sections narrowed to callbacks or meetings).
  const [agreedOnly, setAgreedOnly] = useState<"callback" | "meeting" | null>(null);
  const shown = (section: TodaySection): TodayWorkRow[] =>
    agreedOnly && (section === "missed" || section === "upcoming")
      ? arranged.sections[section].filter((r) => r.kind === agreedOnly)
      : arranged.sections[section];

  const shownAbove = useMemo(() => new Set(all.flatMap((r) => (r.taskId ? [r.taskId] : []))), [all]);
  const who = work.owner ? `${work.owner.name} has` : everyone ? "The team has" : "You have";

  return (
    <div>
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2" data-tour="today-header">
        <div className="min-w-0">
          <h1 className="text-2xl leading-tight font-bold sm:text-3xl">Today</h1>
          <p className="mt-1.5 max-w-[65ch] text-base leading-relaxed text-copy">
            <span className="font-semibold text-carbon">{formatEasternDay(easternInstant(work.today, 12))}.</span>{" "}
            {arranged.overdue === 0 ? (
              <span data-today-overdue-count={0}>{who} nothing overdue.</span>
            ) : (
              <span data-today-overdue-count={arranged.overdue}>
                {who}{" "}
                <span className="font-semibold text-stop">
                  {arranged.overdue} overdue
                </span>
                .
              </span>
            )}{" "}
            <AgreedCounts agreed={arranged.agreed} only={agreedOnly} onPick={setAgreedOnly} /> Times are US Eastern (ET), with
            the lead&apos;s own time under each.
          </p>
        </div>
        {work.canSeeEveryone ? <ScopeSwitch everyone={everyone} filtered={Boolean(work.owner)} hydrated={hydrated} /> : null}
      </header>

      {pace}

      {pendingApprovals !== null ? <PendingApprovals initial={pendingApprovals} /> : null}

      <div ref={list} inert={!hydrated} className="mt-6 flex flex-col gap-6" data-today-work={work.scope} data-tour="today-work">
        {TODAY_SECTIONS.map((section) => (
          <TodaySectionList
            key={section}
            section={section}
            rows={shown(section)}
            count={section === "missed" || section === "upcoming" ? shown(section).length : arranged.counts[section]}
            narrowedTo={section === "missed" || section === "upcoming" ? agreedOnly : null}
            onShowAll={() => setAgreedOnly(null)}
            now={now}
            everyone={everyone}
            onLogged={onLogged}
          />
        ))}
      </div>

      {/* Unit 5.6: the viewer's meetings today (done rule meetings.md 4). */}
      {/* Unit 8.4: its scope is labelled beside the team's work. */}
      {meetings ? <TodayMeetings meetings={meetings} scope={work.scope} /> : null}

      {/* Unit 3.1b: open tasks not listed above (later ones, and ones that are neither a call nor an email). */}
      {tasks ? <TodayTasksSection data={tasks} viewerId={viewerId} shownAbove={shownAbove} /> : null}

      {changes ? <ChangedToday today={changes.today} initial={changes.changes} /> : null}
    </div>
  );
}

/**
 * Run 2 (R02-C): today's agreed times in the header, callbacks and meetings
 * counted apart ("1 callback · 1 meeting"). Each count opens only its own
 * rows: the agreed-time sections narrow to callbacks or to meetings (pressed
 * again, or "Show all agreed times", it shows both). A meeting is never
 * called a call.
 */
function AgreedCounts({
  agreed,
  only,
  onPick,
}: {
  agreed: TodayWork["agreed"];
  only: "callback" | "meeting" | null;
  onPick: (kind: "callback" | "meeting" | null) => void;
}) {
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const pick = (kind: "callback" | "meeting") => {
    onPick(only === kind ? null : kind);
    document.getElementById("today-missed")?.scrollIntoView({ block: "start" });
  };
  const style = (kind: "callback" | "meeting") =>
    `min-h-9 font-semibold text-carbon underline-offset-2 hover:underline ${only === kind ? "underline" : ""}`;
  return (
    <span data-today-agreed>
      Agreed times:{" "}
      <button type="button" onClick={() => pick("callback")} aria-pressed={only === "callback"} className={style("callback")} data-today-callbacks={agreed.callbacks}>
        {plural(agreed.callbacks, "callback")}
      </button>{" "}
      ·{" "}
      <button type="button" onClick={() => pick("meeting")} aria-pressed={only === "meeting"} className={style("meeting")} data-today-meetings={agreed.meetings}>
        {plural(agreed.meetings, "meeting")}
      </button>
      .
    </span>
  );
}

const EMPTY: Record<TodaySection, string> = {
  missed: "No missed agreed times.",
  upcoming: "No more callbacks or meetings at agreed times today.",
  emails: "No emails to send today.",
  calls: "No follow-up calls due today.",
  first_calls: "No leads waiting for a first call.",
};

function TodaySectionList({
  section,
  rows,
  count,
  now,
  everyone,
  onLogged,
  narrowedTo = null,
  onShowAll,
}: {
  section: TodaySection;
  rows: TodayWorkRow[];
  count: number;
  now: Date;
  everyone: boolean;
  onLogged: (row: TodayWorkRow) => void;
  /** R02-C: the header's count chosen, so only callbacks or only meetings are listed here. */
  narrowedTo?: "callback" | "meeting" | null;
  onShowAll?: () => void;
}) {
  const id = `today-${section}`;
  const urgent = section === "missed" && count > 0;
  return (
    <section aria-labelledby={id} className="rounded-panel bg-sheet p-4 sm:p-5" data-today-section={section}>
      <h2
        id={id}
        tabIndex={-1}
        data-today-heading
        className={`text-lg font-bold outline-none ${urgent ? "text-stop" : ""}`}
      >
        {TODAY_SECTION_LABELS[section]} <span data-today-count={count}>({count})</span>
      </h2>
      {narrowedTo ? (
        <p className="mt-1 text-sm text-copy" data-today-narrowed={narrowedTo}>
          Showing {narrowedTo === "callback" ? "callbacks" : "meetings"} only.{" "}
          <button type="button" onClick={onShowAll} className="min-h-9 font-semibold text-carbon underline underline-offset-2">
            Show all agreed times
          </button>
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-copy">{EMPTY[section]}</p>
      ) : (
        <ul aria-label={TODAY_SECTION_LABELS[section]} className="mt-2 divide-y divide-ruling">
          {rows.map((row) => (
            <TodayRow key={row.key} row={row} now={now} everyone={everyone} onLogged={onLogged} />
          ))}
        </ul>
      )}
      {section === "first_calls" && count > rows.length ? (
        <p className="mt-2 text-sm text-copy">
          Showing the {rows.length} oldest of {count}. Log an outcome on these to see the next ones.
        </p>
      ) : null}
    </section>
  );
}

function TodayRow({
  row,
  now,
  everyone,
  onLogged,
}: {
  row: TodayWorkRow;
  now: Date;
  everyone: boolean;
  onLogged: (row: TodayWorkRow) => void;
}) {
  const { openLead } = useWorkspace();
  const { lead } = row;
  const due = row.dueAt ? describeTodayDue(row.dueAt, now) : null;
  const zone = useLeadZone(lead);
  // The lead's own time under the Eastern one (lead-time.md 4, eastern-times.md 1): reps call across US zones.
  const forLead = row.dueAt ? leadHalfText(row.dueAt, zone, false) : null;
  // Unit 8.4: a Meeting booked lead's meeting state (one derivation, src/lib/meeting-state.ts).
  const meeting = useLeadMeeting(lead, now);
  // Unit 8.4: no Prepare invite while the company calendar can't take it (the blocker says why); Add email stays.
  const inviteHeld = Boolean(row.invite && lead.workingEmail?.trim() && meeting.blockers.some((b) => b.kind === "calendar"));
  return (
    <li className="py-3" data-today-row={row.key} data-lead-row={lead.id} data-overdue={row.overdue ? "true" : undefined}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => openLead(lead.id)}
            className="text-left text-base font-semibold wrap-break-word underline-offset-2 hover:underline"
            data-today-focus
          >
            {lead.organizationName}
          </button>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[0.9375rem] text-copy">
            <span className="wrap-break-word">{lead.personName ?? "No contact name"}</span>
            <span aria-hidden="true">·</span>
            {lead.phone ? (
              <span className="font-semibold text-carbon tabular-nums" data-contact="phone">
                {formatPhone(lead.phone)}
              </span>
            ) : (
              <span>No phone</span>
            )}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.9375rem]">
            <span className="wrap-break-word" data-today-owed>
              {row.owed}
            </span>
            {row.followUp ? <FollowUpChip /> : null}
            <StatusTag status={lead.status} className="text-sm text-copy" />
            {lead.obligation ? <StateTag state={lead.obligation.state} /> : null}
            {/* Unit 8.4: the meeting's state beside Meeting booked. */}
            <LeadMeetingState lead={lead} now={now} />
          </p>
          <p className="mt-0.5 text-[0.9375rem]" data-today-due>
            {due ? (
              <>
                <span className={row.overdue ? "font-semibold text-stop" : "font-semibold"}>
                  {row.kind === "callback" || row.kind === "meeting" ? "Agreed for " : row.invite ? "Invite due " : "Due "}
                  {due.at}
                </span>
                {due.late ? <span className="font-semibold text-stop"> · {due.late}</span> : null}
                <span data-zone-time="lead" className="block text-sm text-copy">
                  {forLead}
                </span>
              </>
            ) : (
              <span className="text-copy">No call on record yet</span>
            )}
          </p>
          {/* Run 2 (R02): the meeting's own time, apart from the invitation's deadline. */}
          {row.appointmentAt ? (
            <p className="mt-0.5 text-[0.9375rem] text-copy" data-today-appointment>
              Meeting {describeTodayDue(row.appointmentAt, now).at}
            </p>
          ) : null}
          {/* Run 2 (R01): the email can't go yet. Run 3: the repair is the row's own "Add email" (or "Confirm this
              address") beside Call, the same dialog as Emails due's. */}
          {/* Unit 8.4: a pending meeting's blockers are listed together below instead. */}
          {row.blocker && meeting.blockers.length === 0 ? (
            <p className="mt-0.5 text-[0.9375rem]" data-today-blocker={row.blocker}>
              <span className="font-semibold text-stop">
                {row.blocker === "do_not_email"
                  ? "Do not email."
                  : lead.publishedEmailCandidate?.trim()
                    ? "Only a published address, not confirmed yet."
                    : "No working email."}
              </span>
            </p>
          ) : null}
          {/* Unit 8.4: every current blocker on a pending meeting's invite (the address, the company calendar). */}
          {meeting.blockers.length ? <MeetingBlockers blockers={meeting.blockers} lead={lead} addressButton={false} /> : null}
          {everyone ? (
            <p className="mt-0.5 text-sm text-copy" data-today-owner>
              Owner: {row.ownerName ?? "Nobody"}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {/* No Call for a do-not-call lead (never listed here), a lead with no phone, or one paused by a
              do-not-call phone match (unit 2.3c): that one says why. */}
          {lead.outreachBlock === "dnc_phone_review" ? (
            <Link
              href={DNC_PHONE_REVIEW_HREF}
              data-outreach-block={lead.outreachBlock}
              className="inline-flex min-h-11 items-center rounded-chip border border-stop px-4 text-sm font-semibold text-stop"
            >
              Outreach paused: see Review
            </Link>
          ) : (
            <>
              <CallButton lead={lead} />
              {/* Run 3: an invitation's action is Prepare invite; a missing address is "Add email" (EmailButton). */}
              {(row.kind === "email" || row.emailStep) && !inviteHeld ? (
                <EmailButton
                  lead={lead}
                  step={row.emailStep ? { ...row.emailStep, ...(row.invite ? { invite: true, meetingAt: row.appointmentAt, now } : {}) } : null}
                  aiDraftReady={row.emailStep?.aiDraftReady}
                />
              ) : null}
            </>
          )}
        </div>
      </div>
      <div className="mt-2">
        {/* Unit 8.4: an unconfirmed meeting whose start has passed offers Verify outcome and Reschedule, not the
            generic call outcomes; one waiting for verification can be checked with the calendar. */}
        {meeting.state === "needs_verification" ? (
          <div className="mb-2">
            <CheckCalendarButton leadId={lead.id} />
          </div>
        ) : null}
        {meeting.recovery ? (
          <div data-today-recovery>
            <MissedInviteActions lead={{ ...lead, canEdit: true }} />
          </div>
        ) : (
          <OutcomeButtons
            lead={{ ...lead, canEdit: true }}
            noteField="toggle"
            label={`Log the outcome for ${lead.organizationName}`}
            onLogged={() => onLogged(row)}
          />
        )}
      </div>
    </li>
  );
}

/**
 * Mine and Everyone for admins: links, so the choice is in the URL
 * (`?tasks=everyone`, as the admin digest links it). Filtered to one person
 * (`&owner=`), neither is current; Everyone clears the filter.
 */
function ScopeSwitch({ everyone, filtered, hydrated }: { everyone: boolean; filtered: boolean; hydrated: boolean }) {
  const mine = !everyone;
  const all = everyone && !filtered;
  const base = `inline-flex min-h-10 items-center rounded-chip px-3 text-sm font-semibold ${hydrated ? "" : "opacity-60"}`;
  const waiting = hydrated ? {} : { "aria-disabled": true, tabIndex: -1 };
  return (
    <nav aria-label="Whose work" className="flex shrink-0 gap-1 rounded-chip border border-ruling p-0.5" data-today-scope data-tour="today-scope">
      <Link
        href="/today"
        scroll={false}
        aria-current={mine ? "page" : undefined}
        {...waiting}
        className={`${base} ${mine ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
      >
        Mine
      </Link>
      <Link
        href="/today?tasks=everyone"
        scroll={false}
        aria-current={all ? "page" : undefined}
        {...waiting}
        className={`${base} ${all ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
      >
        Everyone
      </Link>
    </nav>
  );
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

/** Admins' Everyone view: the team's status changes and notes today, streaming in live. */
function ChangedToday({ today, initial }: { today: string; initial: ChangeEntry[] }) {
  const [streamed, setStreamed] = useState<ChangeEntry[]>([]);
  useLeadChanges(
    useCallback(
      (event) => {
        if (easternDate(new Date(event.change.at)) !== today) return;
        // Instantly's email events stay on the lead's timeline (as the server leaves them out).
        if (event.change.kind === "instantly_event") return;
        // Unit 3.5: a comment isn't a change to the lead (comments.md rule 6).
        if (event.change.kind === "comment") return;
        setStreamed((list) => (list.some((c) => c.id === event.change.id) ? list : [event.change, ...list].slice(0, 40)));
      },
      [today],
    ),
  );
  const changes = useMemo(() => {
    const byId = new Map<string, ChangeEntry>();
    for (const c of [...streamed, ...initial]) if (!byId.has(c.id)) byId.set(c.id, c);
    return [...byId.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40);
  }, [streamed, initial]);
  const streamedIds = useMemo(() => new Set(streamed.map((c) => c.id)), [streamed]);
  return (
    <section aria-labelledby="changes-title" className="mt-6 rounded-panel bg-sheet p-4 sm:p-5" data-changed-today>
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
  // Unit 3.6: files on the lead.
  else if (change.kind === "file_added") what = <>added a file to</>;
  else if (change.kind === "file_removed") what = <>removed a file from</>;
  // Unit 6.1: a workflow rule's action (a notification, a task or a tag).
  else if (change.kind === "workflow_rule") what = <>ran a workflow rule on</>;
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
