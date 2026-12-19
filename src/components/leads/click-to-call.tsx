"use client";

import { useRouter } from "next/navigation";
import { startTransition, useEffect, useState } from "react";
import { startJustCallCallAction } from "@/app/actions/click-to-call";
import { isHandheld, JUSTCALL_DIALER_WINDOW } from "@/lib/click-to-call";
import type { LeadSummary } from "@/lib/lead-types";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * "Call" through JustCall (unit 2.6), on the organization record, the lead
 * slide-over and Today's Next up. It replaces the phone-app ("tel") links of
 * unit 1.5.
 *
 * Not shown for a lead with no phone, or one that may not be contacted
 * (`outreachBlock`: do not call, or paused by a Review item; those screens
 * already say why). That is for people: the server refuses those leads
 * anyway, and the links that open JustCall only come from the server, after
 * its checks (src/server/click-to-call.ts, done rules 2 and 5).
 *
 * A tap asks the server first ("Starting call…"). If it agrees:
 *  - on a computer, JustCall's web dialer opens in a small window with the
 *    number filled in. The window is opened (blank) during the click itself,
 *    so pop-up blockers allow it, then sent to the dialer once the server has
 *    answered, or closed if it refused;
 *  - on a phone, the JustCall app opens with the number filled in.
 * Then it says "Calling through JustCall…" with a link to the web dialer in
 * case nothing opened. If the server refuses, it says why.
 *
 * The number itself stays on screen as plain text next to the button, for
 * anyone who dials by hand.
 */

type CallLead = Pick<LeadSummary, "id" | "organizationName" | "phone" | "outreachBlock">;

type State =
  | { state: "idle" }
  | { state: "pending" }
  | { state: "calling"; webDialerUrl: string; handheld: boolean; windowOpened: boolean }
  | { state: "error"; message: string };

const DIALER_WINDOW_NAME = "justcall-dialer";
const DIALER_FEATURES = `popup,width=${JUSTCALL_DIALER_WINDOW.width},height=${JUSTCALL_DIALER_WINDOW.height}`;
/** How long "Calling through JustCall…" stays. */
const CALLING_NOTICE_MS = 20_000;

export function CallButton({
  lead,
  onCalled,
  className = "",
}: {
  lead: CallLead;
  /** After the call was started (e.g. the slide-over reloads its timeline). */
  onCalled?: () => void;
  className?: string;
}) {
  const [status, setStatus] = useState<State>({ state: "idle" });
  const local = useLocalChanges();
  const toast = useToast();
  const router = useRouter();

  useEffect(() => {
    if (status.state !== "calling") return;
    const timer = setTimeout(() => setStatus({ state: "idle" }), CALLING_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [status]);

  if (!lead.phone || lead.outreachBlock) return null;

  const call = () => {
    const handheld = isHandheld(navigator);
    // Opened during the click, so the browser treats it as the person's own
    // window; it gets the dialer's address only if the server allows the call.
    let dialer: Window | null = null;
    if (!handheld) {
      dialer = window.open("", DIALER_WINDOW_NAME, DIALER_FEATURES);
      try {
        if (dialer && dialer.location.href === "about:blank") {
          dialer.document.title = "JustCall";
          dialer.document.body.textContent = "Opening JustCall…";
        }
      } catch {
        // Already showing JustCall (another origin) from an earlier call: leave it.
      }
    }
    setStatus({ state: "pending" });
    local.begin(lead.id);
    /** Closes the window opened for this tap if it is still blank (a JustCall window from an earlier call stays). */
    const closeBlankDialer = () => {
      try {
        if (dialer && dialer.location.href === "about:blank") dialer.close();
      } catch {
        // A JustCall window from an earlier call: leave it open.
      }
    };
    const fail = (message: string) => {
      closeBlankDialer();
      setStatus({ state: "error", message });
      toast({ message, tone: "error" });
    };
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof startJustCallCallAction>>;
      try {
        result = await startJustCallCallAction(lead.id);
      } catch {
        // The request never got an answer (connection lost), or the session
        // ended and Next.js is taking the person to sign in: nothing was opened.
        fail("The call didn't start. Check your connection and try again.");
        return;
      }
      if (!result.ok) {
        fail(result.error);
        return;
      }
      const { appUrl, webDialerUrl } = result.data;
      let windowOpened = false;
      if (handheld) {
        // Opens the JustCall app; the page stays where it is.
        window.location.href = appUrl;
      } else if (dialer && !dialer.closed) {
        try {
          // JustCall's page gets no handle back to the CRM's window.
          dialer.opener = null;
        } catch {
          // Not allowed on a window already showing JustCall; it has none to the CRM's page anyway.
        }
        dialer.location.href = webDialerUrl;
        dialer.focus();
        windowOpened = true;
      }
      setStatus({ state: "calling", webDialerUrl, handheld, windowOpened });
      if (result.data.lead) local.apply(result.data.lead);
      onCalled?.();
      router.refresh();
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={call}
        disabled={status.state === "pending"}
        data-click-to-call={lead.id}
        className={`inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-60 ${className}`}
      >
        {status.state === "pending" ? "Starting call…" : "Call"}
      </button>
      {status.state === "calling" ? (
        <span role="status" className="min-w-0 basis-full text-sm break-words" data-call-status="calling">
          <span className="font-semibold">Calling through JustCall…</span>{" "}
          <span className="text-copy">
            {status.handheld
              ? "The JustCall app should open with the number. Didn't open? "
              : status.windowOpened
                ? "Place the call in JustCall's dialer window. Not there? "
                : "Your browser didn't open JustCall's window. "}
          </span>
          <a
            href={status.webDialerUrl}
            target={DIALER_WINDOW_NAME}
            rel="noopener noreferrer"
            className="font-semibold underline underline-offset-2"
          >
            Open JustCall&apos;s dialer
          </a>
        </span>
      ) : null}
      {status.state === "error" ? (
        <span role="alert" className="min-w-0 basis-full text-sm font-semibold break-words text-stop" data-call-status="error">
          {status.message}
        </span>
      ) : null}
    </>
  );
}
