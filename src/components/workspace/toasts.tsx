"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * Toasts for the person's own actions only ("Moved 101 INC to Interested",
 * with Undo). Teammates' changes never toast; they flash in place. At most
 * three at once; each stays six seconds, longer while hovered or focused.
 *
 * A modal <dialog> sits in the browser's top layer and makes the rest of the
 * page inert, so toasts rendered in the page would be hidden behind an open
 * slide-over and their Undo unclickable. Each Modal therefore renders a
 * <ToastOutlet />, and the toasts render inside the most recently opened one.
 *
 * While the JustCall dialer dock is open in the bottom-right corner (unit
 * 2.6b, `data-dialer-open` on <html>), toasts on wider screens move left of it.
 */

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastInput {
  message: string;
  tone?: "done" | "error";
  action?: ToastAction;
  /** Unit 3.26: a second action after `action` (an outcome's "Undo" and "Open step"). */
  secondAction?: ToastAction;
}

interface Toast extends ToastInput {
  id: number;
}

const ToastContext = createContext<((toast: ToastInput) => void) | null>(null);
const OutletContext = createContext<((element: HTMLElement) => () => void) | null>(null);

export function useToast(): (toast: ToastInput) => void {
  const value = useContext(ToastContext);
  if (!value) throw new Error("useToast needs <ToastProvider>.");
  return value;
}

/** Where toasts show while the enclosing modal dialog is open (see the module comment). */
export function ToastOutlet() {
  const register = useContext(OutletContext);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!register || !ref.current) return;
    return register(ref.current);
  }, [register]);
  return <div ref={ref} />;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [outlets, setOutlets] = useState<HTMLElement[]>([]);
  const next = useRef(1);

  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((t) => t.id !== id)), []);
  const push = useCallback((toast: ToastInput) => {
    const id = next.current++;
    setToasts((list) => [...list.slice(-2), { ...toast, id }]);
  }, []);
  const register = useCallback((element: HTMLElement) => {
    setOutlets((list) => [...list, element]);
    return () => setOutlets((list) => list.filter((e) => e !== element));
  }, []);

  const value = useMemo(() => push, [push]);
  const outlet = outlets.at(-1);

  const region = (
    <section
      aria-label="Notifications"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] in-data-dialer-docked:pb-[calc(max(0.75rem,env(safe-area-inset-bottom))+3.25rem)] sm:items-end sm:px-5 sm:pb-5 sm:in-data-dialer-docked:pb-[4.25rem] sm:in-data-dialer-open:pr-[calc(367px+2rem)]"
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} dismiss={dismiss} />
      ))}
    </section>
  );

  return (
    <ToastContext.Provider value={value}>
      <OutletContext.Provider value={register}>
        {children}
        {outlet ? createPortal(region, outlet) : region}
      </OutletContext.Provider>
    </ToastContext.Provider>
  );
}

function ToastItem({ toast, dismiss }: { toast: Toast; dismiss: (id: number) => void }) {
  const [held, setHeld] = useState(false);
  const { id, tone } = toast;
  // `dismiss` is stable, so a new toast arriving doesn't restart this timer.
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => dismiss(id), tone === "error" ? 9000 : 6000);
    return () => clearTimeout(timer);
  }, [held, dismiss, id, tone]);
  const onDismiss = () => dismiss(id);

  return (
    <div
      role={toast.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className={[
        "pointer-events-auto flex w-full max-w-md animate-rise items-center gap-3 rounded-panel py-2.5 pr-2 pl-4 text-sm shadow-[0_8px_24px_rgb(18_21_49/0.25)]",
        toast.tone === "error" ? "bg-stop text-white" : "bg-carbon text-sheet",
      ].join(" ")}
    >
      <p className="min-w-0 flex-1 leading-snug">{toast.message}</p>
      {/* Unit 3.26: up to two actions; on a narrow phone they stack, so nothing scrolls sideways. */}
      {toast.action || toast.secondAction ? (
        <div className="flex shrink-0 flex-col items-stretch min-[26rem]:flex-row">
          {[toast.action, toast.secondAction].map((action) =>
            action ? (
              <button
                key={action.label}
                type="button"
                onClick={() => {
                  action.run();
                  onDismiss();
                }}
                className="min-h-10 shrink-0 rounded-chip px-3 font-semibold whitespace-nowrap underline-offset-2 hover:underline"
              >
                {action.label}
              </button>
            ) : null,
          )}
        </div>
      ) : null}
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="inline-flex size-10 shrink-0 items-center justify-center rounded-chip opacity-80 hover:opacity-100"
      >
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    </div>
  );
}
