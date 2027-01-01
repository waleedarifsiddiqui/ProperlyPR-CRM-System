"use client";

import { useRouter } from "next/navigation";
import { startTransition, useEffect, useRef, useState } from "react";
import { startJustCallCallAction } from "@/app/actions/click-to-call";
import { useDialerDock, useDialerDockView } from "@/components/dialer/dialer-dock";
import { isHandheld, JUSTCALL_DIALER_WINDOW } from "@/lib/click-to-call";
import { callLine } from "@/lib/dialer";
import { formatPhone } from "@/lib/phone";
import { callableContacts, contactPhoneChoice, type ContactView } from "@/lib/contacts";
import type { LeadSummary } from "@/lib/lead-types";
import { useLocalChanges } from "@/components/workspace/live";
import { keepOpenBehind } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";

/**
 * "Call" through JustCall (unit 2.6), on the organization record, the lead
 * slide-over and Today's Next up. It replaces the phone-app ("tel") links of
 * unit 1.5.
 *
 * Not shown for a lead with no phone, or one that may not be contacted
 * (`outreachBlock`: do not call, or paused by a Review item; those screens
 * already say why). That is for people: the server refuses those leads
 * anyway, and the number that reaches JustCall only comes from the server,
 * after its checks (src/server/click-to-call.ts, done rules 2 and 5).
 *
 * A tap asks the server first ("Starting call…"). If it agrees:
 *  - on a computer with the JustCall dock ready (unit 2.6b, signed in to
 *    JustCall in it), the number the server returned goes into the dock's
 *    dialer, which opens. Pressed in the slide-over, the slide-over stays
 *    open behind the dock, no longer modal (Run 4, `keepOpenBehind`), since
 *    a modal dialog would make the dock unusable;
 *  - on a computer without it (the dock still loading, not signed in, failed
 *    or turned off), JustCall's web dialer opens in a small window, as in
 *    unit 2.6. That window is opened (blank) during the click itself, so
 *    pop-up blockers allow it, then sent to the dialer once the server has
 *    answered, or closed if it refused;
 *  - on a phone, the JustCall app opens with the number filled in.
 * Then it says "Calling through JustCall…" with a link to the web dialer in
 * case nothing opened, and, for a call placed from the dock, the call's state
 * ("Ringing…", "On a call 0:42", "Call ended, 1:03"). If the server refuses,
 * it says why, and nothing is dialled or opened.
 *
 * The number itself stays on screen as plain text next to the button, for
 * anyone who dials by hand.
 */

type CallLead = Pick<LeadSummary, "id" | "organizationName" | "phone" | "outreachBlock">;

/** Where the number went: the dock, JustCall's window, the JustCall app, or nowhere (the dock stopped being ready meanwhile). */
type Via = "dock" | "window" | "app" | "dock-failed";

type State =
  | { state: "idle" }
  | { state: "pending" }
  | { state: "calling"; webDialerUrl: string; via: Via; windowOpened: boolean }
  | { state: "error"; message: string };

const DIALER_WINDOW_NAME = "justcall-dialer";
const DIALER_FEATURES = `popup,width=${JUSTCALL_DIALER_WINDOW.width},height=${JUSTCALL_DIALER_WINDOW.height}`;
/** How long "Calling through JustCall…" stays. */
const CALLING_NOTICE_MS = 20_000;

export function CallButton({
  lead,
  onCalled,
  className = "",
  variant = "button",
  small = false,
  contacts,
  contact = null,
  label: buttonLabel = "Call",
}: {
  lead: CallLead;
  /**
   * Unit 3.10 (done rule several-contacts.md 3): the lead's contacts. With two
   * or more that have a phone, Call asks which one first (the primary at the
   * top); with one or none, it calls the lead's phone (the primary's).
   */
  contacts?: ContactView[];
  /** Unit 3.10: a contact's own Call (the Contacts list): calls that contact, no picker. */
  contact?: Pick<ContactView, "id" | "name" | "phone"> | null;
  /** The button's text (default "Call"). */
  label?: string;
  /** After the call was started (e.g. the slide-over reloads its timeline). */
  onCalled?: () => void;
  className?: string;
  /**
   * Unit 3.26 (done rule sales-small-fixes.md 5, "Call from any row"): `icon`
   * is the small round phone button for dense rows (the leads list, board
   * cards, Nurture, Calls). Same rules and the same server path as the
   * button; its progress and refusals come as toasts rather than lines under
   * it, so a table row keeps its shape.
   */
  variant?: "button" | "icon";
  /** The icon at 36 px instead of 40 (the board's narrow cards). */
  small?: boolean;
}) {
  const [status, setStatus] = useState<State>({ state: "idle" });
  const local = useLocalChanges();
  const toast = useToast();
  const router = useRouter();
  const dock = useDialerDock();
  const dockView = useDialerDockView();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    if (status.state !== "calling") return;
    const timer = setTimeout(() => setStatus({ state: "idle" }), CALLING_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [status]);

  const phone = contact ? contact.phone : lead.phone;
  const choices = contact ? [] : callableContacts(contacts ?? []);
  if (!phone || lead.outreachBlock) return null;

  // This lead's call in the dock, if it is the one the dock is on.
  const dockCall = dockView.state.call && dockView.state.call.leadId === lead.id ? dockView.state.call : null;

  const call = (contactId: string | null = contact?.id ?? null) => {
    setPicking(false);
    const handheld = isHandheld(navigator);
    // Decided at the click: the dock if it is up and signed in, else JustCall's window.
    const viaDock = !handheld && dock !== null && dock.getSnapshot().usable;
    // Opened during the click, so the browser treats it as the person's own
    // window; it gets the dialer's address only if the server allows the call.
    let dialer: Window | null = null;
    if (!handheld && !viaDock) {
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
        result = await startJustCallCallAction(lead.id, contactId);
      } catch {
        // The request never got an answer (connection lost), or the session
        // ended and Next.js is taking the person to sign in: nothing was opened.
        fail("The call didn't start. Check your connection and try again.");
        return;
      }
      if (!result.ok) {
        // Refused (do not call, paused, gone, no phone): nothing is dialled.
        fail(result.error);
        return;
      }
      const { appUrl, webDialerUrl, number } = result.data;
      let via: Via = "window";
      let windowOpened = false;
      if (handheld) {
        // Opens the JustCall app; the page stays where it is.
        window.location.href = appUrl;
        via = "app";
      } else if (viaDock) {
        // Only the number the server has just approved goes into the dock.
        via = dock?.dial({ leadId: lead.id, label: lead.organizationName, number }) ? "dock" : "dock-failed";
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
      setStatus({ state: "calling", webDialerUrl, via, windowOpened });
      // Unit 3.26: the icon has no line under it; the toast says what happened, with the web dialer as a fallback.
      if (variant === "icon" && via !== "dock") {
        toast({
          message: `Calling ${lead.organizationName} through JustCall…${
            via === "app"
              ? " The JustCall app should open."
              : via === "dock-failed"
                ? " JustCall's dialer at the bottom right wasn't ready."
                : windowOpened
                  ? " Place the call in JustCall's dialer window."
                  : " Your browser didn't open JustCall's window."
          }`,
          action: { label: "Open dialer", run: () => window.open(webDialerUrl, DIALER_WINDOW_NAME, "noopener,noreferrer") },
        });
      }
      if (result.data.lead) local.apply(result.data.lead);
      onCalled?.();
      // A modal slide-over would cover the dock and make it unusable. Run 4 (walkthrough friction 5): it
      // no longer closes; it stays open behind the dock, no longer modal, so the rep keeps the lead in view.
      if (via === "dock") keepOpenBehind(buttonRef.current);
      router.refresh();
    });
  };

  if (variant === "icon") {
    const label = `Call ${lead.organizationName}${phone ? ` (${formatPhone(phone)})` : ""}`;
    const live = dockCall && status.state !== "pending" && status.state !== "error";
    return (
      <button
        ref={buttonRef}
        type="button"
        onClick={(event) => {
          // A row or card that opens the lead on a click mustn't open it too.
          event.stopPropagation();
          call(null);
        }}
        disabled={status.state === "pending"}
        data-click-to-call={lead.id}
        data-call-icon
        data-no-drag
        aria-label={status.state === "pending" ? `Starting call to ${lead.organizationName}` : label}
        title={live ? callLine(dockCall, dockView.now) : label}
        className={`relative z-10 inline-flex ${small ? "size-9" : "size-10"} shrink-0 items-center justify-center rounded-full border border-ruling bg-sheet text-carbon hover:border-carbon hover:bg-wash disabled:opacity-60 ${
          live ? "border-carbon bg-carbon text-sheet hover:bg-focus" : ""
        } ${className}`}
      >
        <PhoneIcon spinning={status.state === "pending"} />
      </button>
    );
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        // Unit 3.10: with several contacts that have a phone, ask which one first (each choice is its own click,
        // so JustCall's window still opens from a click).
        onClick={() => (choices.length > 1 ? setPicking((p) => !p) : call())}
        disabled={status.state === "pending"}
        aria-expanded={choices.length > 1 ? picking : undefined}
        // A contact's own Call (the Contacts list) is marked by the contact, so the lead's Call stays the one
        // `data-click-to-call` names.
        aria-label={contact ? `Call ${contact.name?.trim() || "this contact"}` : undefined}
        data-click-to-call={contact ? undefined : lead.id}
        data-click-to-call-contact={contact?.id}
        className={`inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-60 ${className}`}
      >
        {status.state === "pending" ? "Starting call…" : buttonLabel}
      </button>
      {picking && choices.length > 1 ? (
        <span role="group" aria-label="Call which contact?" className="flex min-w-0 basis-full flex-col gap-1 rounded-chip border border-ruling bg-sheet p-2" data-call-picker>
          <span className="text-xs font-semibold text-copy">Call which contact?</span>
          {choices.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => call(c.id)}
              data-call-contact={c.id}
              className="min-h-10 rounded-chip border border-ruling px-3 text-left text-sm font-semibold break-words hover:border-carbon hover:bg-wash"
            >
              {contactPhoneChoice(c)}
              {c.isPrimary ? <span className="font-normal text-copy"> · primary</span> : null}
            </button>
          ))}
          <button type="button" onClick={() => setPicking(false)} className="min-h-9 self-start px-1 text-sm font-semibold text-copy underline underline-offset-2">
            Cancel
          </button>
        </span>
      ) : null}
      {dockCall && status.state !== "pending" && status.state !== "error" ? (
        <span role="status" className="min-w-0 basis-full text-sm font-semibold break-words" data-call-status="live">
          {callLine(dockCall, dockView.now)}
        </span>
      ) : status.state === "calling" ? (
        <span role="status" className="min-w-0 basis-full text-sm break-words" data-call-status="calling">
          <span className="font-semibold">Calling through JustCall…</span>{" "}
          <span className="text-copy">
            {status.via === "app"
              ? "The JustCall app should open with the number. Didn't open? "
              : status.via === "dock"
                ? "The number is in the JustCall dialer at the bottom right; press call there if it hasn't started. Not working? "
                : status.via === "dock-failed"
                  ? "JustCall's dialer at the bottom right wasn't ready. "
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

/** A handset (unit 3.26's Call icon); faded while the call is being started. */
function PhoneIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className={`size-[1.125rem] ${spinning ? "animate-pulse" : ""}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
    >
      <path d="M6.6 2.75 8.4 6.4a1 1 0 0 1-.23 1.17L6.9 8.75a10.6 10.6 0 0 0 4.35 4.35l1.18-1.27a1 1 0 0 1 1.17-.23l3.65 1.8a1 1 0 0 1 .52 1.17l-.6 2.15a1.5 1.5 0 0 1-1.5 1.08A14.5 14.5 0 0 1 1.95 4.08 1.5 1.5 0 0 1 3.03 2.6l2.15-.6a1 1 0 0 1 1.17.52z" />
    </svg>
  );
}
