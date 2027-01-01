"use client";

import { startTransition, useEffect, useState } from "react";
import {
  connectResultText,
  GOOGLE_CONNECT_MESSAGE,
  isGoogleConnectService,
  readResultCookie,
  type GoogleConnectMessage,
} from "@/lib/google-popup";

type RelayState =
  | { kind: "working" }
  /** Handed to the CRM page; the window is closing. */
  | { kind: "sent" }
  /** No CRM page to hand it to (opened on its own, or that page was closed): say how it went here. */
  | { kind: "alone"; text: string | null }
  | { kind: "unknown" };

/**
 * The last page of a popup connect trip (unit 3.36; done rules
 * google-popup.md 2 and 7). Reads the connection's result cookie (set by the
 * callback on its way here), posts it to the CRM page that opened the popup
 * on this site's own origin only (never "*"), and closes the window. The
 * cookie is left for that page to clear, so if the message is lost it can
 * still read the result when it sees the window close.
 */
export function GoogleConnectedRelay() {
  const [state, setState] = useState<RelayState>({ kind: "working" });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const service = params.get("service");
    let next: RelayState;
    if (!isGoogleConnectService(service)) {
      next = { kind: "unknown" };
    } else {
      const kind = service === "sheets" ? (params.get("kind") === "live" ? "live" : "person") : null;
      const result = readResultCookie(document.cookie, service, kind);
      const message: GoogleConnectMessage = { type: GOOGLE_CONNECT_MESSAGE, service, kind, result };
      const opener = window.opener as Window | null;
      let sent = false;
      if (opener && !opener.closed) {
        try {
          // Rule 7: only a page on the CRM's own address can receive it.
          opener.postMessage(message, window.location.origin);
          sent = true;
        } catch {
          // The opener went to another site: treat this window as on its own.
        }
      }
      if (sent) window.close();
      next = sent ? { kind: "sent" } : { kind: "alone", text: result ? connectResultText(service, kind, result) : null };
    }
    startTransition(() => setState(next));
  }, []);

  return (
    <div className="max-w-md" data-google-connected={state.kind}>
      <h1 className="text-2xl leading-tight font-bold text-carbon">
        {state.kind === "alone" || state.kind === "unknown" ? "Back from Google" : "Finishing with Google…"}
      </h1>
      {state.kind === "working" || state.kind === "sent" ? (
        <p className="mt-3 text-base leading-relaxed text-copy" role="status">
          This window closes by itself and the CRM shows the result.
        </p>
      ) : null}
      {state.kind === "alone" ? (
        <>
          {state.text ? (
            <p className="mt-3 text-base leading-relaxed text-carbon" role="status" data-google-connected-result>
              {state.text}
            </p>
          ) : null}
          <p className="mt-3 text-base leading-relaxed text-copy">
            You can close this window. The CRM&apos;s Settings page shows the connection.
          </p>
        </>
      ) : null}
      {state.kind === "unknown" ? (
        <p className="mt-3 text-base leading-relaxed text-copy">Nothing to finish here. You can close this window.</p>
      ) : null}
      {state.kind === "alone" || state.kind === "unknown" ? (
        <a
          href="/settings"
          className="mt-5 inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
        >
          Open Settings
        </a>
      ) : null}
    </div>
  );
}
