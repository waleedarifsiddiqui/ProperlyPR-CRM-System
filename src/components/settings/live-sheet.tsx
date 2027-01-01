"use client";

import { startTransition, useCallback, useEffect, useState } from "react";
import { disconnectLiveSheetAction, liveSheetCardAction } from "@/app/actions/sheets";
import { PopupBlockedNotice, popupLinkClick, useGoogleConnect, useGoogleConnectResults } from "@/components/google/use-google-connect";
import { useToast } from "@/components/workspace/toasts";
import {
  isSheetsConnectResult,
  LIVE_SHEET_TABS,
  readSheetsResult,
  SHEETS_RESULT_COOKIE,
  sheetsResultText,
  type LiveSheetView,
  type SheetsConnectResult,
} from "@/lib/google-sheets";
import { formatEasternMoment } from "@/lib/time";

/**
 * Settings → "Live reporting Sheet" (unit 6.5; done rule google-sheets.md 3),
 * for admins and for the person who signs in as social@properlypr.com: the
 * one Sheet in social@'s Drive with four tabs, refreshed every 15 minutes,
 * that every approved admin and rep can edit. Its state, link, last refresh
 * and last problem. Only social@ can Connect (the page and the server both
 * check); admins and social@ can Disconnect, which forgets the CRM's copy of
 * the permission (never revoked at Google) and keeps the Sheet and its editors.
 */
export function LiveSheetCard({ initial }: { initial: LiveSheetView }) {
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
        const fresh = await liveSheetCardAction();
        if (fresh.ok) setView(fresh.data);
      } catch {
        // Offline: the next visit shows it.
      }
    });
  }, []);

  // Back from Google the full-page way: once; the cookie is cleared at once.
  useEffect(() => {
    const found = readSheetsResult(document.cookie, "live");
    if (!found) return;
    document.cookie = `${SHEETS_RESULT_COOKIE}=; Max-Age=0; path=/; SameSite=Lax`;
    show(found);
  }, [show]);

  // Back from Google in the popup (unit 3.36): the same, without leaving the page.
  useGoogleConnectResults("sheets", "live", (found) => {
    if (isSheetsConnectResult(found)) show(found);
  });

  const disconnect = () => {
    setBusy(true);
    startTransition(async () => {
      let outcome: Awaited<ReturnType<typeof disconnectLiveSheetAction>>;
      try {
        outcome = await disconnectLiveSheetAction();
      } catch {
        outcome = { ok: false, error: "The live Sheet wasn't disconnected. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!outcome.ok) {
        toast({ message: outcome.error, tone: "error" });
        return;
      }
      setResult(null);
      setView((v) => ({ ...v, connected: false, connectedAt: null, connectedByName: null, needsReconnect: false, lastError: null }));
      toast({ message: "The live Sheet is disconnected. It stays in social@properlypr.com's Drive but is no longer refreshed." });
    });
  };

  const connectHref = "/api/sheets/connect?kind=live&returnTo=%2Fsettings";
  // Unit 3.36: Google's page opens in a popup; the card updates when it is done.
  const openConnect = () => google.start({ href: connectHref, service: "sheets", kind: "live" });
  const connectLabel = (label: string) => (google.waiting ? "Finish in the Google window…" : label);
  const state = !view.connected ? "not-connected" : view.needsReconnect ? "reconnect" : "connected";

  return (
    <section aria-labelledby="live-sheet-card" className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-live-sheet={state}>
      <h2 id="live-sheet-card" className="text-lg font-bold">
        Live reporting Sheet
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed">
        One Google Sheet in <span className="font-semibold break-all">{view.email}</span>&apos;s Drive with four tabs ({LIVE_SHEET_TABS.join(", ")}),
        rewritten every 15 minutes. Every approved admin and rep is an editor and sees everyone&apos;s numbers in it, by the team&apos;s choice.
        Times in it are US Eastern.
      </p>

      {result && result !== "connected" ? (
        <p role="alert" className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" data-live-sheet-result={result}>
          {sheetsResultText("live", result)}
        </p>
      ) : null}
      {result === "connected" ? (
        <p role="status" className="mt-2 text-sm font-semibold" data-live-sheet-result="connected">
          {sheetsResultText("live", "connected")}
        </p>
      ) : null}

      {view.url ? (
        <p className="mt-2 text-sm">
          <a href={view.url} target="_blank" rel="noopener noreferrer" data-live-sheet-url className="font-semibold underline underline-offset-2">
            Open the live Sheet
          </a>
          <span className="text-copy">
            {view.lastRefreshAt ? ` Last refreshed ${formatEasternMoment(view.lastRefreshAt)}.` : " Not refreshed yet."}
            {view.editors ? ` ${view.editors} ${view.editors === 1 ? "address" : "addresses"} shared by the CRM.` : ""}
          </span>
        </p>
      ) : null}

      {google.blockedHref ? <PopupBlockedNotice href={google.blockedHref} className="mt-2" /> : null}

      {!view.configured ? (
        <p className="mt-2 text-sm text-copy">Google isn&apos;t set up on this server, so the live Sheet can&apos;t be connected.</p>
      ) : view.connected ? (
        <>
          <p className="mt-2 text-sm text-copy">
            Connected {view.connectedAt ? formatEasternMoment(view.connectedAt) : ""}
            {view.connectedByName ? ` by ${view.connectedByName}` : ""}.
          </p>
          {view.needsReconnect ? (
            <div className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-live-sheet-error>
              <span className="font-semibold text-stop">Connect again.</span> {view.lastError ?? "Google no longer lets the CRM write the live Sheet."}
              {view.canConnect ? null : ` Only ${view.email} can connect it, signed in to the CRM as that account.`}
            </div>
          ) : view.lastError ? (
            <p className="mt-1 text-sm wrap-break-word text-copy" data-live-sheet-error>
              Last run: {view.lastError}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {view.needsReconnect && view.canConnect ? (
              <a
                href={connectHref}
                onClick={(event) => popupLinkClick(event, openConnect)}
                className="inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
              >
                {connectLabel("Connect again")}
              </a>
            ) : null}
            {view.canDisconnect ? (
              confirming ? (
                <div role="group" aria-label="Disconnect the live Sheet?" className="flex w-full flex-wrap items-center gap-2 rounded-chip bg-pad p-2">
                  <span className="min-w-0 flex-1 basis-56 text-sm">
                    The CRM forgets its copy of the permission and stops refreshing the Sheet. The Sheet, its link and its editors stay;
                    nothing is removed at Google.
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
                  data-live-sheet-disconnect
                  className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
                >
                  Disconnect the live Sheet
                </button>
              )
            ) : null}
          </div>
        </>
      ) : view.canConnect ? (
        <>
          <p className="mt-2 text-sm text-copy">
            Not connected. Press Connect and, on Google&apos;s page, choose <span className="font-semibold break-all text-carbon">{view.email}</span> and
            leave every box ticked. The CRM can only open files it made in that Drive.
          </p>
          <a
            href={connectHref}
            onClick={(event) => popupLinkClick(event, openConnect)}
            data-live-sheet-connect
            className="mt-3 inline-flex min-h-11 max-w-full items-center rounded-chip bg-carbon px-4 text-sm font-semibold break-all text-sheet hover:bg-focus"
          >
            {connectLabel(`Connect ${view.email}`)}
          </a>
        </>
      ) : (
        <p className="mt-2 text-sm text-copy" data-live-sheet-who>
          Not connected. Only {view.email} can connect it: sign in to the CRM as that account and press Connect here.
        </p>
      )}
    </section>
  );
}
