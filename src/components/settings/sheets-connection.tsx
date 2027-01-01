"use client";

import { startTransition, useCallback, useEffect, useState } from "react";
import { disconnectMySheetsAction, mySheetsConnectionAction } from "@/app/actions/sheets";
import { PopupBlockedNotice, popupLinkClick, useGoogleConnect, useGoogleConnectResults } from "@/components/google/use-google-connect";
import { useToast } from "@/components/workspace/toasts";
import {
  isSheetsConnectResult,
  readSheetsResult,
  SHEETS_RESULT_COOKIE,
  sheetsResultText,
  type SheetsConnectionView,
  type SheetsConnectResult,
} from "@/lib/google-sheets";
import { formatEasternMoment } from "@/lib/time";

/**
 * Settings → "Google Sheets" (unit 6.5; done rules google-sheets.md 1 and 2),
 * for every signed-in person: their own Google account, so Send to Google
 * Sheet can make a spreadsheet in their Drive and the import can read a Sheet
 * they paste. Connect (Google asks once, on its own page), which account and
 * since when, and Disconnect (the CRM forgets its copy of the permission;
 * nothing is revoked at Google, so the account's other permissions to the CRM
 * keep working). Also the live reporting Sheet's link, for everyone.
 */
export function SheetsConnectionCard({ initial }: { initial: SheetsConnectionView }) {
  const [view, setView] = useState(initial);
  const [result, setResult] = useState<SheetsConnectResult | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const google = useGoogleConnect();

  // Say how the trip to Google went and read the card again (no reload).
  const show = useCallback((found: SheetsConnectResult) => {
    startTransition(async () => {
      setResult(found);
      try {
        const fresh = await mySheetsConnectionAction();
        if (fresh.ok) setView(fresh.data);
      } catch {
        // Offline: the next visit shows it.
      }
    });
  }, []);

  // Back from Google the full-page way: once; the cookie is cleared at once.
  useEffect(() => {
    const found = readSheetsResult(document.cookie, "person");
    if (!found) return;
    document.cookie = `${SHEETS_RESULT_COOKIE}=; Max-Age=0; path=/; SameSite=Lax`;
    show(found);
  }, [show]);

  // Back from Google in the popup (unit 3.36), from this card or from a Send to Google Sheet on this page.
  useGoogleConnectResults("sheets", "person", (found) => {
    if (isSheetsConnectResult(found)) show(found);
  });

  const disconnect = () => {
    setBusy(true);
    startTransition(async () => {
      let outcome: Awaited<ReturnType<typeof disconnectMySheetsAction>>;
      try {
        outcome = await disconnectMySheetsAction();
      } catch {
        outcome = { ok: false, error: "Google Sheets wasn't disconnected. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!outcome.ok) {
        toast({ message: outcome.error, tone: "error" });
        return;
      }
      setResult(null);
      setView((v) => ({ ...v, connected: false, email: null, connectedAt: null, needsReconnect: false, lastError: null }));
      toast({ message: "Google Sheets is disconnected. Sheets you already made stay in your Drive." });
    });
  };

  const connectHref = "/api/sheets/connect?kind=person&returnTo=%2Fsettings";
  // Unit 3.36: Google's page opens in a popup; the card updates when it is done.
  const openConnect = () => google.start({ href: connectHref, service: "sheets", kind: "person" });
  const connectLabel = (label: string) => (google.waiting ? "Finish in the Google window…" : label);
  const state = !view.connected ? "not-connected" : view.needsReconnect ? "reconnect" : "connected";

  return (
    <section id="google-sheets" aria-labelledby="sheets-card" className="min-w-0 scroll-mt-20 rounded-panel bg-sheet px-5 py-4" data-sheets-connection={state} data-tour="settings-google-sheets">
      <h2 id="sheets-card" className="text-lg font-bold">
        Google Sheets
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed">
        Connect your own Google account to send any export to a new Google Sheet in your Drive, and to import leads from a Sheet link.
        The CRM can only open Sheets it made for you and Sheets you paste a link to for an import.
      </p>

      {result && result !== "connected" ? (
        <p role="alert" className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" data-sheets-result={result}>
          {sheetsResultText("person", result)}
        </p>
      ) : null}
      {result === "connected" ? (
        <p role="status" className="mt-2 text-sm font-semibold" data-sheets-result="connected">
          {sheetsResultText("person", "connected")}
        </p>
      ) : null}

      {google.blockedHref ? <PopupBlockedNotice href={google.blockedHref} className="mt-2" /> : null}

      {!view.configured ? (
        <p className="mt-2 text-sm text-copy">Google isn&apos;t set up on this server, so Google Sheets can&apos;t be connected.</p>
      ) : view.connected ? (
        <>
          <p className="mt-2 text-sm">
            <span className="font-semibold break-all" data-sheets-account>
              {view.email}
            </span>
            <span className="text-copy"> connected {view.connectedAt ? formatEasternMoment(view.connectedAt) : ""}.</span>
          </p>
          {view.needsReconnect ? (
            <div className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-sheets-error>
              <span className="font-semibold text-stop">Connect again.</span> {view.lastError ?? "Google no longer lets the CRM use Google Sheets for you."}
            </div>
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
              <div role="group" aria-label="Disconnect Google Sheets?" className="flex w-full flex-wrap items-center gap-2 rounded-chip bg-pad p-2">
                <span className="min-w-0 flex-1 basis-56 text-sm">
                  The CRM forgets its copy of the permission. Send to Google Sheet and the Sheet import stop working for you until you connect
                  again. Your other Google permissions to the CRM are not touched.
                </span>
                <button type="button" onClick={() => setConfirming(false)} disabled={busy} className="min-h-10 rounded-chip px-3 text-sm font-semibold hover:bg-wash">
                  Keep
                </button>
                <button type="button" onClick={disconnect} disabled={busy} className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60">
                  {busy ? "Disconnecting…" : "Disconnect"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                data-sheets-disconnect
                className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
              >
                Disconnect Google Sheets
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <p className="mt-2 text-sm text-copy">
            Not connected. Press Connect and, on Google&apos;s page, choose <span className="font-semibold break-all text-carbon">{view.hint}</span> (or
            another address you sign in with) and leave every box ticked.
          </p>
          <a
            href={connectHref}
            onClick={(event) => popupLinkClick(event, openConnect)}
            data-sheets-connect
            className="mt-3 inline-flex min-h-11 max-w-full items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
          >
            {connectLabel("Connect Google Sheets")}
          </a>
        </>
      )}

      <div className="mt-4 border-t border-ruling pt-3 text-sm leading-relaxed" data-live-sheet-link={view.liveSheet ? "yes" : "no"}>
        <span className="font-semibold">Live reporting Sheet: </span>
        {view.liveSheet ? (
          <>
            <a href={view.liveSheet.url} target="_blank" rel="noopener noreferrer" className="font-semibold break-all underline underline-offset-2">
              Open the live Sheet
            </a>
            <span className="text-copy">
              {" "}
              (everyone on the team can edit it{view.liveSheet.lastRefreshAt ? `; last refreshed ${formatEasternMoment(view.liveSheet.lastRefreshAt)}` : ""}).
            </span>
          </>
        ) : (
          <span className="text-copy">not made yet. It appears here once social@properlypr.com connects it.</span>
        )}
      </div>
    </section>
  );
}
