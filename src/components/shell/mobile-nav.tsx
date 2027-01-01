"use client";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { Brand } from "./brand";
import { SectionNav } from "./section-nav";

/** Matches Tailwind's `lg` breakpoint, where the sidebar is always shown. */
const DESKTOP_QUERY = "(min-width: 64rem)";

/**
 * Phone and tablet navigation: a "Menu" button that opens the section list in
 * a modal drawer. Uses a native <dialog>, so focus moves into the drawer,
 * Escape closes it and the page behind it is inert while it is open.
 */
export function MobileNav({ account, adminLinks }: { account?: React.ReactNode; adminLinks?: React.ReactNode }) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  const close = useCallback(() => dialogRef.current?.close(), []);
  const open = useCallback(() => dialogRef.current?.showModal(), []);

  // Close if the window grows to desktop width, where the sidebar takes over.
  useEffect(() => {
    const media = window.matchMedia(DESKTOP_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) close();
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [close]);

  // Close if this component is hidden or unmounted (e.g. preserved by Activity).
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    return () => dialog?.close();
  }, []);

  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-haspopup="dialog"
        className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
      >
        Menu
      </button>
      <dialog
        ref={dialogRef}
        aria-label="Navigation"
        // A click on the backdrop lands on the <dialog> element itself.
        onClick={(event) => {
          if (event.target === event.currentTarget) close();
        }}
        className="fixed inset-y-0 left-0 m-0 h-dvh max-h-dvh w-[min(20rem,85vw)] max-w-none animate-rise overflow-y-auto overscroll-contain bg-sheet p-0 text-carbon open:flex open:flex-col"
      >
        <div className="flex items-center justify-between gap-4 px-4 py-2">
          <Brand onNavigate={close} />
          <button
            type="button"
            onClick={close}
            className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold"
          >
            Close
          </button>
        </div>
        <SectionNav onNavigate={close} adminLinks={adminLinks} />
        {account ? <div className="mt-auto pt-2">{account}</div> : null}
      </dialog>
    </>
  );
}
