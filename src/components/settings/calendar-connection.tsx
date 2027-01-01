"use client";

import { startTransition, useCallback, useEffect, useState } from "react";
import { companyCalendarAction, disconnectCompanyCalendarAction } from "@/app/actions/meetings";
import { PopupBlockedNotice, popupLinkClick, useGoogleConnect, useGoogleConnectResults } from "@/components/google/use-google-connect";
import { useToast } from "@/components/workspace/toasts";
import {
  CALENDAR_CONNECT_RESULTS,
  CALENDAR_RESULT_COOKIE,
  COMPANY_CALENDAR_HINT,
  isCalendarConnectResult,
  readCalendarResult,
  type CalendarConnectResult,
  type CompanyCalendarView,
} from "@/lib/meetings";
import { formatEasternMoment } from "@/lib/time";

/**
 * Settings → "Company meetings calendar" (unit 3.19a; done rules
 * docs/done/company-calendar.md 1 and 4), for admins only: the one Google
 * Calendar (Hunza's) every meeting booked from the CRM goes on, with its
 * account as organizer. Connect (Google asks once, on its own page, with the
 * account chooser opened on Hunza's address), which account and since when,
 * and Disconnect. Reps see no calendar card at all (the page doesn't render
 * this for them and the server functions refuse them).
 *
 * Also the release note (rule 4): reps' own calendars, connected before
 * 3.19a, were disconnected by the release; meetings booked on them stay as
 * records, their events untouched, no longer synced.
 */
export function CompanyCalendarCard({ initial }: { initial: CompanyCalendarView }) {
  const [view, setView] = useState(initial);
  const [result, setResult] = useState<CalendarConnectResult | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const google = useGoogleConnect();

  // Say how the trip to Google went and read the card again (no reload).
  const show = useCallback((found: CalendarConnectResult) => {
    startTransition(async () => {
      setResult(found);
      try {
        const fresh = await companyCalendarAction();
        if (fresh.ok) setView(fresh.data);
      } catch {
        // Offline: the next visit shows it.
      }
    });
  }, []);

  // Back from Google the full-page way: once; the cookie is cleared at once.
  useEffect(() => {
    const found = readCalendarResult(document.cookie);
    if (!found) return;
    document.cookie = `${CALENDAR_RESULT_COOKIE}=; Max-Age=0; path=/; SameSite=Lax`;
    show(found);
  }, [show]);

  // Back from Google in the popup (unit 3.36): the same, without leaving the page.
  useGoogleConnectResults("calendar", null, (found) => {
    if (isCalendarConnectResult(found)) show(found);
  });

  const disconnect = () => {
    setBusy(true);
    startTransition(async () => {
      let outcome: Awaited<ReturnType<typeof disconnectCompanyCalendarAction>>;
      try {
        outcome = await disconnectCompanyCalendarAction();
      } catch {
        outcome = { ok: false, error: "The company calendar wasn't disconnected. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!outcome.ok) {
        toast({ message: outcome.error, tone: "error" });
        return;
      }
      setResult(null);
      setView((v) => ({ ...v, connected: false, email: null, connectedAt: null, connectedByName: null, needsReconnect: false, lastError: null, lastSyncedAt: null }));
      toast({
        message: outcome.data.kept
          ? "Disconnected in the CRM. Google keeps listing the CRM for this account because the shared mailbox uses the same permission."
          : outcome.data.revoked
            ? "The company calendar is disconnected. Meetings already booked stay on it."
            : "Disconnected in the CRM. Google didn't confirm, so also remove the CRM at myaccount.google.com/permissions for that account.",
      });
    });
  };

  const connectHref = "/api/calendar/connect?returnTo=%2Fsettings";
  // Unit 3.36: Google's page opens in a popup; the card updates when it is done.
  const openConnect = () => google.start({ href: connectHref, service: "calendar" });
  const connectLabel = (label: string) => (google.waiting ? "Finish in the Google window…" : label);
  const state = !view.connected ? "not-connected" : view.needsReconnect ? "reconnect" : "connected";
  const { total, upcoming } = view.repCalendarMeetings;

  return (
    <section aria-labelledby="calendar-card" className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-calendar-connection={state}>
      <h2 id="calendar-card" className="text-lg font-bold">
        Company meetings calendar
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed">
        Every meeting booked from the CRM, from any rep&apos;s lead, goes on this one Google Calendar (Hunza&apos;s), with a Google Meet link and
        its account as organizer. Google sends the invite to the lead and any guest typed. Reps connect nothing and aren&apos;t on the invite;
        they see their meetings in the CRM.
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

      {google.blockedHref ? <PopupBlockedNotice href={google.blockedHref} className="mt-2" /> : null}

      {!view.configured ? (
        <p className="mt-2 text-sm text-copy">Google isn&apos;t set up on this server, so the company calendar can&apos;t be connected.</p>
      ) : view.connected ? (
        <>
          <p className="mt-2 text-sm">
            <span className="font-semibold break-all" data-calendar-account>
              {view.email}
            </span>
            <span className="text-copy">
              {" "}
              connected {view.connectedAt ? formatEasternMoment(view.connectedAt) : ""}
              {view.connectedByName ? ` by ${view.connectedByName}` : ""}.
            </span>
          </p>
          {view.needsReconnect ? (
            <div className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-calendar-error>
              <span className="font-semibold text-stop">Connect again.</span>{" "}
              {view.lastError ?? "Google no longer lets the CRM use this calendar."} Until then nobody can book meetings from the CRM.
            </div>
          ) : view.lastError ? (
            <p className="mt-1 text-sm wrap-break-word text-copy" data-calendar-error>
              The last check of the meetings failed: {view.lastError}
            </p>
          ) : view.lastSyncedAt ? (
            <p className="mt-1 text-sm text-copy">Meeting changes last read {formatEasternMoment(view.lastSyncedAt)}.</p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {view.needsReconnect ? (
              <a
                href={connectHref}
                onClick={(event) => popupLinkClick(event, openConnect)}
                className="inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
              >
                {connectLabel("Connect again")}
              </a>
            ) : null}
            {confirming ? (
              <div role="group" aria-label="Disconnect the company calendar?" className="flex w-full flex-wrap items-center gap-2 rounded-chip bg-pad p-2">
                <span className="min-w-0 flex-1 basis-56 text-sm">
                  The CRM forgets the permission. Nobody can book meetings until it is connected again; meetings already booked stay on the
                  calendar but can&apos;t be moved or cancelled from the CRM, and changes made in Google Calendar aren&apos;t read, until then.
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
            Not connected: nobody can book meetings from the CRM yet. Press Connect and, on Google&apos;s page, choose{" "}
            <span className="font-semibold break-all text-carbon">{COMPANY_CALENDAR_HINT}</span> and allow the CRM to see when the calendar is
            busy and add events to it. The CRM never sees the password and doesn&apos;t read what other events are about.
          </p>
          <a
            href={connectHref}
            onClick={(event) => popupLinkClick(event, openConnect)}
            data-calendar-connect
            className="mt-3 inline-flex min-h-11 max-w-full items-center rounded-chip bg-carbon px-4 text-sm font-semibold break-all text-sheet hover:bg-focus"
          >
            {connectLabel("Connect the company calendar")}
          </a>
        </>
      )}

      <div className="mt-4 border-t border-ruling pt-3 text-sm leading-relaxed text-copy" data-rep-calendars-note>
        <p>
          <span className="font-semibold text-carbon">Reps&apos; own calendars are no longer used.</span> Any rep calendar connected before
          every meeting went on the company calendar was disconnected by that release (the CRM deleted its stored permission; a rep can also
          remove the CRM at myaccount.google.com/permissions).
        </p>
        {total > 0 ? (
          <p className="mt-1" data-rep-calendar-meetings={total}>
            {total === 1 ? "1 meeting was" : `${total} meetings were`} booked on reps&apos; own calendars before then. They stay in the CRM,
            marked &ldquo;No longer synced&rdquo;; their calendar events weren&apos;t changed, and moves or cancellations made there aren&apos;t
            read.
            {upcoming > 0
              ? ` ${upcoming === 1 ? "1 of them is" : `${upcoming} of them are`} still ahead: change ${upcoming === 1 ? "it" : "them"} in the rep's Google Calendar, or cancel in the CRM and book again here.`
              : ""}
          </p>
        ) : null}
      </div>
    </section>
  );
}
