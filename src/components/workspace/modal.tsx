"use client";

import { useEffect, useRef } from "react";
import { ToastOutlet } from "./toasts";

/**
 * A native modal <dialog>, open while mounted: focus moves in, Escape and a
 * click on the backdrop close it, and the page behind is inert. The parent
 * unmounts it in `onClose`.
 */
export function Modal({
  label,
  onClose,
  className,
  children,
  initialFocus,
  keepOpen = false,
}: {
  label: string;
  onClose: () => void;
  className: string;
  children: React.ReactNode;
  /** CSS selector of the element to focus first (defaults to the browser's choice). */
  initialFocus?: string;
  /** Run 4: Call and Email inside keep this dialog open behind the dock (`keepOpenBehind`) instead of closing it. */
  keepOpen?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    if (initialFocus) dialog.querySelector<HTMLElement>(initialFocus)?.focus();
    // `close` is dispatched as a task, so a close from an earlier cleanup (React
    // runs effects twice in development) can arrive after showModal() reopened
    // the dialog; only a dialog that is really closed means "closed".
    const handleClose = () => {
      if (!dialog.open) onCloseRef.current();
    };
    dialog.addEventListener("close", handleClose);
    return () => {
      dialog.removeEventListener("close", handleClose);
      if (dialog.open) dialog.close();
    };
  }, [initialFocus]);

  return (
    <dialog
      ref={ref}
      aria-label={label}
      data-keep-open={keepOpen ? "true" : undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) ref.current?.close();
      }}
      onKeyDown={(event) => {
        // A dialog kept open behind the dock (`keepOpenBehind`) is no longer modal, so the browser no
        // longer closes it on Escape by itself.
        if (event.key === "Escape" && !event.defaultPrevented && ref.current && !ref.current.matches(":modal")) {
          event.preventDefault();
          ref.current.close();
        }
      }}
      className={className}
    >
      {children}
      <ToastOutlet />
    </dialog>
  );
}

/** Closes the nearest open dialog (for "Close" buttons inside a Modal). */
export function closeDialogOf(element: HTMLElement | null) {
  element?.closest("dialog")?.close();
}

/**
 * Run 4 (walkthrough friction 5): Call and Email inside the lead slide-over
 * used to close it, because a modal dialog makes the dialer dock and the
 * compose panel behind it unusable. Instead the nearest modal dialog stays
 * open but stops being modal: it is shown again with `show()`, so the page
 * (the dock and the compose panel, which sit above it) can be used, and the
 * rep's lead stays on screen. `Modal` ignores the `close` this causes (the
 * dialog is open again by the time the event arrives), and still closes on
 * Escape and on Close.
 */
export function keepOpenBehind(element: HTMLElement | null) {
  const dialog = element?.closest("dialog");
  if (!dialog || !dialog.open) return;
  // Only a dialog made for it (the slide-over, `Modal`'s `keepOpen`); any other one (the bell's panel) closes, as before.
  if (dialog.dataset.keepOpen !== "true") {
    dialog.close();
    return;
  }
  if (!dialog.matches(":modal")) return;
  dialog.close();
  dialog.show();
  dialog.dataset.behind = "true";
}
