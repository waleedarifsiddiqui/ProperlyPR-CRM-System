"use client";

import { startTransition, useEffect, useId, useState } from "react";
import { restartToursAction, setToursEnabledAction } from "@/app/actions/tours";
import { TOUR_SAVED_EVENT, TOURS_CHANGED_EVENT } from "@/components/tours/tour-events";
import { useToast } from "@/components/workspace/toasts";
import type { TourSettings } from "@/lib/tours";

/**
 * Settings → "Tours" (unit 3.35, first-run-tours.md rule 3), beside "Your
 * details": the person's own Tours switch, which turns tours back on after
 * "Turn off tours" on a step, and "Restart tours", which forgets every screen
 * they have seen so each plays its tour again from the start. The count and
 * the restart include the lead panel's tour (unit 3.35c), which is one of the
 * catalog's screens (`lead-panel`, src/lib/tours.ts). Both change
 * only the caller's own row (src/server/tours.ts). The tour host on the page
 * hears about the change (`TOURS_CHANGED_EVENT`) and checks this screen
 * again at once.
 */
export function ToursCard({ initial }: { initial: TourSettings }) {
  const id = useId();
  const toast = useToast();
  const [settings, setSettings] = useState(initial);
  const [busy, setBusy] = useState<"switch" | "restart" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // A tour closed while this page is open (Settings' own, or one before a client-side move here): the new count.
  useEffect(() => {
    const onSaved = (event: Event) => {
      const detail = (event as CustomEvent<TourSettings>).detail;
      if (detail && typeof detail.seenCount === "number") setSettings(detail);
    };
    window.addEventListener(TOUR_SAVED_EVENT, onSaved);
    return () => window.removeEventListener(TOUR_SAVED_EVENT, onSaved);
  }, []);

  function run(kind: "switch" | "restart") {
    setProblem(null);
    setBusy(kind);
    const next = !settings.enabled;
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof restartToursAction>>;
      try {
        result = kind === "restart" ? await restartToursAction() : await setToursEnabledAction(next);
      } catch {
        result = { ok: false, error: "That didn't save. Check your connection and try again." };
      }
      setBusy(null);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setSettings(result.data);
      window.dispatchEvent(new Event(TOURS_CHANGED_EVENT));
      toast({
        message:
          kind === "restart"
            ? "Tours restarted. Each screen plays its tour again the next time you open it."
            : result.data.enabled
              ? "Tours are on. Screens you haven't seen will show their tour."
              : "Tours are off. Turn them on here whenever you like.",
      });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-tours-card data-tour="settings-tours">
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Tours
      </h2>
      <p id={`${id}-hint`} className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        The first time you open a screen, or a lead&apos;s panel, a short tour shows what each part of it is for. You&apos;ve seen{" "}
        <span className="font-semibold text-carbon" data-tours-seen={settings.seenCount}>
          {settings.seenCount} of {settings.total}
        </span>
        . This is kept with your account, so it&apos;s the same on your phone.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <span id={`${id}-label`} className="text-sm font-semibold">
          Tours
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={settings.enabled}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-hint`}
          disabled={busy !== null}
          onClick={() => run("switch")}
          data-tours-switch
          className={`inline-flex min-h-11 shrink-0 items-center gap-2 rounded-chip border px-4 text-sm font-semibold disabled:opacity-60 ${
            settings.enabled ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet text-copy hover:border-copy"
          }`}
        >
          <span aria-hidden className={`inline-block size-2.5 rounded-full ${settings.enabled ? "bg-sheet" : "border border-copy"}`} />
          {busy === "switch" ? "Saving" : settings.enabled ? "On" : "Off"}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => run("restart")}
          data-tours-restart
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        >
          {busy === "restart" ? "Restarting" : "Restart tours"}
        </button>
      </div>
      {problem ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
    </section>
  );
}
