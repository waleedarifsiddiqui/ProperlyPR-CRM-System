"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/components/workspace/toasts";
import type { SheetsConnectionKind } from "@/lib/google-sheets";
import {
  GOOGLE_CANCELLED_MESSAGE,
  GOOGLE_POPUP_BLOCKED_MESSAGE,
  GOOGLE_POPUP_WINDOW,
  popupAllowed,
  popupFeatures,
  readGoogleConnectMessage,
  readResultCookie,
  resultCookieName,
  withPopupFlag,
  type GoogleConnectService,
} from "@/lib/google-popup";

/** How often the CRM page looks whether the popup was closed. */
const POLL_MS = 400;
/** After the popup closes, how long a message it posted just before may still take to arrive. */
const CLOSE_GRACE_MS = 300;

export interface GoogleConnectRequest {
  /** The connection's full-page address, as before (`/api/sheets/connect?kind=person&returnTo=%2Fsettings`). */
  href: string;
  service: GoogleConnectService;
  kind?: SheetsConnectionKind;
  /**
   * Google finished with a result other than "denied" (the connection's own code: `connected`, `wrong_account`, …).
   * Every card for that connection on the page hears it too (`useGoogleConnectResults`).
   */
  onResult?: (result: string) => void;
  /** Cancelled or closed (the hook has already said "Google connection cancelled"). */
  onCancel?: () => void;
}

/** What `start` did. */
export type GoogleConnectStart = "popup" | "blocked" | "full-page";

/** Told on `window` when a popup trip comes back with a result, so every card for that connection on the page updates. */
const GOOGLE_CONNECTED_EVENT = "ppcrm:google-connected";

interface GoogleConnectedDetail {
  service: GoogleConnectService;
  kind: SheetsConnectionKind | null;
  result: string;
}

/**
 * Calls `onResult` when a popup trip for this connection (and Sheets `kind`)
 * comes back, whichever button on the page started it (the Google Sheets card
 * shows Connected after the full export's Send to Google Sheet connected it).
 */
export function useGoogleConnectResults(service: GoogleConnectService, kind: SheetsConnectionKind | null, onResult: (result: string) => void) {
  const handler = useRef(onResult);
  useEffect(() => {
    handler.current = onResult;
  });
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<GoogleConnectedDetail>).detail;
      if (!detail || detail.service !== service || (service === "sheets" && detail.kind !== kind)) return;
      handler.current(detail.result);
    };
    window.addEventListener(GOOGLE_CONNECTED_EVENT, listener);
    return () => window.removeEventListener(GOOGLE_CONNECTED_EVENT, listener);
  }, [service, kind]);
}

/** The popup in progress on this page (one at a time, whichever component started it). */
let active: { popup: Window; stop: () => void } | null = null;

/**
 * Connect Google in a popup window (unit 3.36; done rules google-popup.md
 * 1–5 and 7). `start` opens the connection's existing address with `popup=1`
 * in a window about 500 × 650, centred; the page stays where it is. The
 * popup's last page (src/app/google-connected) posts the result here; only a
 * message from this site's own origin, sent by that window, is read (rule 7).
 *  - A result: `onResult` (the card reads itself again, or the Sheet send carries on).
 *  - "denied" (Cancel on Google's page), or the window closed first: "Google connection cancelled", nothing else (rule 3).
 *  - Popup blocked: `blockedHref` holds the full-page address for a link (rule 4).
 *  - A phone, a touch-only screen or a narrow window: the full-page way, as before (rule 5).
 * The result cookie is cleared here once shown; when the window closes without
 * a message (the message was lost), the cookie is read instead.
 */
export function useGoogleConnect() {
  const toast = useToast();
  const [waiting, setWaiting] = useState(false);
  const [blockedHref, setBlockedHref] = useState<string | null>(null);
  const mine = useRef<(() => void) | null>(null);

  // Leaving the page stops listening; the popup, if still open, finishes on its own (its cookie
  // is then shown by the card the next time it opens, as after a full-page trip).
  useEffect(
    () => () => {
      mine.current?.();
    },
    [],
  );

  const start = useCallback(
    (request: GoogleConnectRequest): GoogleConnectStart => {
      if (!popupAllowed(window)) {
        // Rule 5: a full page load; the route answers with a redirect to Google, which the client router can't follow.
        window.location.assign(request.href);
        return "full-page";
      }
      if (active && !active.popup.closed) {
        active.popup.focus();
        return "popup";
      }
      const popup = window.open(withPopupFlag(request.href), GOOGLE_POPUP_WINDOW, popupFeatures(window));
      if (!popup || popup.closed) {
        setBlockedHref(request.href);
        return "blocked";
      }
      setBlockedHref(null);
      setWaiting(true);
      const kind = request.service === "sheets" ? (request.kind ?? "person") : null;
      let done = false;
      let grace: number | undefined;

      const stop = () => {
        window.removeEventListener("message", onMessage);
        window.clearInterval(timer);
        window.clearTimeout(grace);
        if (active?.popup === popup) active = null;
        if (mine.current === stop) mine.current = null;
      };
      const finish = (result: string | null) => {
        if (done) return;
        done = true;
        stop();
        document.cookie = `${resultCookieName(request.service)}=; Max-Age=0; path=/; SameSite=Lax`;
        setWaiting(false);
        if (result === null || result === "denied") {
          toast({ message: GOOGLE_CANCELLED_MESSAGE });
          request.onCancel?.();
          return;
        }
        const detail: GoogleConnectedDetail = { service: request.service, kind, result };
        window.dispatchEvent(new CustomEvent(GOOGLE_CONNECTED_EVENT, { detail }));
        request.onResult?.(result);
      };
      function onMessage(event: MessageEvent) {
        // Rule 7: only this site's own address, and only the window this page opened.
        if (event.origin !== window.location.origin || event.source !== popup) return;
        const message = readGoogleConnectMessage(event.data, request.service, kind);
        if (!message) return;
        try {
          popup?.close();
        } catch {
          // It closes itself anyway.
        }
        finish(message.result);
      }
      window.addEventListener("message", onMessage);
      const timer = window.setInterval(() => {
        if (!popup.closed) return;
        window.clearInterval(timer);
        grace = window.setTimeout(() => finish(readResultCookie(document.cookie, request.service, kind)), CLOSE_GRACE_MS);
      }, POLL_MS);
      active = { popup, stop };
      mine.current = stop;
      return "popup";
    },
    [toast],
  );

  const clearBlocked = useCallback(() => setBlockedHref(null), []);

  return { start, waiting, blockedHref, clearBlocked };
}

/**
 * The line shown when the browser blocked the popup (rule 4): it says so and
 * links to the same connection the full-page way. `onFollow` runs before the
 * page leaves (the compose panel keeps its draft).
 */
export function PopupBlockedNotice({
  href,
  onFollow,
  lead = "",
  again = "press Connect again",
  className = "",
}: {
  href: string;
  onFollow?: () => void;
  /** A sentence before it, where the notice needs one ("Send to Google Sheet needs…"). */
  lead?: string;
  /** What to press once pop-ups are allowed. */
  again?: string;
  className?: string;
}) {
  return (
    <p role="alert" className={`rounded-chip bg-stop-wash px-3 py-2 text-sm leading-snug wrap-break-word ${className}`} data-google-popup-blocked>
      {lead ? `${lead} ` : ""}
      {GOOGLE_POPUP_BLOCKED_MESSAGE} Allow pop-ups for this site and {again}, or{" "}
      <a href={href} onClick={onFollow} className="font-semibold underline underline-offset-2" data-google-full-page>
        connect in this tab instead
      </a>
      .
    </p>
  );
}

/**
 * For a Connect link (`<a href={fullPageHref}>`): a plain click opens the
 * popup instead of leaving the page; a click with a modifier key (new tab),
 * or on a phone, follows the link as before.
 */
export function popupLinkClick(event: React.MouseEvent<HTMLAnchorElement>, open: () => GoogleConnectStart): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!popupAllowed(window)) return;
  event.preventDefault();
  open();
}
