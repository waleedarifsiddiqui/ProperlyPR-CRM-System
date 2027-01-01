"use client";

import { startTransition, useCallback, useEffect, useState } from "react";
import { disconnectSharedMailboxAction, sharedMailboxAction } from "@/app/actions/email";
import { PopupBlockedNotice, popupLinkClick, useGoogleConnect, useGoogleConnectResults } from "@/components/google/use-google-connect";
import { useMailboxChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { GMAIL_CONNECT_RESULTS, isGmailConnectResult, READ_NEEDS_RECONNECT, type InboxReadView, type SharedMailboxView } from "@/lib/email";
import { SHARED_SENDER_NOT_CONNECTED, SHARED_SENDER_WHO_CONNECTS } from "@/lib/shared-sender";
import { formatEastern } from "@/lib/tasks";
import { formatEasternMoment } from "@/lib/time";

/**
 * Settings → "Sending email" (unit 2.15; docs/done/shared-sender.md rules 2
 * and 3). Shown to admins and to hunza.k@properlypr.com (the Settings page
 * decides; reps see nothing about Gmail on Settings): every email from the
 * CRM goes out from the shared mailbox, `SHARED_SENDER_FROM` (since unit 3.23 `Hunza Khan <hunza.k@properlypr.com>`),
 * and whether that is connected; when it isn't, "hunza.k@properlypr.com is
 * not connected". Only someone signed in as exactly hunza.k@properlypr.com
 * (`canConnect`, whatever their role) sees Connect and Disconnect; the server
 * checks that again. Other admins are told only that account can connect it.
 * The card follows `mailbox.changed`, so a disconnect or a permission Google
 * stopped accepting shows at once.
 */
export function SharedMailboxCard({ initial }: { initial: SharedMailboxView }) {
  const [view, setView] = useState(initial);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const reload = useCallback(() => {
    startTransition(async () => {
      try {
        const result = await sharedMailboxAction();
        if (result.ok) setView(result.data);
      } catch {
        // Offline: the next visit shows the state.
      }
    });
  }, []);
  useMailboxChanges(reload);

  // Unit 3.36: Google's page opens in a popup; the card reads itself again when it is done (also when the
  // compose panel's Connect started it), and says how it went when this card started it.
  const google = useGoogleConnect();
  useGoogleConnectResults("gmail", null, reload);
  const connectHref = "/api/gmail/connect?returnTo=%2Fsettings";
  const openConnect = () =>
    google.start({
      href: connectHref,
      service: "gmail",
      onResult: (found) => {
        if (!isGmailConnectResult(found)) return;
        const good = found === "connected" || found === "connected_no_read";
        toast({ message: GMAIL_CONNECT_RESULTS[found], tone: good ? "done" : "error" });
      },
    });
  const connectClick = (event: React.MouseEvent<HTMLAnchorElement>) => popupLinkClick(event, openConnect);

  // Unit 5.4 (rule 2): "Inbox last checked" stays current while the page is open.
  const reading = view.connected && view.reading.state === "on";
  useEffect(() => {
    if (!reading) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [reading, reload]);

  const disconnect = () => {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof disconnectSharedMailboxAction>>;
      try {
        result = await disconnectSharedMailboxAction();
      } catch {
        result = { ok: false, error: "The mailbox wasn't disconnected. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setView((current) => ({ ...current, connected: false, connectedAt: null, lastSentAt: null }));
      toast({
        message: result.data.revoked
          ? `Disconnected. Nobody can send email from the CRM until ${view.email} is connected again.`
          : `Disconnected in the CRM. Google didn't confirm, so also remove the CRM at myaccount.google.com/permissions while signed in as ${view.email}.`,
      });
    });
  };

  return (
    <section
      aria-labelledby="mailbox-card"
      className="min-w-0 rounded-panel bg-sheet px-5 py-4"
      data-shared-mailbox={view.connected ? "connected" : "not-connected"}
    >
      <h2 id="mailbox-card" className="text-lg font-bold">
        Sending email
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed">
        Every email from the CRM goes out from <span className="font-semibold break-all">{view.from}</span>, whoever writes
        it. The lead&apos;s timeline names who sent it; replies arrive in that mailbox.
      </p>
      {view.connected ? (
        <p className="mt-1 text-sm text-copy">
          Connected {view.connectedAt ? formatEasternMoment(view.connectedAt) : ""}
          {view.lastSentAt ? `; last email ${formatEasternMoment(view.lastSentAt)}` : ""}.
        </p>
      ) : (
        <p className="mt-2 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-shared-mailbox-status>
          <span className="font-semibold text-stop">{SHARED_SENDER_NOT_CONNECTED}.</span> Nobody can send email from the CRM until it
          is.{view.canConnect ? null : ` ${SHARED_SENDER_WHO_CONNECTS}`}
        </p>
      )}
      {view.connected && !view.canConnect ? (
        <p className="mt-1 text-sm text-copy">Only {view.email} can connect or disconnect it.</p>
      ) : null}
      {view.connected ? (
        <InboxReading
          reading={view.reading}
          email={view.email}
          canConnect={view.canConnect}
          connectHref={connectHref}
          onConnectClick={connectClick}
          waiting={google.waiting}
        />
      ) : null}

      {view.canConnect ? (
        view.connected ? (
          confirming ? (
            <div role="group" aria-label={`Disconnect ${view.email}?`} className="mt-3 flex flex-wrap items-center gap-2 rounded-chip bg-pad p-2">
              <span className="min-w-0 flex-1 text-sm">The CRM forgets the permission and asks Google to revoke it. Nobody can send until you connect again.</span>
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
              className="mt-3 min-h-11 max-w-full rounded-chip border border-ruling px-4 text-sm font-semibold break-all hover:bg-wash"
            >
              Disconnect {view.email}
            </button>
          )
        ) : (
          <>
            <p className="mt-2 text-sm text-copy">
              Google asks you once to let the CRM send email as {view.email} and read the replies to it. The CRM never sees your
              password and never deletes, moves, labels or archives your mail.
            </p>
            <a
              href={connectHref}
              onClick={connectClick}
              data-shared-mailbox-connect
              className="mt-3 inline-flex min-h-11 max-w-full items-center rounded-chip bg-carbon px-4 text-sm font-semibold break-all text-sheet hover:bg-focus"
            >
              {google.waiting ? "Finish in the Google window…" : `Connect ${view.email}`}
            </a>
          </>
        )
      ) : null}
      {google.blockedHref ? <PopupBlockedNotice href={google.blockedHref} className="mt-2" /> : null}

      <p className="mt-3 border-t border-ruling pt-2 text-xs leading-relaxed text-copy" data-old-grants-note>
        Reps no longer connect their own Gmail, and the CRM has deleted the permissions they gave before. Google still lists the CRM
        for anyone who connected; tell reps they can remove it, if they wish, at myaccount.google.com/permissions.
      </p>
    </section>
  );
}

/**
 * Unit 5.4 (docs/done/email-replies.md rules 1, 2 and 7): whether the CRM
 * reads replies from the shared mailbox, when it last checked (ET), and the
 * last error. Without the read permission (connected before 5.4, or Google's
 * box unticked) or after Google stopped allowing it, sending still works and
 * this says reading needs hunza.k to connect again; hunza.k gets the button.
 */
function InboxReading({
  reading,
  email,
  canConnect,
  connectHref,
  onConnectClick,
  waiting,
}: {
  reading: InboxReadView;
  email: string;
  canConnect: boolean;
  connectHref: string;
  onConnectClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  waiting: boolean;
}) {
  const checked = reading.lastCheckedAt ? `Inbox last checked ${formatEastern(reading.lastCheckedAt)}.` : "Inbox not checked yet.";
  const reconnect = canConnect ? (
    <a
      href={connectHref}
      onClick={onConnectClick}
      data-shared-mailbox-reconnect
      className="mt-2 inline-flex min-h-11 max-w-full items-center rounded-chip bg-carbon px-4 text-sm font-semibold break-all text-sheet hover:bg-focus"
    >
      {waiting ? "Finish in the Google window…" : `Connect ${email} again`}
    </a>
  ) : null;
  if (reading.state === "on") {
    return (
      <div className="mt-3 border-t border-ruling pt-2" data-inbox-reading="on">
        <p className="text-sm leading-relaxed">
          Replies to {email} go on their leads; the CRM checks the inbox about once a minute and never deletes, moves, labels or archives
          anything. Emails that match no lead go on Review for admins.
        </p>
        <p className="mt-1 text-sm text-copy" data-inbox-last-checked>
          {checked}
        </p>
        {reading.lastError ? (
          <p className="mt-1 rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-inbox-error>
            <span className="font-semibold text-stop">The last check failed:</span> {reading.lastError}
          </p>
        ) : null}
      </div>
    );
  }
  if (reading.state === "off") return null;
  return (
    <div className="mt-3 border-t border-ruling pt-2" data-inbox-reading={reading.state}>
      <p className="rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word" role="status" data-inbox-error>
        <span className="font-semibold text-stop">{READ_NEEDS_RECONNECT}.</span>{" "}
        {reading.state === "lost"
          ? `Google no longer lets the CRM read ${email} (the permission was removed or narrowed), so replies aren't being read into the CRM.`
          : "Replies aren't read into the CRM until then."}{" "}
        Sending email works.
        {canConnect ? " Connect again and leave “View your email messages and settings” ticked." : ` Only ${email} can do that.`}
      </p>
      {reading.lastCheckedAt ? <p className="mt-1 text-sm text-copy">{checked}</p> : null}
      {reconnect}
    </div>
  );
}
