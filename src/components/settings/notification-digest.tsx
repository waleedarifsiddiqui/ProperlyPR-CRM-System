"use client";

import { startTransition, useId, useState, useSyncExternalStore } from "react";
import { saveDigestTimeAction } from "@/app/actions/notifications";
import { useToast } from "@/components/workspace/toasts";
import { formatTimeOfDay, parseTimeOfDay, timeInputValue } from "@/lib/follow-up";
import { parseDigestTime } from "@/lib/notification-digest";
import { TimeField } from "./follow-up-times";

/**
 * Settings → "Daily digest" (unit 3.2b, done rule notifications.md 9(b);
 * admins only, the page decides and the action checks again): the time of
 * day, US Eastern, that each admin gets one bell notification per person with
 * overdue follow-ups. The time shows what it is in Pakistan today.
 */
export function NotificationDigestCard({ initial }: { initial: number }) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const [time, setTime] = useState(timeInputValue(initial));
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const changed = parseTimeOfDay(time) !== saved;

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseDigestTime({ time });
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveDigestTimeAction>>;
      try {
        result = await saveDigestTimeAction({ time });
      } catch {
        result = { ok: false, error: "The time wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setSaved(result.data);
      toast({ message: `Daily digest time saved: ${formatTimeOfDay(result.data)} ET.` });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-notification-digest>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Daily digest
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        Once a day at this time, each admin gets a notification for every person with overdue follow-ups, saying how many,
        and opening their tasks on Today. Nobody with none is listed.
      </p>
      <form onSubmit={onSubmit} noValidate aria-label="Daily digest" className="mt-3 space-y-3">
        {problem ? (
          <p role="alert" className="text-sm font-semibold text-stop">
            {problem}
          </p>
        ) : null}
        {/* Unavailable until hydrated: a time typed before then would show but not reach the form's state. */}
        <fieldset disabled={!hydrated} className="m-0 min-w-0 space-y-3 border-0 p-0">
          <div className="sm:max-w-[50%]">
            <TimeField id={`${id}-time`} label="Time (ET)" value={time} onChange={setTime} invalid={problem !== null} />
          </div>
          <button
            type="submit"
            disabled={busy || !changed}
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
          >
            {busy ? "Saving" : "Save time"}
          </button>
        </fieldset>
      </form>
    </section>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true (as today-tasks.tsx). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
