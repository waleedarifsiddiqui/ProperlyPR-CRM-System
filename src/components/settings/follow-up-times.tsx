"use client";

import { startTransition, useId, useState } from "react";
import { saveFollowUpTimesAction } from "@/app/actions/follow-up";
import { useToast } from "@/components/workspace/toasts";
import { formatTimeOfDay, parseFollowUpTimes, parseTimeOfDay, timeInputValue, type FollowUpTimes } from "@/lib/follow-up";
import { easternDate, easternInstant, formatTimeIn, KARACHI } from "@/lib/time";

/**
 * Settings → "Follow-up times" (unit 3.7a-1, done rule follow-up.md 2; admins
 * only, the page decides and the action checks again): the two times of day,
 * US Eastern, that follow-up steps are due at. Each time shows what it is in
 * Pakistan today, where the reps work.
 */
export function FollowUpTimesCard({ initial }: { initial: FollowUpTimes }) {
  const id = useId();
  const toast = useToast();
  const [first, setFirst] = useState(timeInputValue(initial.firstSlotMinutes));
  const [second, setSecond] = useState(timeInputValue(initial.secondSlotMinutes));
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ field: "first" | "second"; message: string } | null>(null);
  const changed = parseTimeOfDay(first) !== saved.firstSlotMinutes || parseTimeOfDay(second) !== saved.secondSlotMinutes;

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseFollowUpTimes({ first, second });
    if (!parsed.ok) {
      setProblem({ field: parsed.field, message: parsed.error });
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveFollowUpTimesAction>>;
      try {
        result = await saveFollowUpTimesAction({ first, second });
      } catch {
        result = { ok: false, error: "The times weren't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setSaved(result.data);
      toast({
        message: `Follow-up times saved: ${formatTimeOfDay(result.data.firstSlotMinutes)} and ${formatTimeOfDay(result.data.secondSlotMinutes)} ET.`,
      });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-follow-up-times>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Follow-up times
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        When the follow-up steps the CRM sets after a call are due, in US Eastern time. A step is due at the first time on its
        day; a call &ldquo;at a new time of day&rdquo; goes to whichever time is further from the call before it.
      </p>
      <form onSubmit={onSubmit} noValidate aria-label="Follow-up times" className="mt-3 space-y-3">
        {problem ? (
          <p role="alert" className="text-sm font-semibold text-stop">
            {problem.message}
          </p>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <TimeField
            id={`${id}-first`}
            label="First time (ET)"
            value={first}
            onChange={setFirst}
            invalid={problem?.field === "first"}
          />
          <TimeField
            id={`${id}-second`}
            label="Second time (ET)"
            value={second}
            onChange={setSecond}
            invalid={problem?.field === "second"}
          />
        </div>
        <button
          type="submit"
          disabled={busy || !changed}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? "Saving" : "Save times"}
        </button>
      </form>
    </section>
  );
}

/** An Eastern time of day with what it is in Karachi today (unit 3.2b's Daily digest card uses it too). */
export function TimeField({
  id,
  label,
  value,
  onChange,
  invalid,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  invalid: boolean;
}) {
  const minutes = parseTimeOfDay(value);
  // What this Eastern time is in Karachi today (Karachi has no daylight saving; Eastern does).
  const inKarachi =
    minutes === null ? null : formatTimeIn(easternInstant(easternDate(), Math.floor(minutes / 60), minutes % 60), KARACHI);
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="text-sm font-semibold">
        {label}
      </label>
      <input
        id={id}
        type="time"
        step={60}
        value={value}
        aria-invalid={invalid}
        aria-describedby={`${id}-pkt`}
        onChange={(event) => onChange(event.target.value)}
        className={`mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base ${invalid ? "border-stop" : "border-ruling"}`}
      />
      <p id={`${id}-pkt`} className="mt-1 text-xs text-copy" data-pkt-preview>
        {inKarachi ? `${inKarachi} PKT today` : "\u00a0"}
      </p>
    </div>
  );
}
