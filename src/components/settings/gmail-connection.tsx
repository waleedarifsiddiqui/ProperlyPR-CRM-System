"use client";

import { startTransition, useState } from "react";
import { disconnectGmailAction } from "@/app/actions/email";
import type { GmailConnectionView } from "@/lib/email";
import { formatEasternMoment } from "@/lib/time";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → "Sending email" (unit 2.10; docs/done/email.md rule 5): whether
 * the person has let the CRM send from their Gmail, and Disconnect, which
 * makes the CRM forget the permission and revokes it at Google. Connecting
 * normally happens the first time they send; "Connect now" does the same
 * trip from here.
 */
export function GmailConnection({ initial }: { initial: GmailConnectionView }) {
  const [view, setView] = useState(initial);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const disconnect = () => {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof disconnectGmailAction>>;
      try {
        result = await disconnectGmailAction();
      } catch {
        result = { ok: false, error: "Your Gmail wasn't disconnected. Check your connection and try again." };
      }
      setBusy(false);
      setConfirming(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setView({ ...view, connected: false, connectedAt: null, lastSentAt: null });
      toast({
        message: result.data.revoked
          ? "Disconnected. The CRM can no longer send from your Gmail."
          : "Disconnected in the CRM. Google didn't confirm, so also remove the CRM at myaccount.google.com/permissions.",
      });
    });
  };

  return (
    <section aria-labelledby="gmail-card" className="rounded-panel bg-sheet px-5 py-4" data-gmail-connection={view.connected ? "connected" : "not-connected"}>
      <h2 id="gmail-card" className="text-lg font-bold">
        Sending email
      </h2>
      {view.connected ? (
        <>
          <p className="mt-1 text-[0.9375rem] leading-relaxed">
            Emails you send from a lead go out from <span className="font-semibold break-all">{view.email}</span>, your own
            Google Workspace mailbox, with a copy in your Gmail Sent folder.
          </p>
          <p className="mt-1 text-sm text-copy">
            Connected {view.connectedAt ? formatEasternMoment(view.connectedAt) : ""}
            {view.lastSentAt ? `; last email ${formatEasternMoment(view.lastSentAt)}` : ""}.
          </p>
          {confirming ? (
            <div role="group" aria-label="Disconnect your Gmail?" className="mt-3 flex flex-wrap items-center gap-2 rounded-chip bg-pad p-2">
              <span className="min-w-0 flex-1 text-sm">The CRM forgets the permission and asks Google to revoke it.</span>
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
              className="mt-3 min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
            >
              Disconnect Gmail
            </button>
          )}
        </>
      ) : (
        <>
          <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
            Not connected. The first time you send an email from a lead, Google asks you once to let the CRM send as{" "}
            <span className="break-all">{view.email}</span>. The CRM never sees your password and can&apos;t read your mail.
          </p>
          <a
            href="/api/gmail/connect?returnTo=%2Fsettings"
            className="mt-3 inline-flex min-h-11 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
          >
            Connect now
          </a>
        </>
      )}
    </section>
  );
}
