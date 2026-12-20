"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isHandheld } from "@/lib/click-to-call";
import {
  DIALER_FRAME,
  DIALER_LOAD_TIMEOUT_MS,
  DIALER_LOGIN_CHECK_TIMEOUT_MS,
  DIALER_SIGNED_OUT_POLL_MS,
  ENDED_CALL_SHOWN_MS,
  callLine,
  dockPillLabel,
  dockReducer,
  dockStatusLine,
  initialDockState,
  isDialableNumber,
  isDockUsable,
  withOff,
  type DialerClient,
  type DialerFactory,
  type DialerHandlers,
  type DockState,
} from "@/lib/dialer";

/**
 * The embedded JustCall dialer (unit 2.6b): a dock in the bottom-right corner
 * of every signed-in page on a computer, holding JustCall's own dialer (the
 * Dialer SDK's iframe). It is mounted once in the workspace shell
 * (WorkspaceProvider, in the (app) layout), so moving between pages keeps the
 * same frame and an ongoing call. Phones and tablets get no dock: "Call" opens
 * the JustCall app there, as in unit 2.6.
 *
 * "Call" (CallButton) asks the server first; only when the server agrees does
 * it hand the returned number to the dock (`dial`), which opens the dock.
 * When the dock can't take it (still loading, not signed in to JustCall,
 * failed, turned off) `usable` is false and "Call" opens JustCall's web
 * dialer in its own window instead.
 *
 * Our styling covers the dock's frame (header, status line, minimise, turn
 * off), never JustCall's dialer inside it. Turning the dock off is remembered
 * in this browser (`ppcrm:dialer-dock`), and can't be done during a call.
 *
 * Hydration: the Call buttons read the dock through a store that never
 * changes identity (`DockStore`, with useSyncExternalStore and a server
 * snapshot), not through a context value that changes. A context change
 * above a page boundary that is still streaming in would make React drop the
 * server's HTML for that boundary and render it again in the browser (the
 * same reason the live hooks use `useStoreView`, docs/architecture.md).
 */

const STORAGE_KEY = "ppcrm:dialer-dock";
const STORAGE_EVENT = "ppcrm:dialer-dock";
const CONTAINER_ID = "properlypr-justcall-dialer";

export interface DockView {
  /** What the dock shows ("off" when turned off). */
  state: DockState;
  /** The clock for "On a call 0:42" (ticks while a call is live). */
  now: number;
  /** Whether "Call" should put its number here rather than open JustCall's window. */
  usable: boolean;
}

/** What the server rendered, and what every Call button sees while it hydrates: no dock. */
const SERVER_VIEW: DockView = { state: initialDockState, now: 0, usable: false };

type DialInput = { leadId: string; label: string; number: string };

/** The dock as the Call buttons see it; one per workspace, never replaced. */
export class DockStore {
  private view: DockView = SERVER_VIEW;
  private listeners = new Set<() => void>();
  private dialer: (input: DialInput) => boolean = () => false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.view;
  getServerSnapshot = () => SERVER_VIEW;

  /** The provider publishes what the dock shows. */
  publish(view: DockView) {
    if (view.state === this.view.state && view.now === this.view.now && view.usable === this.view.usable) return;
    this.view = view;
    for (const listener of this.listeners) listener();
  }

  /** The provider's dial (see `dial`). */
  setDialer(dialer: (input: DialInput) => boolean) {
    this.dialer = dialer;
  }

  /**
   * Puts a number the server has just approved into JustCall's dialer and
   * opens the dock. Returns false (and dials nothing) when the dock can't
   * take it.
   */
  dial(input: DialInput): boolean {
    return this.dialer(input);
  }
}

const DockContext = createContext<DockStore | null>(null);
const noSubscribe = () => () => {};
const serverView = () => SERVER_VIEW;

/** The dock's controls, or null outside the workspace. Stable: reading it never re-renders anything. */
export function useDialerDock(): DockStore | null {
  return useContext(DockContext);
}

/** What the dock shows, for rendering (no dock while hydrating, and on phones). */
export function useDialerDockView(): DockView {
  const store = useContext(DockContext);
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? serverView, store?.getServerSnapshot ?? serverView);
}

/**
 * Only this tab's own Turn off / Turn on: another tab's choice (the `storage`
 * event) is not followed live, since it would tear down this tab's frame and
 * any call in it. Other tabs pick the choice up when they next load.
 */
function subscribeOff(onChange: () => void) {
  window.addEventListener(STORAGE_EVENT, onChange);
  return () => window.removeEventListener(STORAGE_EVENT, onChange);
}

function readOff(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "off";
  } catch {
    return false;
  }
}

function writeOff(off: boolean) {
  try {
    if (off) window.localStorage.setItem(STORAGE_KEY, "off");
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage blocked: the choice lasts until the page is reloaded.
  }
  window.dispatchEvent(new Event(STORAGE_EVENT));
}

async function loadFactory(testDialer: boolean): Promise<DialerFactory> {
  // `process.env.NODE_ENV` is replaced at build time, so a production build drops the fake altogether.
  if (process.env.NODE_ENV !== "production" && testDialer) return (await import("./fake-dialer-client")).createFakeDialerClient;
  return (await import("./justcall-sdk-client")).createJustCallSdkClient;
}

export function DialerDockProvider({ testDialer, children }: { testDialer: boolean; children: React.ReactNode }) {
  // The server and the first render in the browser have no dock; it appears right after hydration on a computer.
  const handheld = useSyncExternalStore(noSubscribe, () => isHandheld(navigator), () => true);
  const off = useSyncExternalStore(subscribeOff, readOff, () => false);
  const enabled = !handheld;

  const [store] = useState(() => new DockStore());
  const [reduced, dispatch] = useReducer(dockReducer, initialDockState);
  const state = useMemo(() => withOff(reduced, off), [reduced, off]);
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<DialerClient | null>(null);
  const checkRef = useRef<() => void>(() => {});
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  });

  // Build the dialer once per page load (and again after Turn on / Try again).
  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || off || !container) return;
    let cancelled = false;
    let client: DialerClient | null = null;
    let loadedBeforeClient = false;
    let loginTimer: ReturnType<typeof setTimeout> | undefined;

    const check = () => {
      if (cancelled) return;
      if (!client) {
        loadedBeforeClient = true;
        return;
      }
      let answered = false;
      clearTimeout(loginTimer);
      loginTimer = setTimeout(() => {
        if (!answered && !cancelled) dispatch({ type: "unavailable", reason: "no-answer" });
      }, DIALER_LOGIN_CHECK_TIMEOUT_MS);
      client.isLoggedIn().then(
        (yes) => {
          answered = true;
          clearTimeout(loginTimer);
          if (!cancelled) dispatch(yes ? { type: "logged-in", account: null } : { type: "logged-out" });
        },
        () => {
          answered = true;
          clearTimeout(loginTimer);
          if (!cancelled) dispatch({ type: "unavailable", reason: "no-answer" });
        },
      );
    };
    checkRef.current = check;

    const loadTimer = setTimeout(() => {
      if (!cancelled) dispatch({ type: "unavailable", reason: "timeout" });
    }, DIALER_LOAD_TIMEOUT_MS);
    const handlers: DialerHandlers = {
      onReady: () => {
        if (cancelled) return;
        clearTimeout(loadTimer);
        dispatch({ type: "frame-loaded" });
        check();
      },
      onLogin: (account) => {
        if (!cancelled) dispatch({ type: "logged-in", account });
      },
      onLogout: () => {
        if (!cancelled) dispatch({ type: "logged-out" });
      },
      onRinging: (data) => {
        if (!cancelled) dispatch({ type: "ringing", data, at: Date.now() });
      },
      onAnswered: (data) => {
        if (!cancelled) dispatch({ type: "answered", data, at: Date.now() });
      },
      onEnded: (data) => {
        if (!cancelled) dispatch({ type: "ended", data, at: Date.now() });
      },
    };

    loadFactory(testDialer)
      .then((factory) => (cancelled ? null : factory(container, handlers)))
      .then(
        (built) => {
          if (!built) return;
          if (cancelled) {
            built.destroy();
            return;
          }
          client = built;
          clientRef.current = built;
          if (loadedBeforeClient) check();
        },
        (error: unknown) => {
          if (cancelled) return;
          clearTimeout(loadTimer);
          console.warn("JustCall's dialer didn't load; Call opens JustCall's window instead.", error instanceof Error ? error.message : error);
          dispatch({ type: "unavailable", reason: "load-failed" });
        },
      );

    return () => {
      cancelled = true;
      clearTimeout(loadTimer);
      clearTimeout(loginTimer);
      client?.destroy();
      if (clientRef.current === client) clientRef.current = null;
      checkRef.current = () => {};
      // Whatever the dialer left in the container (an iframe that failed half-way).
      container.replaceChildren();
    };
  }, [enabled, off, attempt, testDialer]);

  // Not signed in to JustCall in the frame, or the frame didn't answer the
  // first question (JustCall's page may not have been listening yet): ask
  // again now and then, in case it doesn't tell us by itself.
  const askAgain =
    state.availability === "signed-out" || (state.availability === "unavailable" && state.reason === "no-answer");
  useEffect(() => {
    if (!askAgain) return;
    const timer = setInterval(() => checkRef.current(), DIALER_SIGNED_OUT_POLL_MS);
    return () => clearInterval(timer);
  }, [askAgain]);

  // The clock for "On a call 0:42".
  const live = state.call !== null && state.call.phase !== "ended";
  useEffect(() => {
    if (!live) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [live]);

  // "Call ended, 1:03" fades after a while.
  const endedSid = state.call?.phase === "ended" ? state.call.callSid : null;
  useEffect(() => {
    if (endedSid === null) return;
    const timer = setTimeout(() => dispatch({ type: "expire-call", callSid: endedSid }), ENDED_CALL_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [endedSid]);

  // Toasts move out of the open dock's way (src/components/workspace/toasts.tsx),
  // and the table's bulk bar sits above the pill (src/components/leads/smart-table.tsx).
  const dockOpen = enabled && !off && expanded;
  useEffect(() => {
    const root = document.documentElement;
    if (dockOpen) root.dataset.dialerOpen = "";
    else delete root.dataset.dialerOpen;
    return () => {
      delete root.dataset.dialerOpen;
    };
  }, [dockOpen]);
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    root.dataset.dialerDocked = "";
    return () => {
      delete root.dataset.dialerDocked;
    };
  }, [enabled]);

  useEffect(() => {
    store.setDialer(({ leadId, label, number }) => {
      const client = clientRef.current;
      // Only a number shaped like the server's, into a dialer that is up and signed in.
      if (!client || !isDockUsable(stateRef.current) || !isDialableNumber(number)) return false;
      try {
        client.dialNumber(number);
      } catch {
        return false;
      }
      dispatch({ type: "dialed", dialed: { leadId, label, number, at: Date.now() } });
      setExpanded(true);
      return true;
    });
    return () => store.setDialer(() => false);
  }, [store]);

  // What the Call buttons see (after hydration; see DockStore).
  const usable = enabled && isDockUsable(state);
  useEffect(() => {
    store.publish(enabled ? { state, now, usable } : SERVER_VIEW);
  }, [store, enabled, state, now, usable]);

  return (
    <DockContext.Provider value={store}>
      {children}
      {enabled ? (
        <Dock
          state={state}
          now={now}
          expanded={expanded}
          containerRef={containerRef}
          onExpand={() => setExpanded(true)}
          onCollapse={() => setExpanded(false)}
          onTurnOff={() => {
            setExpanded(false);
            writeOff(true);
          }}
          onTurnOn={() => {
            dispatch({ type: "start" });
            writeOff(false);
            setExpanded(true);
          }}
          onRetry={() => {
            dispatch({ type: "start" });
            setAttempt((n) => n + 1);
          }}
        />
      ) : null}
    </DockContext.Provider>
  );
}

function Dot({ state }: { state: DockState }) {
  const live = state.call !== null && state.call.phase !== "ended";
  const tone =
    live || state.availability === "ready"
      ? "bg-focus"
      : state.availability === "unavailable"
        ? "bg-stop"
        : state.availability === "signed-out"
          ? "bg-slip"
          : "bg-ruling";
  return <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-full ${tone} ${live ? "animate-pulse-dot" : ""}`} />;
}

function Dock({
  state,
  now,
  expanded,
  containerRef,
  onExpand,
  onCollapse,
  onTurnOff,
  onTurnOn,
  onRetry,
}: {
  state: DockState;
  now: number;
  expanded: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onExpand: () => void;
  onCollapse: () => void;
  onTurnOff: () => void;
  onTurnOn: () => void;
  onRetry: () => void;
}) {
  const off = state.availability === "off";
  const live = state.call !== null && state.call.phase !== "ended";
  const open = expanded && !off;

  return (
    <>
      {off ? null : (
        <section
          id="dialer-dock-panel"
          aria-label="JustCall dialer"
          data-dialer-dock={open ? "open" : "collapsed"}
          data-dialer-availability={state.availability}
          // Collapsed, the frame stays loaded (and a call goes on) but is out of sight and out of reach.
          className={`fixed right-3 bottom-3 z-40 flex max-h-[calc(100dvh-1.5rem)] w-[calc(365px+2px)] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-panel border border-ruling bg-sheet text-carbon shadow-[0_12px_40px_rgb(18_21_49/0.28)] ${
            open ? "" : "invisible pointer-events-none"
          }`}
        >
          <div className="flex items-center gap-2 border-b border-ruling py-1.5 pr-1.5 pl-3">
            <Dot state={state} />
            <h2 className="text-sm font-semibold">JustCall</h2>
            <span className="min-w-0 flex-1" />
            <button
              type="button"
              onClick={onCollapse}
              aria-label="Minimise the dialer"
              className="inline-flex size-9 items-center justify-center rounded-chip hover:bg-wash"
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M3 11h10" />
              </svg>
            </button>
            <button
              type="button"
              onClick={onTurnOff}
              disabled={live}
              aria-label="Turn off the dialer"
              title={live ? "End the call first" : "Turn off the dialer (Call opens JustCall in its own window)"}
              className="inline-flex size-9 items-center justify-center rounded-chip hover:bg-wash disabled:opacity-40"
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
          <p role="status" data-dialer-status className="border-b border-ruling px-3 py-2 text-sm leading-snug break-words">
            {dockStatusLine(state, now)}
          </p>
          {state.availability === "unavailable" ? (
            <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-copy">
              <span className="min-w-0 flex-1">Check that you can open app.justcall.io in this browser.</span>
              <button
                type="button"
                onClick={onRetry}
                className="min-h-9 rounded-chip border border-ruling px-3 font-semibold text-carbon hover:bg-wash"
              >
                Try again
              </button>
            </div>
          ) : null}
          {/* JustCall's frame goes in here (the SDK appends it); React never renders children into it. */}
          <div className="min-h-0 overflow-auto">
            <div
              id={CONTAINER_ID}
              ref={containerRef}
              style={{ width: DIALER_FRAME.width + 2, height: DIALER_FRAME.height + 2 }}
              className="max-w-full"
            />
          </div>
        </section>
      )}
      {open ? null : (
        <button
          type="button"
          onClick={off ? onTurnOn : onExpand}
          aria-expanded={off ? undefined : false}
          aria-controls={off ? undefined : "dialer-dock-panel"}
          data-dialer-pill={state.availability}
          className="fixed right-3 bottom-3 z-40 inline-flex min-h-11 max-w-[calc(100vw-1.5rem)] items-center gap-2 rounded-full border border-ruling bg-sheet px-4 text-sm font-semibold text-carbon shadow-[0_6px_20px_rgb(18_21_49/0.22)] hover:bg-wash"
        >
          <Dot state={state} />
          <span>{off ? "Turn on JustCall dialer" : "JustCall"}</span>
          {off ? null : (
            <span className="truncate font-normal text-copy" data-dialer-pill-label>
              {state.call ? callLine(state.call, now) : dockPillLabel(state, now)}
            </span>
          )}
        </button>
      )}
    </>
  );
}
