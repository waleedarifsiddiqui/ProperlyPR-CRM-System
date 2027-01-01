"use client";

import { startTransition, useId, useState, useSyncExternalStore } from "react";
import { endRampAction, setCelebrationsAction, setGoalAction, setLeaderboardMetricAction, setRampAction } from "@/app/actions/goals";
import { useToast } from "@/components/workspace/toasts";
import {
  formatGoalNumber,
  GOAL_METRIC_INFO,
  GOAL_METRICS,
  parseGoalTarget,
  type GoalCellView,
  type GoalMetric,
  type GoalsSettingsRow,
  type GoalsSettingsView,
  type RampView,
} from "@/lib/goals";
import { parseRampWeeks, RAMP_MAX_WEEKS } from "@/lib/goal-ramps";
import { addDays, formatEasternMoment, formatLongDate } from "@/lib/time";

/**
 * Settings → "Goals and quotas" (unit 4.5a; done rules docs/done/reporting.md
 * 11 and 13). Admins only: the page decides, and every action checks again.
 *
 * One block per row (the team first, then each active rep) with the four
 * goals: the goal in force, "since <date>", Edit (inline: type a number and
 * Save; empty removes the goal) and History (every change, newest first,
 * with the date it applies from and who set it). A save adds a new row
 * applying from today (US Eastern); nothing old is edited, so past periods
 * keep the goal they had. Below, the leaderboard's default metric.
 *
 * Unit 4.5b (reporting.md 15 and 16): each rep's row has a "Ramp goal" line:
 * the ramp in force ("Ramp goal (week 2 of 6)") or coming, End ramp, and Set
 * a ramp (start date, default the rep's approval date, else today; weeks;
 * a reduced target per metric). At the bottom, the celebrations switch.
 */
export function GoalsCard({ initial }: { initial: GoalsSettingsView }) {
  const id = useId();
  const [view, setView] = useState(initial);
  return (
    <section
      id="goals"
      aria-labelledby={`${id}-title`}
      className="min-w-0 scroll-mt-4 rounded-panel bg-sheet px-5 py-4 md:col-span-2"
      data-goals-card
    >
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Goals and quotas
      </h2>
      <p className="mt-1 max-w-[75ch] text-[0.9375rem] leading-relaxed text-copy">
        Set each rep&apos;s goals and the team&apos;s. Reps see their own pace on Today; they can&apos;t change goals. A change
        applies from today (US Eastern) and the old goal stays in the history, so past weeks and months keep the goal they had.
        Days, weeks (Monday to Sunday) and months are US Eastern.
      </p>
      {view.rows.length === 1 ? (
        <p className="mt-2 text-sm text-copy">No active reps yet: approve reps on Settings → Users to give them goals.</p>
      ) : null}
      <ul className="mt-3 divide-y divide-ruling">
        {view.rows.map((row) => (
          <GoalRow key={row.userId ?? "team"} row={row} today={view.today} onSaved={setView} />
        ))}
      </ul>
      <LeaderboardDefault current={view.leaderboardMetric} onSaved={setView} />
      <CelebrationsSwitch on={view.celebrationsEnabled} onSaved={setView} />
    </section>
  );
}

function GoalRow({ row, today, onSaved }: { row: GoalsSettingsRow; today: string; onSaved: (view: GoalsSettingsView) => void }) {
  return (
    <li className="py-3" data-goal-row={row.userId ?? "team"}>
      <h3 className="font-semibold break-words">{row.scope === "team" ? "Team (all reps together)" : row.name}</h3>
      <div className="mt-2 grid grid-cols-2 gap-2 lg:grid-cols-4">
        {GOAL_METRICS.map((metric) => (
          <GoalCell key={metric} row={row} metric={metric} cell={row.cells[metric]} today={today} onSaved={onSaved} />
        ))}
      </div>
      {row.scope === "rep" ? <RampLine row={row} today={today} onSaved={onSaved} /> : null}
    </li>
  );
}

function targetText(metric: GoalMetric, target: number | null): string {
  if (target === null) return "No goal";
  const info = GOAL_METRIC_INFO[metric];
  return info.money ? formatGoalNumber(metric, target) : `${formatGoalNumber(metric, target)} ${target === 1 ? info.one : info.many}`;
}

function GoalCell({
  row,
  metric,
  cell,
  today,
  onSaved,
}: {
  row: GoalsSettingsRow;
  metric: GoalMetric;
  cell: GoalCellView;
  today: string;
  onSaved: (view: GoalsSettingsView) => void;
}) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const info = GOAL_METRIC_INFO[metric];
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const who = row.scope === "team" ? "the team" : row.name;

  function startEdit() {
    setValue(cell.target === null ? "" : String(cell.target));
    setProblem(null);
    setEditing(true);
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseGoalTarget(metric, value);
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    if (parsed.target === cell.target) {
      setEditing(false);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof setGoalAction>>;
      try {
        result = await setGoalAction({ scope: row.scope, userId: row.userId, metric, target: value });
      } catch {
        result = { ok: false, error: "The goal wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setEditing(false);
      onSaved(result.data);
      toast({
        message:
          parsed.target === null
            ? `${info.label} goal removed for ${who} from today.`
            : `${info.label} for ${who}: ${targetText(metric, parsed.target)} from today.`,
      });
    });
  }

  return (
    <div className="min-w-0 rounded-chip border border-ruling px-3 py-2" data-goal-cell={metric} data-goal-target={cell.target ?? "none"}>
      <p className="text-sm text-copy">{info.label}</p>
      {editing ? (
        <form onSubmit={onSubmit} noValidate aria-label={`${info.label} for ${who}`} className="mt-1">
          <label htmlFor={`${id}-target`} className="sr-only">
            {info.label} for {who}
          </label>
          <input
            id={`${id}-target`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            autoFocus
            value={value}
            placeholder={info.money ? "$50,000" : "20"}
            aria-invalid={problem ? true : undefined}
            aria-describedby={`${id}-hint`}
            onChange={(event) => setValue(event.target.value)}
            className={`block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base ${problem ? "border-stop" : "border-ruling"}`}
          />
          <p id={`${id}-hint`} className="mt-1 text-xs text-copy">
            {info.money ? "Whole US dollars. " : "A whole number. "}Empty removes the goal. Applies from today.
          </p>
          {problem ? (
            <p role="alert" className="mt-1 text-sm font-semibold text-stop">
              {problem}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className="min-h-10 rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet disabled:opacity-60">
              {busy ? "Saving" : "Save"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setEditing(false)}
              className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-base font-semibold tabular-nums">{targetText(metric, cell.target)}</p>
          <p className="text-xs text-copy" data-goal-since={cell.since ?? "never"}>
            {cell.since ? `since ${cell.since === today ? "today" : formatLongDate(cell.since)}` : "never set"}
            {info.unavailable ? ` · ${info.unavailable}` : ""}
          </p>
          <div className="mt-1 flex flex-wrap gap-x-3">
            <button
              type="button"
              disabled={!hydrated}
              onClick={startEdit}
              className="min-h-9 text-sm font-semibold underline underline-offset-2 disabled:opacity-60"
              aria-label={`Edit ${info.label} for ${who}`}
            >
              Edit
            </button>
            {cell.history.length ? (
              <button
                type="button"
                disabled={!hydrated}
                onClick={() => setShowHistory((open) => !open)}
                aria-expanded={showHistory}
                className="min-h-9 text-sm font-semibold text-copy underline underline-offset-2 disabled:opacity-60"
                aria-label={`History of ${info.label} for ${who}`}
              >
                History ({cell.history.length})
              </button>
            ) : null}
          </div>
        </>
      )}
      {showHistory && !editing ? (
        <ol aria-label={`History of ${info.label} for ${who}`} className="mt-1 space-y-1 border-t border-ruling pt-1 text-xs" data-goal-history>
          {cell.history.map((entry) => (
            <li key={entry.id} data-goal-history-entry={entry.target ?? "none"}>
              <span className="font-semibold">{targetText(metric, entry.target)}</span> from {formatLongDate(entry.effectiveFrom)}
              <span className="block text-copy">
                set {formatEasternMoment(entry.createdAt)}
                {entry.setByName ? ` by ${entry.setByName}` : ""}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function LeaderboardDefault({ current, onSaved }: { current: GoalMetric; onSaved: (view: GoalsSettingsView) => void }) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const [value, setValue] = useState<GoalMetric>(current);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof setLeaderboardMetricAction>>;
      try {
        result = await setLeaderboardMetricAction(value);
      } catch {
        result = { ok: false, error: "The leaderboard's default wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onSaved(result.data);
      toast({ message: `The leaderboard opens on ${GOAL_METRIC_INFO[result.data.leaderboardMetric].countLabel.toLowerCase()}.` });
    });
  }

  return (
    <form onSubmit={onSubmit} aria-label="Leaderboard default" className="mt-3 border-t border-ruling pt-3">
      <fieldset disabled={!hydrated} className="m-0 flex min-w-0 flex-wrap items-end gap-2 border-0 p-0">
        <div className="min-w-0">
          <label htmlFor={`${id}-metric`} className="text-sm font-semibold">
            The leaderboard opens on
          </label>
          <select
            id={`${id}-metric`}
            value={value}
            onChange={(event) => setValue(event.target.value as GoalMetric)}
            className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
            data-leaderboard-default={current}
          >
            {GOAL_METRICS.map((metric) => (
              <option key={metric} value={metric}>
                {GOAL_METRIC_INFO[metric].countLabel}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          disabled={busy || value === current}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? "Saving" : "Save default"}
        </button>
      </fieldset>
      {problem ? (
        <p role="alert" className="mt-1 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
    </form>
  );
}

function rampTargets(ramps: RampView[]): string {
  return ramps.map((r) => `${GOAL_METRIC_INFO[r.metric].label} ${targetText(r.metric, r.target)}`).join(" · ");
}

/** Unit 4.5b: a rep's ramp goals (reporting.md 15), under their four goals. */
function RampLine({ row, today, onSaved }: { row: GoalsSettingsRow; today: string; onSaved: (view: GoalsSettingsView) => void }) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const [open, setOpen] = useState(false);
  const [showPast, setShowPast] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [startsOn, setStartsOn] = useState(row.approvedOn ?? today);
  const [weeks, setWeeks] = useState("4");
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const current = row.ramps.filter((r) => r.state === "current");
  const upcoming = row.ramps.filter((r) => r.state === "upcoming");
  const past = row.ramps.filter((r) => r.state === "ended");

  function openForm() {
    setStartsOn(row.approvedOn && addDays(row.approvedOn, 7 * RAMP_MAX_WEEKS) > today ? row.approvedOn : today);
    setWeeks("4");
    setTargets({});
    setProblem(null);
    setOpen(true);
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsedWeeks = parseRampWeeks(weeks);
    if (!parsedWeeks.ok) {
      setProblem(parsedWeeks.error);
      return;
    }
    for (const metric of GOAL_METRICS) {
      const parsed = parseGoalTarget(metric, targets[metric] ?? "");
      if (!parsed.ok) {
        setProblem(`${GOAL_METRIC_INFO[metric].label}: ${parsed.error}`);
        return;
      }
    }
    if (!GOAL_METRICS.some((m) => (targets[m] ?? "").trim())) {
      setProblem("Enter a ramp goal for at least one metric.");
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof setRampAction>>;
      try {
        result = await setRampAction({ userId: row.userId!, startsOn, weeks, targets });
      } catch {
        result = { ok: false, error: "The ramp wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setOpen(false);
      onSaved(result.data);
      toast({ message: `Ramp set for ${row.name}: ${parsedWeeks.weeks} ${parsedWeeks.weeks === 1 ? "week" : "weeks"} from ${formatLongDate(startsOn)}.` });
    });
  }

  function endRamp() {
    setBusy(true);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof endRampAction>>;
      try {
        result = await endRampAction(row.userId!);
      } catch {
        result = { ok: false, error: "The ramp wasn't ended. Check your connection and try again." };
      }
      setBusy(false);
      setConfirmEnd(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onSaved(result.data);
      toast({ message: `${row.name}'s ramp ended. The normal goals apply from today.` });
    });
  }

  return (
    <div className="mt-2 text-sm" data-ramp-line={row.userId}>
      <p className="break-words">
        {current.length ? null : <span className="font-semibold">Ramp goal: </span>}
        {current.length ? (
          <span data-ramp-current>
            <span className="font-semibold">{current[0].label}:</span> {rampTargets(current)}, until{" "}
            {formatLongDate(addDays(current[0].endsOn, -1))}
          </span>
        ) : upcoming.length ? (
          <span data-ramp-upcoming>
            from {formatLongDate(upcoming[0].startsOn)} for {upcoming[0].weeks} {upcoming[0].weeks === 1 ? "week" : "weeks"}: {rampTargets(upcoming)}
          </span>
        ) : (
          <span className="text-copy">none. A ramp is a lower goal for a new rep&apos;s first weeks.</span>
        )}
      </p>
      {problem && !open ? (
        <p role="alert" className="mt-1 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      {open ? null : (
        <div className="mt-1 flex flex-wrap gap-x-3">
          <button
            type="button"
            disabled={!hydrated || busy}
            onClick={openForm}
            className="min-h-9 font-semibold underline underline-offset-2 disabled:opacity-60"
            aria-label={`Set a ramp for ${row.name}`}
          >
            {current.length || upcoming.length ? "Set a new ramp" : "Set a ramp"}
          </button>
          {current.length || upcoming.length ? (
            confirmEnd ? (
              <span className="flex flex-wrap items-center gap-x-3">
                <button type="button" disabled={busy} onClick={endRamp} className="min-h-9 font-semibold text-stop underline underline-offset-2">
                  {busy ? "Ending" : "Yes, end it today"}
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirmEnd(false)} className="min-h-9 font-semibold underline underline-offset-2">
                  Keep it
                </button>
              </span>
            ) : (
              <button
                type="button"
                disabled={!hydrated || busy}
                onClick={() => setConfirmEnd(true)}
                className="min-h-9 font-semibold text-copy underline underline-offset-2 disabled:opacity-60"
                aria-label={`End ${row.name}'s ramp`}
              >
                End ramp
              </button>
            )
          ) : null}
          {past.length ? (
            <button
              type="button"
              disabled={!hydrated}
              onClick={() => setShowPast((v) => !v)}
              aria-expanded={showPast}
              className="min-h-9 font-semibold text-copy underline underline-offset-2 disabled:opacity-60"
            >
              Past ramps ({past.length})
            </button>
          ) : null}
        </div>
      )}
      {showPast && !open ? (
        <ol className="mt-1 space-y-1 border-t border-ruling pt-1 text-xs" aria-label={`Past ramps for ${row.name}`}>
          {past.map((r) => (
            <li key={r.id}>
              <span className="font-semibold">
                {GOAL_METRIC_INFO[r.metric].label} {targetText(r.metric, r.target)}
              </span>{" "}
              {r.endsOn > r.startsOn
                ? `from ${formatLongDate(r.startsOn)} to ${formatLongDate(addDays(r.endsOn, -1))}`
                : `planned from ${formatLongDate(r.startsOn)}, never applied`}
              {r.endedEarly ? " (ended early)" : ""}
              <span className="block text-copy">
                set {formatEasternMoment(r.createdAt)}
                {r.setByName ? ` by ${r.setByName}` : ""}, {r.weeks} {r.weeks === 1 ? "week" : "weeks"}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {open ? (
        <form onSubmit={onSubmit} noValidate aria-label={`Ramp for ${row.name}`} className="mt-2 space-y-2 rounded-chip border border-ruling px-3 py-2">
          {problem ? (
            <p role="alert" className="text-sm font-semibold text-stop">
              {problem}
            </p>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor={`${id}-start`} className="font-semibold">
                Starts (US Eastern date)
              </label>
              <input
                id={`${id}-start`}
                type="date"
                value={startsOn}
                onChange={(event) => setStartsOn(event.target.value)}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
              />
              <p className="mt-0.5 text-xs text-copy">{row.approvedOn ? "Defaults to the day they were approved." : "Defaults to today."}</p>
            </div>
            <div className="min-w-0">
              <label htmlFor={`${id}-weeks`} className="font-semibold">
                Weeks
              </label>
              <input
                id={`${id}-weeks`}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={weeks}
                onChange={(event) => setWeeks(event.target.value)}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
              />
              <p className="mt-0.5 text-xs text-copy">1 to {RAMP_MAX_WEEKS}.</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            {GOAL_METRICS.map((metric) => {
              const info = GOAL_METRIC_INFO[metric];
              const normal = row.cells[metric].target;
              return (
                <div key={metric} className="min-w-0">
                  <label htmlFor={`${id}-${metric}`} className="block text-copy">
                    {info.label}
                  </label>
                  <input
                    id={`${id}-${metric}`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={targets[metric] ?? ""}
                    placeholder={normal !== null ? `under ${formatGoalNumber(metric, normal)}` : info.money ? "$25,000" : "10"}
                    onChange={(event) => setTargets((t) => ({ ...t, [metric]: event.target.value }))}
                    className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
                  />
                </div>
              );
            })}
          </div>
          <p className="text-xs text-copy">
            Empty keeps the normal goal for that metric. A ramp goal must be lower than the normal goal. While the ramp lasts it
            replaces the normal goal on Today, the leaderboard and the scorecard; a new ramp replaces the old one from its start.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className="min-h-10 rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet disabled:opacity-60">
              {busy ? "Saving" : "Save ramp"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setOpen(false)}
              className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

/** Unit 4.5b (reporting.md 16): the team's celebration notifications, on or off. */
function CelebrationsSwitch({ on, onSaved }: { on: boolean; onSaved: (view: GoalsSettingsView) => void }) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function toggle() {
    setBusy(true);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof setCelebrationsAction>>;
      try {
        result = await setCelebrationsAction(!on);
      } catch {
        result = { ok: false, error: "The setting wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onSaved(result.data);
      toast({ message: result.data.celebrationsEnabled ? "Celebrations are on." : "Celebrations are off." });
    });
  }

  return (
    <div className="mt-3 border-t border-ruling pt-3" data-celebrations={on ? "on" : "off"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p id={`${id}-label`} className="text-sm font-semibold">
            Celebrations: {on ? "on" : "off"}
          </p>
          <p id={`${id}-hint`} className="text-sm text-copy">
            When someone moves a lead to Meeting booked, everyone else gets a bell notification naming them and the organization.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-hint`}
          disabled={!hydrated || busy}
          onClick={toggle}
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        >
          {busy ? "Saving" : on ? "Turn off" : "Turn on"}
        </button>
      </div>
      {problem ? (
        <p role="alert" className="mt-1 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true (as company-phone.tsx). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
