"use client";

import { startTransition, useEffect, useState } from "react";
import { disconnectMyCalendarAction, myCalendarAction } from "@/app/actions/meetings";
import { useToast } from "@/components/workspace/toasts";
import {
  CALENDAR_CONNECT_RESULTS,
  CALENDAR_RESULT_COOKIE,
  readCalendarResult,
  type CalendarConnectionView,
  type CalendarConnectResult,
} from "@/lib/meetings";
import { formatEasternMoment } from "@/lib/time";

/**
 * Settings → "Your Google Calendar" (unit 5.6; done rule meetings.md 1), for
 * everyone, about their own calendar only: connect it (Google asks once to let
 * the CRM see your free times and add meetings), whether it is connected and
 * working, and Disconnect. Back from Google, the result is in a two-minute
 * cookie; anything that wasn't "connected" is said here in plain words, and
 * nothing was stored. Separate from the shared mailbox card: connecting a
 * calendar never changes who emails go out from.
 */
export function CalendarConnectionCard({ initial }: { initial: CalendarConnectionView }) {
  const [view, setView] = useState(initial);
  const [result, setResult] = useState<CalendarConnectResult | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  // Back from Google: say how it went (once; the cookie is cleared at once) and read the card again.
  useEffect(() => {
    const found = readCalendarResult(document.cookie);
    if (!found) return;
    document.cookie = `${CALENDAR_RESULT_COOKIE}=; Max-Age=0; path=/; SameSite=Lax`;
    startTransition(async () => {
      setResult(found);
      try {
        const fresh = await myCalendarAction();
        if (fresh.ok) setView(fresh.data);
      } catch {
        // Offline: the next visit shows it.
      }
    });
  }, []);

  const disconnect = () => {
    setBusy(true);
    startTransition(async () => {
      let outcome: Awaited<ReturnType<typeof disconnectMyCalendarAction>>;
      try {
        outcome = await disconnectMyCalendarAction();
      } catch {
        outcome = { ok: false, error: "Your calendar wasn't disconnected. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!outcome.ok) {
        toast({ message: outcome.error, tone: "error" });
        return;
      }
      setResult(null);
      setView((v) => ({ ...v, connected: false, connectedAt: null, needsReconnect: false, lastError: null }));
      toast({
        message: outcome.data.kept
          ? "Disconnected in the CRM. Google keeps listing the CRM for this account because the shared mailbox uses the same permission."
          : outcome.data.revoked
            ? "Your calendar is disconnected. Meetings already booked stay on it."
            : "Disconnected in the CRM. Google didn't confirm, so also remove the CRM at myaccount.google.com/permissions.",
      });
    });
  };

  const connectHref = "/api/calendar/connect?returnTo=%2Fsettings";
  const state = !view.connected ? "not-connected" : view.needsReconnect ? "reconnect" : "connected";

  return (
    <section aria-labelledby="calendar-card" className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-calendar-connection={state}>
      <h2 id="calendar-card" className="text-lg font-bold">
        Your Google Calendar
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed">
        Book meetings with leads from their record: the CRM shows your free times and adds the meeting, with a Google Meet link, to your own
        calendar. Google sends the invite.
      </p>

      {result && result !== "connected" ? (
        <p role="alert" className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" data-calendar-result={result}>
          {CALENDAR_CONNECT_RESULTS[result]}
        </p>
      ) : null}
      {result === "connected" ? (
        <p role="status" className="mt-2 text-sm font-semibold" data-calendar-result="connected">
          {CALENDAR_CONNECT_RESULTS.connected}
        </p>
      ) : null}

      {!view.configured ? (
        <p className="mt-2 text-sm text-copy">Google isn&apos;t set up on this server, so calendars can&apos;t be connected. Ask an admin.</p>
      ) : view.connected ? (
        <>
          <p className="mt-2 text-sm">
            <span className="font-semibold break-all">{view.email}</span>
            <span className="text-copy"> connected {view.connectedAt ? formatEasternMoment(view.connectedAt) : ""}.</span>
          </p>
          {view.needsReconnect ? (
            <div className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-calendar-error>
              <span className="font-semibold text-stop">Connect again.</span> {view.lastError ?? "Google no longer lets the CRM use your calendar."}
            </div>
          ) : view.lastError ? (
            <p className="mt-1 text-sm text-copy" data-calendar-error>
              The last check of your meetings failed: {view.lastError}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {view.needsReconnect ? (
              <a href={connectHref} className="inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus">
                Connect again
              </a>
            ) : null}
            {confirming ? (
              <div role="group" aria-label="Disconnect your calendar?" className="flex w-full flex-wrap items-center gap-2 rounded-chip bg-pad p-2">
                <span className="min-w-0 flex-1 basis-56 text-sm">
                  The CRM forgets the permission. Meetings already booked stay on your calendar, but can&apos;t be moved or cancelled from the CRM
                  until you connect again.
                </span>
                <button type="button" onClick={() => setConfirming(false)} disabled={busy} className="min-h-10 rounded-chip px-3 text-sm font-semibold hover:bg-wash">
                  Keep
                </button>
                <button
                  type="button"
                  onClick={disconnect}
                  disabled={busy}
                  className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60"
                >
                  {busy ? "Disconnecting…" : "Disconnect"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                data-calendar-disconnect
                className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
              >
                Disconnect calendar
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <p className="mt-2 text-sm text-copy">
            Google asks you once, on its own page, to let the CRM see when you&apos;re busy and add events to your calendar. The CRM never
            sees your password and doesn&apos;t read what your other events are about.
          </p>
          <a
            href={connectHref}
            data-calendar-connect
            className="mt-3 inline-flex min-h-11 max-w-full items-center rounded-chip bg-carbon px-4 text-sm font-semibold break-all text-sheet hover:bg-focus"
          >
            Connect Google Calendar
          </a>
        </>
      )}
    </section>
  );
}
