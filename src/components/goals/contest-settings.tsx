"use client";

import { startTransition, useId, useState, useSyncExternalStore } from "react";
import { cancelContestAction, createContestAction, updateContestAction } from "@/app/actions/contests";
import { useToast } from "@/components/workspace/toasts";
import {
  CONTEST_MAX_DAYS,
  CONTEST_NAME_MAX,
  contestDayText,
  contestOverText,
  contestSpan,
  parseContestInput,
  type ContestSettingsItem,
  type ContestsSettingsView,
  type ContestStanding,
} from "@/lib/contests";
import { formatGoalNumber, GOAL_METRIC_INFO, GOAL_METRICS, ordinal, type GoalMetric } from "@/lib/goals";
import { addDays, formatEasternMoment, formatShortDate } from "@/lib/time";

/**
 * Settings → "Contests" (unit 4.5b; done rule docs/done/reporting.md 14).
 * Admins only: the page decides, and every action checks again.
 *
 * "New contest" opens the form: a name, what it counts (one of the four
 * goals), start and end dates (US Eastern, inclusive, at most 92 days) and
 * two or more approved reps. Below, the contests not over yet (Edit until
 * one starts; Cancel until it ends, with a confirm step) with the standings
 * of the running ones, and the history: every contest that ended (its
 * result) or was cancelled, kept for ever.
 */
export function ContestSettingsCard({ initial }: { initial: ContestsSettingsView }) {
  const id = useId();
  const hydrated = useHydrated();
  const [view, setView] = useState(initial);
  const [creating, setCreating] = useState(false);
  return (
    <section
      id="contests"
      aria-labelledby={`${id}-title`}
      className="min-w-0 scroll-mt-4 rounded-panel bg-sheet px-5 py-4 md:col-span-2"
      data-contests-card
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
        <h2 id={`${id}-title`} className="text-lg font-bold">
          Contests
        </h2>
        {creating ? null : (
          <button
            type="button"
            disabled={!hydrated}
            onClick={() => setCreating(true)}
            className="min-h-10 rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet disabled:opacity-60"
          >
            New contest
          </button>
        )}
      </div>
      <p className="mt-1 max-w-[75ch] text-[0.9375rem] leading-relaxed text-copy">
        A contest counts one goal (calls made, meetings booked, deals won or revenue) for the reps in it, between two dates (US
        Eastern, both included). While it runs, its reps and admins see the standings on Today, names and numbers included; reps
        who aren&apos;t in it see nothing. When it ends, the result is kept here and shown on Today for 7 days.
      </p>
      {creating ? (
        <ContestForm
          reps={view.reps}
          today={view.today}
          onDone={(next) => {
            setCreating(false);
            if (next) setView(next);
          }}
        />
      ) : null}
      <h3 className="mt-4 text-base font-semibold">Running and coming up</h3>
      {view.current.length === 0 ? (
        <p className="mt-1 text-sm text-copy">None. Press New contest to start one.</p>
      ) : (
        <ul className="mt-1 divide-y divide-ruling">
          {view.current.map((contest) => (
            <CurrentContest key={contest.id} contest={contest} view={view} onSaved={setView} />
          ))}
        </ul>
      )}
      <h3 className="mt-4 text-base font-semibold">History</h3>
      {view.history.length === 0 ? (
        <p className="mt-1 text-sm text-copy">No contest has ended yet.</p>
      ) : (
        <ul className="mt-1 divide-y divide-ruling" data-contest-history>
          {view.history.map((contest) => (
            <PastContest key={contest.id} contest={contest} />
          ))}
        </ul>
      )}
    </section>
  );
}

function metricText(metric: GoalMetric): string {
  return GOAL_METRIC_INFO[metric].countLabel;
}

function CurrentContest({
  contest,
  view,
  onSaved,
}: {
  contest: ContestSettingsItem;
  view: ContestsSettingsView;
  onSaved: (view: ContestsSettingsView) => void;
}) {
  const toast = useToast();
  const hydrated = useHydrated();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function cancel() {
    setBusy(true);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof cancelContestAction>>;
      try {
        result = await cancelContestAction(contest.id);
      } catch {
        result = { ok: false, error: "The contest wasn't cancelled. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onSaved(result.data);
      toast({ message: `${contest.name} was cancelled. It stays in the history.` });
    });
  }

  if (editing) {
    return (
      <li className="py-3">
        <ContestForm
          reps={view.reps}
          today={view.today}
          contest={contest}
          onDone={(next) => {
            setEditing(false);
            if (next) onSaved(next);
          }}
        />
      </li>
    );
  }
  return (
    <li className="py-3" data-contest-item={contest.id} data-contest-phase={contest.phase}>
      <p className="font-semibold break-words">{contest.name}</p>
      <p className="text-sm text-copy">
        {metricText(contest.metric)}, {contestSpan(contest.startsOn, contest.endsOn)} (US Eastern) ·{" "}
        {contest.phase === "upcoming" ? `starts ${formatShortDate(contest.startsOn)}` : `running, ${contestDayText(contest.startsOn, contest.endsOn, view.today).toLowerCase()}`}
      </p>
      <p className="text-sm break-words">
        <span className="text-copy">Reps: </span>
        {contest.participants.map((p) => p.name).join(", ") || "none left"}
      </p>
      {contest.standings ? <Standings metric={contest.metric} standings={contest.standings} /> : null}
      {problem ? (
        <p role="alert" className="mt-1 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {contest.phase === "upcoming" ? (
          <button
            type="button"
            disabled={!hydrated || busy}
            onClick={() => setEditing(true)}
            className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash disabled:opacity-60"
          >
            Edit
          </button>
        ) : null}
        {confirming ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={cancel}
              className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60"
            >
              {busy ? "Cancelling" : "Yes, cancel the contest"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
              className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
            >
              Keep it
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={!hydrated || busy}
            onClick={() => setConfirming(true)}
            className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash disabled:opacity-60"
          >
            Cancel contest
          </button>
        )}
      </div>
    </li>
  );
}

function PastContest({ contest }: { contest: ContestSettingsItem }) {
  const cancelled = contest.phase === "cancelled";
  return (
    <li className="py-3" data-contest-item={contest.id} data-contest-phase={contest.phase}>
      <p className="font-semibold break-words">
        {cancelled ? (
          <>
            {contest.name} <span className="rounded-chip bg-wash px-2 py-0.5 text-xs font-semibold">Cancelled</span>
          </>
        ) : contest.result ? (
          contestOverText(contest.name, contest.result)
        ) : (
          contest.name
        )}
      </p>
      <p className="text-sm text-copy">
        {metricText(contest.metric)}, {contestSpan(contest.startsOn, contest.endsOn)} (US Eastern)
        {cancelled && contest.cancelledAt
          ? ` · cancelled ${formatEasternMoment(contest.cancelledAt)}${contest.cancelledByName ? ` by ${contest.cancelledByName}` : ""}`
          : ""}
        {contest.createdByName ? ` · created by ${contest.createdByName}` : ""}
      </p>
      {contest.result && contest.result.standings.length ? (
        <details className="mt-1 text-sm">
          <summary className="min-h-9 cursor-pointer py-1 font-semibold underline-offset-2 hover:underline">
            {cancelled ? "Standings when cancelled" : "Final standings"}
          </summary>
          <Standings metric={contest.metric} standings={contest.result.standings} />
        </details>
      ) : null}
    </li>
  );
}

function Standings({ metric, standings }: { metric: GoalMetric; standings: ContestStanding[] }) {
  return (
    <ol aria-label="Standings" className="mt-1 max-w-md text-sm">
      {standings.map((s) => (
        <li key={s.userId} className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] gap-x-2 py-0.5" data-rank={s.rank}>
          <span className="text-copy tabular-nums">{ordinal(s.rank)}</span>
          <span className="truncate" title={s.name}>
            {s.name}
          </span>
          <span className="text-right tabular-nums">{formatGoalNumber(metric, s.count)}</span>
        </li>
      ))}
    </ol>
  );
}

function ContestForm({
  reps,
  today,
  contest,
  onDone,
}: {
  reps: { id: string; name: string }[];
  today: string;
  contest?: ContestSettingsItem;
  onDone: (view: ContestsSettingsView | null) => void;
}) {
  const id = useId();
  const toast = useToast();
  const [name, setName] = useState(contest?.name ?? "");
  const [metric, setMetric] = useState<GoalMetric>(contest?.metric ?? "calls_per_day");
  const [startsOn, setStartsOn] = useState(contest?.startsOn ?? today);
  const [endsOn, setEndsOn] = useState(contest?.endsOn ?? addDays(today, 6));
  const [chosen, setChosen] = useState<string[]>(contest?.participants.map((p) => p.id) ?? []);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A participant no longer approved stays listed while editing, so the admin sees who will be dropped.
  const people = [...reps, ...(contest?.participants.filter((p) => !reps.some((r) => r.id === p.id)) ?? [])];

  function toggle(repId: string) {
    setChosen((list) => (list.includes(repId) ? list.filter((x) => x !== repId) : [...list, repId]));
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = { name, metric, startsOn, endsOn, participantIds: chosen };
    const parsed = parseContestInput(input, today);
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof createContestAction>>;
      try {
        result = contest ? await updateContestAction({ ...input, id: contest.id }) : await createContestAction(input);
      } catch {
        result = { ok: false, error: "The contest wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onDone(result.data);
      toast({ message: contest ? `${parsed.value.name} saved.` : `${parsed.value.name} created.` });
    });
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label={contest ? `Edit ${contest.name}` : "New contest"}
      className="mt-3 space-y-3 rounded-chip border border-ruling px-3 py-3"
      data-contest-form
    >
      {problem ? (
        <p role="alert" className="text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor={`${id}-name`} className="text-sm font-semibold">
            Name
          </label>
          <input
            id={`${id}-name`}
            type="text"
            autoComplete="off"
            maxLength={CONTEST_NAME_MAX}
            value={name}
            placeholder="January call sprint"
            onChange={(event) => setName(event.target.value)}
            className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-metric`} className="text-sm font-semibold">
            Counts
          </label>
          <select
            id={`${id}-metric`}
            value={metric}
            onChange={(event) => setMetric(event.target.value as GoalMetric)}
            className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
          >
            {GOAL_METRICS.map((m) => (
              <option key={m} value={m}>
                {GOAL_METRIC_INFO[m].countLabel}
                {GOAL_METRIC_INFO[m].unavailable ? " (not counted yet)" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-start`} className="text-sm font-semibold">
            First day (US Eastern)
          </label>
          <input
            id={`${id}-start`}
            type="date"
            value={startsOn}
            onChange={(event) => setStartsOn(event.target.value)}
            className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-end`} className="text-sm font-semibold">
            Last day (US Eastern)
          </label>
          <input
            id={`${id}-end`}
            type="date"
            value={endsOn}
            min={startsOn || undefined}
            onChange={(event) => setEndsOn(event.target.value)}
            className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
        </div>
      </div>
      <p className="text-xs text-copy">Both days are included; at most {CONTEST_MAX_DAYS} days.</p>
      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="text-sm font-semibold">Reps in the contest (at least two)</legend>
        {people.length === 0 ? (
          <p className="mt-1 text-sm text-copy">No approved reps yet: approve reps on Settings → Users.</p>
        ) : (
          <div className="mt-1 grid gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
            {people.map((rep) => (
              <label key={rep.id} className="flex min-h-10 min-w-0 items-center gap-2 text-[0.9375rem]">
                <input type="checkbox" checked={chosen.includes(rep.id)} onChange={() => toggle(rep.id)} className="size-4 shrink-0" />
                <span className="truncate">{rep.name}</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
          {busy ? "Saving" : contest ? "Save contest" : "Create contest"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onDone(null)}
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
        >
          {contest ? "Cancel editing" : "Close"}
        </button>
      </div>
    </form>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true (as goals-card.tsx). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
