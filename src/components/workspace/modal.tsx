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
}: {
  label: string;
  onClose: () => void;
  className: string;
  children: React.ReactNode;
  /** CSS selector of the element to focus first (defaults to the browser's choice). */
  initialFocus?: string;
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
      onClick={(event) => {
        if (event.target === event.currentTarget) ref.current?.close();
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
