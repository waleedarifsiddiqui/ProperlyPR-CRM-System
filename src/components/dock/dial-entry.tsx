"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { startTransition, useEffect, useRef, useState } from "react";
import { startDockCallAction } from "@/app/actions/dock";
import { DIAL_INPUT_ERROR, parseDialInput, type DockSuggestion } from "@/lib/dock";
import { useLocalChanges } from "@/components/workspace/live";
import { DockSearchField } from "./dock-search";

/**
 * The dock's number field and Call button (unit 2.14; docs/done/dock.md
 * rules 1 to 4). Any number can be typed, or a lead picked from the
 * suggestions. Call asks the server first (`startDockCallAction`: the number
 * is checked against every lead; a lead's number goes through that lead's own
 * click-to-call, a number no lead has is saved to "My calls and emails"), and
 * only a number the server returned goes on:
 *  - `embedded` (a computer): into JustCall's dialer in the dock below, as
 *    the record's Call does (`dial`). Nothing opens in another window: if
 *    the dialer isn't ready, Call says so and asks nothing of the server.
 *  - `app` (a phone or tablet, where the dock has no JustCall frame): the
 *    JustCall app opens with the number (`justcall://`), as the record's Call
 *    does on a phone.
 */

export const HISTORY_HREF = "/settings/calls-and-emails";

type Status =
  | { state: "idle" }
  | { state: "pending" }
  | { state: "calling"; text: string }
  | { state: "error"; message: string };

export function DialEntry({
  mode,
  ready,
  notReady,
  dial,
  focusKey,
  onNavigate,
  initialValue = "",
  initialPicked = null,
  waiting = null,
}: {
  mode: "embedded" | "app";
  /** Whether JustCall's dialer in the dock can take a number now (always true for `app`). */
  ready: boolean;
  /** Why it can't, for the person. */
  notReady: string;
  dial: (input: { leadId: string | null; label: string; number: string }) => boolean;
  /** Changes when the dock is opened to dial: the cursor goes to the number. */
  focusKey: number;
  /** "My calls and emails" was followed (a phone's full-screen panel closes). */
  onNavigate?: () => void;
  /**
   * Unit 3.33: the number a phone button handed the dock while it wasn't
   * ready, and its lead (the dock remounts this field with a new `key` for
   * each such press).
   */
  initialValue?: string;
  initialPicked?: DockSuggestion | null;
  /** Unit 3.33: "Calling … as soon as JustCall is ready." while that number waits, else null. */
  waiting?: string | null;
}) {
  const router = useRouter();
  const local = useLocalChanges();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialValue);
  const [picked, setPicked] = useState<DockSuggestion | null>(initialPicked);
  const [status, setStatus] = useState<Status>({ state: "idle" });
  // Only a new "open to dial" moves the cursor here, not this field being remounted for a phone button's number.
  const mountedFocusKey = useRef(focusKey);

  useEffect(() => {
    if (focusKey > 0 && focusKey !== mountedFocusKey.current) inputRef.current?.focus({ preventScroll: true });
  }, [focusKey]);

  const tied = picked !== null && value === (picked.phoneDisplay ?? "");

  const call = () => {
    if (status.state === "pending") return;
    const digits = tied ? picked!.phone : parseDialInput(value);
    if (!digits) {
      setStatus({ state: "error", message: DIAL_INPUT_ERROR });
      return;
    }
    if (mode === "embedded" && !ready) {
      setStatus({ state: "error", message: notReady });
      return;
    }
    const leadId = tied ? picked!.leadId : null;
    setStatus({ state: "pending" });
    if (leadId) local.begin(leadId);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof startDockCallAction>>;
      try {
        result = await startDockCallAction({ number: digits, leadId });
      } catch {
        setStatus({ state: "error", message: "The call didn't start. Check your connection and try again." });
        return;
      }
      if (!result.ok) {
        // Refused (do not call, paused, Trash, another rep's lead, not a number): nothing is dialled.
        setStatus({ state: "error", message: result.error });
        return;
      }
      const { matched, number, phoneDisplay, appUrl } = result.data;
      const where = matched
        ? `It's on ${matched.organizationName}'s timeline.`
        : "It isn't on any lead, so it's saved to My calls and emails.";
      if (mode === "app") {
        // Opens the JustCall app; the page stays where it is.
        window.location.href = appUrl;
        setStatus({ state: "calling", text: `Calling ${matched?.organizationName ?? phoneDisplay} through the JustCall app. ${where}` });
      } else if (dial({ leadId: matched?.leadId ?? null, label: matched?.organizationName ?? phoneDisplay, number })) {
        setStatus({
          state: "calling",
          text: `${matched?.organizationName ?? phoneDisplay}: the number is in the dialer below; press call there if it hasn't started. ${where}`,
        });
      } else {
        setStatus({ state: "error", message: "JustCall's dialer wasn't ready. Wait until it says Ready, then press Call again." });
      }
      if (result.data.lead) local.apply(result.data.lead);
      router.refresh();
    });
  };

  return (
    <div className="border-b border-ruling px-3 py-2" data-dock-dial={mode}>
      <form
        className="flex min-w-0 items-center gap-2"
        aria-label="Call a number"
        onSubmit={(event) => {
          event.preventDefault();
          call();
        }}
      >
        <DockSearchField
          channel="call"
          name="number"
          label="Number or lead to call"
          placeholder="Number, organization or name"
          value={value}
          picked={tied}
          inputRef={inputRef}
          readOnly={status.state === "pending"}
          onChange={(next) => {
            setValue(next);
            if (status.state === "error") setStatus({ state: "idle" });
          }}
          onPick={(s) => {
            setPicked(s);
            setValue(s.phoneDisplay ?? "");
            setStatus({ state: "idle" });
          }}
        />
        <button
          type="submit"
          disabled={status.state === "pending"}
          data-dock-call
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-60"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
            <path d="M3.2 2.5h2.6l1.1 3-1.6 1a8 8 0 0 0 4.2 4.2l1-1.6 3 1.1v2.6a1 1 0 0 1-1.1 1A11.5 11.5 0 0 1 2.2 3.6a1 1 0 0 1 1-1.1Z" />
          </svg>
          {status.state === "pending" ? "Starting…" : "Call"}
        </button>
      </form>
      {tied ? (
        <p className="mt-1 truncate text-xs text-copy" data-dock-picked={picked!.leadId}>
          {picked!.organizationName}
          {picked!.personName ? ` · ${picked!.personName}` : ""}
        </p>
      ) : null}
      {waiting && status.state !== "pending" && status.state !== "calling" ? (
        <p role="status" data-dock-call-status="waiting" className="mt-1 text-sm leading-snug font-semibold break-words">
          {waiting}
        </p>
      ) : null}
      {status.state === "calling" ? (
        <p role="status" data-dock-call-status="calling" className="mt-1 text-sm leading-snug break-words">
          {status.text}
        </p>
      ) : status.state === "error" ? (
        <p role="alert" data-dock-call-status="error" className="mt-1 text-sm leading-snug font-semibold break-words text-stop">
          {status.message}
        </p>
      ) : null}
      <p className="mt-1 text-xs text-copy">
        <Link href={HISTORY_HREF} onClick={onNavigate} className="font-semibold underline underline-offset-2 hover:text-carbon">
          My calls and emails
        </Link>
        {mode === "embedded" ? (
          <>
            <span aria-hidden="true"> · </span>
            <span>Press C on any page to come back here.</span>
          </>
        ) : null}
      </p>
    </div>
  );
}
