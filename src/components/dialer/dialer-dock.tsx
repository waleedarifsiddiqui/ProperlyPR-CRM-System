"use client";

import { usePathname } from "next/navigation";
import {
  Suspense,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { CallOutcomePrompt, CallOutcomeResult } from "@/components/dock/call-outcome-prompt";
import { CallScriptPanel } from "@/components/dock/call-script-panel";
import { DialEntry } from "@/components/dock/dial-entry";
import { InboundCallCard } from "@/components/dock/inbound-call-card";
import { OverlayTour } from "@/components/tours/overlay-tour";
import { useLeadChanges, useLeadHidden, useLeadTrashed } from "@/components/workspace/live";
import {
  isHandheld,
  JUSTCALL_DIALER_WINDOW,
  JUSTCALL_DIALER_WINDOW_NAME,
  JUSTCALL_WEB_DIALER_URL,
} from "@/lib/click-to-call";
import type { DockSuggestion } from "@/lib/dock";
import {
  DIALER_FRAME,
  DIALER_LOAD_TIMEOUT_MS,
  DIALER_LOGIN_CHECK_TIMEOUT_MS,
  DIALER_SIGNED_OUT_POLL_MS,
  ENDED_CALL_SHOWN_MS,
  PENDING_DIAL_MS,
  callLine,
  dockNotReadyReason,
  dockPillLabel,
  dockReducer,
  dockStatusLine,
  endOpensPrompt,
  initialDockState,
  isDialableNumber,
  isDockUsable,
  pendingDialLine,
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
 * same frame and an ongoing call. Phones and tablets get no JustCall frame:
 * "Call" opens the JustCall app there, as in unit 2.6 (see unit 2.14 below).
 *
 * "Call" (CallButton) asks the server first; only when the server agrees does
 * it hand the returned number to the dock (`callFromButton`), which opens the
 * dock. Unit 3.33 (docs/done/in-app-dialer.md): on a computer a phone button
 * never opens JustCall's window. Pressed while the dock is turned off, it
 * turns the dock back on (`wake`, at the press, so JustCall loads while the
 * server answers). When the dock can't take the number yet (still loading,
 * not signed in to JustCall, failed), the dock opens with the number in its
 * field and the reason on its status line, and the number waits (one at a
 * time, the newest press wins) and is dialled as soon as the dock is ready;
 * it is dropped after `PENDING_DIAL_MS`, when the person moves to another
 * page, or when the dock is turned off. JustCall's separate window is only
 * behind the dock's "Open JustCall in a window" link.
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
 *
 * Unit 2.14 (the always-on dock; docs/done/dock.md): the "JustCall" pill is
 * on every signed-in page on a computer and on a phone, in one row with the
 * "Email" pill (`[data-dock-pills]`, a row the compose panel puts its pill
 * in too, `useDockPills`). The dock has its own number field with suggestions
 * (src/components/dock/dial-entry.tsx) above JustCall's frame. On a phone or
 * tablet there is no JustCall frame: the pill opens the same number field in
 * a panel (the whole screen on a phone), and Call opens the JustCall app, as
 * the record's Call does there. "c" (when not typing) opens the number field.
 *
 * Unit 3.25 (docs/done/call-outcome-prompt.md): when JustCall's dialer
 * reports that a call made from the CRM has ended, the dock opens with the
 * outcome prompt above the number field (src/components/dock/call-outcome-prompt.tsx;
 * `DockState.prompt`). It is part of the dock, never a modal: the page stays
 * usable. Phones have no JustCall frame and so no call events: no prompt there.
 *
 * Unit 3.9 (docs/done/inbound-calls.md): an incoming call opens the dock with
 * the caller card (src/components/dock/inbound-call-card.tsx) above the
 * prompt; once an answered incoming call has ended, the card offers the same
 * outcome prompt for its lead (the `inbound-prompt` action). Phones: none
 * (the JustCall app's calls don't reach the page; docs/known-limits.md).
 *
 * Unit 3.11 (docs/done/call-scripts.md): while a call to a known lead rings
 * or is answered (the CRM's Call set `DockCall.leadId`; for an incoming
 * call, the lead the caller card settled on), the dock shows the call's
 * script (src/components/dock/call-script-panel.tsx) after the caller card:
 * beside the dock from `lg`, inside it below. Gone once the call ends (the
 * outcome prompt takes its place); ticks still waiting are sent then.
 */

const STORAGE_KEY = "ppcrm:dialer-dock";
const STORAGE_EVENT = "ppcrm:dialer-dock";
const CONTAINER_ID = "properlypr-justcall-dialer";

export interface DockView {
  /** What the dock shows ("off" when turned off). */
  state: DockState;
  /** The clock for "On a call 0:42" (ticks while a call is live). */
  now: number;
  /** Whether JustCall's dialer in the dock can take a number right now. */
  usable: boolean;
}

/** What the server rendered, and what every Call button sees while it hydrates: no dock. */
const SERVER_VIEW: DockView = { state: initialDockState, now: 0, usable: false };

type DialInput = { leadId: string | null; label: string; number: string; webDialerUrl?: string };

/** Unit 3.33: what a phone button hands the dock once the server has agreed to the call. */
export type ButtonCallInput = { leadId: string; label: string; number: string; phoneDisplay: string; webDialerUrl: string };

/**
 * Unit 3.33: what the dock did with a phone button's number: dialled it now,
 * left it waiting in the open dock until the dock is ready, or couldn't take
 * it at all (no JustCall dock in this browser, or not a number shaped like
 * the server's).
 */
export type ButtonCallOutcome = "dialed" | "waiting" | "no-dock";

/** A phone button's number waiting for the dock (unit 3.33). */
type PendingDial = ButtonCallInput & { at: number };

/** Unit 3.33: what the dock's number field is filled with when a phone button's number waits. */
type EntrySeed = { key: number; value: string; picked: DockSuggestion };

/** The dock as the Call buttons see it; one per workspace, never replaced. */
export class DockStore {
  private view: DockView = SERVER_VIEW;
  private listeners = new Set<() => void>();
  private dialer: (input: DialInput) => boolean = () => false;
  private caller: (input: ButtonCallInput) => ButtonCallOutcome = () => "no-dock";
  private waker: () => void = () => {};
  private opener: () => void = () => {};

  /** The provider's "open the dock at its number field" (the pill, and the "c" key). */
  setOpener(opener: () => void) {
    this.opener = opener;
  }

  /** Opens the dock (turning it on if it was off) with the cursor in its number field. */
  openToDial() {
    this.opener();
  }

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

  /** The provider's phone-button call and wake-up (see `callFromButton`, `wake`). */
  setCaller(caller: (input: ButtonCallInput) => ButtonCallOutcome, waker: () => void) {
    this.caller = caller;
    this.waker = waker;
  }

  /**
   * Unit 3.33: a phone button was pressed (on a computer). Turns the dock
   * back on if it was off, so JustCall starts loading while the server
   * answers. Opens nothing.
   */
  wake() {
    this.waker();
  }

  /**
   * Unit 3.33: a number the server has just approved for a phone button.
   * Dialled now when the dock is ready; otherwise the dock opens with the
   * number in its field and the reason, and dials it as soon as it is ready.
   * Never opens a window.
   */
  callFromButton(input: ButtonCallInput): ButtonCallOutcome {
    return this.caller(input);
  }
}

const DockContext = createContext<DockStore | null>(null);
/**
 * Unit 2.14: the row the dock's pills sit in (the compose panel puts its pill
 * here too). Handed down as a store that never changes identity: the provider
 * wraps the page, and a context value that changed when the row mounted would
 * reach every Suspense boundary still hydrating, which React then throws away
 * and renders again in the browser (the server's copy stayed hidden in the page).
 */
class PillsSlot {
  private element: HTMLElement | null = null;
  private listeners = new Set<() => void>();
  getSnapshot = (): HTMLElement | null => this.element;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  /** The row's ref callback. */
  set = (element: HTMLElement | null): void => {
    if (this.element === element) return;
    this.element = element;
    for (const listener of this.listeners) listener();
  };
}

const PillsContext = createContext<PillsSlot | null>(null);
const noSubscribe = () => () => {};
const serverView = () => SERVER_VIEW;
const noPills = (): HTMLElement | null => null;

/** The element the dock's pills go in, or null (before hydration, and outside the workspace). */
export function useDockPills(): HTMLElement | null {
  const slot = useContext(PillsContext);
  return useSyncExternalStore(slot?.subscribe ?? noSubscribe, slot?.getSnapshot ?? noPills, noPills);
}

/** How this browser calls: JustCall's frame in the dock (a computer), or the JustCall app (a phone or tablet). Null on the server. */
type DockMode = "embedded" | "app";
const modeSnapshot = (): DockMode => (isHandheld(navigator) ? "app" : "embedded");
const noMode = (): DockMode | null => null;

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

/**
 * Unit 3.33 (docs/done/in-app-dialer.md rule 4): the dock's "Open JustCall in
 * a window" link, the only way to JustCall's separate window on a computer
 * (for a browser where the dialer in the dock can't work, e.g. the microphone
 * is blocked for the CRM). The small window JustCall's guide suggests; it
 * gets no handle back to the CRM's page.
 */
function openJustCallWindow(url: string) {
  window.open(
    url,
    JUSTCALL_DIALER_WINDOW_NAME,
    `popup,width=${JUSTCALL_DIALER_WINDOW.width},height=${JUSTCALL_DIALER_WINDOW.height},noopener,noreferrer`,
  );
}

/** Unit 3.33: a phone button's lead, as the dock's number field shows a picked lead. */
function seedPick(input: ButtonCallInput): DockSuggestion {
  return {
    leadId: input.leadId,
    organizationName: input.label,
    personName: null,
    phone: input.number.slice(2),
    phoneDisplay: input.phoneDisplay,
    workingEmail: null,
    blocked: null,
  };
}

/**
 * Unit 3.33: tells the dock when the page's address changes (a waiting phone
 * button's number is dropped then). Reads the pathname, so it sits in its own
 * <Suspense> (cacheComponents); the slide-over's ?lead= isn't a new page.
 */
function PathWatcher({ onChange }: { onChange: (pathname: string) => void }) {
  const pathname = usePathname();
  useEffect(() => {
    onChange(pathname);
  }, [pathname, onChange]);
  return null;
}

async function loadFactory(testDialer: boolean): Promise<DialerFactory> {
  // `process.env.NODE_ENV` is replaced at build time, so a production build drops the fake altogether.
  if (process.env.NODE_ENV !== "production" && testDialer) return (await import("./fake-dialer-client")).createFakeDialerClient;
  return (await import("./justcall-sdk-client")).createJustCallSdkClient;
}

export function DialerDockProvider({ testDialer, children }: { testDialer: boolean; children: React.ReactNode }) {
  // The server and the first render in the browser have no dock; it appears right after hydration
  // (JustCall's frame on a computer, the number field and the JustCall app on a phone).
  const mode = useSyncExternalStore(noSubscribe, modeSnapshot, noMode);
  const off = useSyncExternalStore(subscribeOff, readOff, () => false);
  const enabled = mode === "embedded";

  const [store] = useState(() => new DockStore());
  const [reduced, dispatch] = useReducer(dockReducer, initialDockState);
  const state = useMemo(() => withOff(reduced, off), [reduced, off]);
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(0);
  const [focusKey, setFocusKey] = useState(0);
  // Unit 3.11: the lead the caller card settled on for the incoming call on screen (keyed by that call).
  const [inboundLead, setInboundLead] = useState<{ key: string; leadId: string } | null>(null);
  // Unit 3.33: a phone button's number waiting for the dock to be ready, and what the number field was filled with.
  const [pending, setPending] = useState<PendingDial | null>(null);
  const [seed, setSeed] = useState<EntrySeed | null>(null);
  const pendingHidden = useLeadHidden(pending?.leadId ?? "");
  const pendingTrashed = useLeadTrashed(pending?.leadId ?? "");
  // Unit 3.35e: the dock's element, for its first-run tour (which looks for its parts only inside it).
  const [dockElement, setDockElement] = useState<HTMLElement | null>(null);
  const [slot] = useState(() => new PillsSlot());
  const pills = useSyncExternalStore(slot.subscribe, slot.getSnapshot, noPills);
  const setPillsRow = useCallback((element: HTMLDivElement | null) => slot.set(element), [slot]);
  const containerRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<DialerClient | null>(null);
  const checkRef = useRef<() => void>(() => {});
  const stateRef = useRef(state);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    stateRef.current = state;
    enabledRef.current = enabled;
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
        if (cancelled) return;
        dispatch({ type: "ringing", data, at: Date.now() });
        // Unit 3.9: an incoming call opens the dock, with the caller card.
        if (data.direction === "inbound") setExpanded(true);
      },
      onAnswered: (data) => {
        if (!cancelled) dispatch({ type: "answered", data, at: Date.now() });
      },
      onEnded: (data) => {
        if (cancelled) return;
        // Unit 3.25: a call made from the CRM ended: the dock opens with the outcome prompt.
        const opens = endOpensPrompt(stateRef.current, data);
        dispatch({ type: "ended", data, at: Date.now() });
        if (opens) setExpanded(true);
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
          console.warn("JustCall's dialer didn't load in the dock.", error instanceof Error ? error.message : error);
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
  // and the table's bulk bar sits above the pills (src/components/leads/smart-table.tsx).
  // Unit 2.14: the pills are on every page on phones too, so `data-dialer-docked` is always set once hydrated.
  const dockOpen = (enabled && !off && expanded) || (mode === "app" && expanded);
  useEffect(() => {
    const root = document.documentElement;
    if (dockOpen) root.dataset.dialerOpen = "";
    else delete root.dataset.dialerOpen;
    return () => {
      delete root.dataset.dialerOpen;
    };
  }, [dockOpen]);
  useEffect(() => {
    if (mode === null) return;
    const root = document.documentElement;
    root.dataset.dialerDocked = "";
    return () => {
      delete root.dataset.dialerDocked;
    };
  }, [mode]);

  /** Turns the dock back on if the person had turned it off (a new dialer starts loading). */
  // Decided by what this tab shows, not by the stored choice alone: another tab's Turn off is in storage before
  // this tab has rendered it (it is read at this tab's next render; subscribeOff only hears this tab's own
  // choice), and restarting a dock that is still working here would leave it on "loading".
  const turnOn = useCallback(() => {
    if (stateRef.current.availability === "off") {
      dispatch({ type: "start" });
      writeOff(false);
    } else if (readOff()) {
      // Another tab turned its dock off; this tab's dock is on and in use, so only the stored choice changes.
      writeOff(false);
    }
  }, []);

  /** Puts a number into JustCall's dialer and opens the dock, if the dock can take it now. */
  const dialNow = useCallback((input: DialInput): boolean => {
    const client = clientRef.current;
    // Only a number shaped like the server's, into a dialer that is up and signed in.
    if (!client || !isDockUsable(stateRef.current) || !isDialableNumber(input.number)) return false;
    try {
      client.dialNumber(input.number);
    } catch {
      return false;
    }
    const { leadId, label, number, webDialerUrl } = input;
    dispatch({ type: "dialed", dialed: { leadId, label, number, at: Date.now(), webDialerUrl } });
    setExpanded(true);
    // Unit 3.33: whatever was dialled now replaces a phone button's number still waiting.
    setPending(null);
    return true;
  }, []);

  // The pill and the "c" key: open the dock at its number field (turning it back on if it was off).
  useEffect(() => {
    store.setOpener(() => {
      turnOn();
      setExpanded(true);
      setFocusKey((n) => n + 1);
    });
    return () => store.setOpener(() => {});
  }, [store, turnOn]);

  useEffect(() => {
    store.setDialer(dialNow);
    // Unit 3.33: a phone button's number, on a computer. Never a window.
    store.setCaller(
      (input) => {
        if (!enabledRef.current || !isDialableNumber(input.number)) return "no-dock";
        turnOn();
        if (dialNow(input)) {
          // A field still holding an earlier waiting number now shows this one, so it matches the status line.
          setSeed((previous) => (previous ? { key: previous.key + 1, value: input.phoneDisplay, picked: seedPick(input) } : previous));
          return "dialed";
        }
        // Not ready (loading, signed out, failed, just turned on): the dock opens with the number in its
        // field and the reason; the number waits for the dock (the newest press replaces an older one).
        setPending({ ...input, at: Date.now() });
        setSeed((previous) => ({
          key: (previous?.key ?? 0) + 1,
          value: input.phoneDisplay,
          picked: seedPick(input),
        }));
        setExpanded(true);
        return "waiting";
      },
      () => {
        if (enabledRef.current) turnOn();
      },
    );
    return () => {
      store.setDialer(() => false);
      store.setCaller(
        () => "no-dock",
        () => {},
      );
    };
  }, [store, dialNow, turnOn]);

  // What the Call buttons see (after hydration; see DockStore).
  const usable = enabled && isDockUsable(state);
  useEffect(() => {
    store.publish(enabled ? { state, now, usable } : SERVER_VIEW);
  }, [store, enabled, state, now, usable]);

  // Unit 3.33: the waiting number goes as soon as the dock is ready (signed in, loaded, tried again)...
  // (Handed to JustCall's frame from a task, after this render, as the dock's other calls into the frame are.)
  // Tried again every second while the dock says it is ready but the frame refuses it (e.g. it is reloading),
  // until it goes or the wait runs out. A lead moved to Trash or out of the person's reach meanwhile is dropped.
  const pendingGone = pendingHidden || pendingTrashed;
  useEffect(() => {
    if (!pending || !usable) return;
    const attempt = () => {
      if (pendingGone) setPending((current) => (current === pending ? null : current));
      else dialNow(pending);
    };
    const first = setTimeout(attempt, 0);
    const again = setInterval(attempt, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(again);
    };
  }, [pending, usable, pendingGone, dialNow]);
  // ...unless it waited too long (the number stays in the field; the person presses Call there)...
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(
      () => setPending((current) => (current === pending ? null : current)),
      Math.max(0, pending.at + PENDING_DIAL_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pending]);
  // ...or its lead may no longer be called (marked do not call or paused since the server approved the press,
  // heard live): the server's answer at the press doesn't outlive that...
  useLeadChanges((event) => {
    if (event.lead.doNotCall || event.lead.outreachBlock) {
      setPending((current) => (current && current.leadId === event.lead.id ? null : current));
    }
  });
  // ...or the person moved to another page.
  const lastPathname = useRef<string | null>(null);
  const onPathname = useCallback((pathname: string) => {
    if (lastPathname.current !== null && lastPathname.current !== pathname) setPending(null);
    lastPathname.current = pathname;
  }, []);

  const dialFromField = (input: DialInput) => store.dial(input);
  const notReady = dockNotReadyReason(state) ?? "";
  // Unit 3.33: the in-dock window link carries the number waiting (or just handed to the dialer), else opens JustCall's plain dialer.
  const windowUrl = pending?.webDialerUrl ?? state.dialed?.webDialerUrl ?? JUSTCALL_WEB_DIALER_URL;

  // Unit 3.25: the last CRM call's outcome prompt, or what JustCall's disposition logged in its place.
  const prompt = state.prompt;
  const promptNode = prompt ? (
    prompt.result === null ? (
      <CallOutcomePrompt
        key={`${prompt.leadId}:${prompt.callSid}:${prompt.ringingAt}`}
        prompt={prompt}
        onClose={() => dispatch({ type: "prompt-closed", callSid: prompt.callSid, leadId: prompt.leadId })}
        onResolved={(result) => dispatch({ type: "prompt-resolved", callSid: prompt.callSid, leadId: prompt.leadId, result })}
      />
    ) : (
      <CallOutcomeResult
        result={prompt.result}
        onDismiss={() => dispatch({ type: "prompt-closed", callSid: prompt.callSid, leadId: prompt.leadId })}
      />
    )
  ) : null;

  // Unit 3.9: the caller card while an incoming call is on screen (ringing, answered, and for a while after it ended).
  const inboundCall = state.call?.direction === "inbound" ? state.call : null;
  const inboundKey = inboundCall ? `${inboundCall.callSid}:${inboundCall.ringingAt}` : null;
  const inboundNode = inboundCall ? (
    <InboundCallCard
      key={inboundKey}
      call={inboundCall}
      onPrompt={(input) => {
        dispatch({ type: "inbound-prompt", ...input });
        setExpanded(true);
      }}
      onLead={(leadId) => setInboundLead(leadId && inboundKey ? { key: inboundKey, leadId } : null)}
    />
  ) : null;

  // Unit 3.11: the call's script while it rings or is answered, for a lead the dock knows.
  const liveCall = state.call && state.call.phase !== "ended" ? state.call : null;
  const scriptLeadId = liveCall
    ? liveCall.direction === "inbound"
      ? inboundLead && inboundLead.key === inboundKey
        ? inboundLead.leadId
        : null
      : liveCall.leadId
    : null;
  const scriptNode =
    liveCall && scriptLeadId ? (
      <CallScriptPanel
        key={`${liveCall.callSid}:${liveCall.ringingAt}:${scriptLeadId}`}
        leadId={scriptLeadId}
        callSid={liveCall.callSid}
        inbound={liveCall.direction === "inbound"}
        besideCard={liveCall.direction === "inbound"}
      />
    ) : null;

  return (
    <DockContext.Provider value={store}>
      <PillsContext.Provider value={slot}>
        {children}
        <Suspense fallback={null}>
          <PathWatcher onChange={onPathname} />
        </Suspense>
        {enabled ? (
          <Dock
            state={state}
            now={now}
            expanded={expanded}
            sectionRef={setDockElement}
            containerRef={containerRef}
            windowUrl={windowUrl}
            onCollapse={() => setExpanded(false)}
            onTurnOff={() => {
              setExpanded(false);
              setPending(null);
              // The field starts empty when the dock is turned back on (no old number reappears).
              setSeed(null);
              writeOff(true);
            }}
            onRetry={() => {
              dispatch({ type: "start" });
              setAttempt((n) => n + 1);
            }}
            entry={
              <DialEntry
                key={seed?.key ?? 0}
                mode="embedded"
                ready={usable}
                notReady={notReady}
                dial={dialFromField}
                focusKey={focusKey}
                initialValue={seed?.value}
                initialPicked={seed?.picked}
                waiting={pending ? pendingDialLine(pending.label) : null}
              />
            }
            inbound={inboundNode}
            script={scriptNode}
            prompt={promptNode}
          />
        ) : null}
        {/*
          Unit 3.35e (first-run-tours.md rule 12): the dock's first-run tour, the first time the dock is open for a call
          (a number dialled or waiting, a call ringing or on, or its outcome prompt). Beside the dock, not in it, so
          Esc in the tour's card never minimises the dock. Computers only: a phone's dock has no JustCall frame.
        */}
        <OverlayTour
          screen="dialer-dock"
          open={enabled && !off && expanded && (state.call !== null || state.prompt !== null || state.dialed !== null || pending !== null)}
          ready
          overlay={dockElement}
        />
        {mode === "app" && expanded ? (
          <AppDock
            onCollapse={() => setExpanded(false)}
            entry={
              <DialEntry
                mode="app"
                ready
                notReady=""
                dial={() => false}
                focusKey={focusKey}
                onNavigate={() => setExpanded(false)}
              />
            }
          />
        ) : null}
        {/*
          Unit 2.14: the dock's pills, bottom right on every signed-in page: JustCall (here) and
          Email (the compose panel's, put in this row from src/components/email/email-composer.tsx).
          Left of the open dialer on wider screens. Empty until hydrated.
        */}
        <div
          ref={setPillsRow}
          data-dock-pills
          data-tour="dock"
          className="pointer-events-none fixed right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 flex max-w-[calc(100vw-1.5rem)] items-end justify-end gap-2 sm:in-data-dialer-open:right-[calc(367px+1.5rem)] sm:in-data-dialer-open:max-w-[calc(100vw-367px-3rem)]"
        >
          {pills && mode !== null && !dockOpen
            ? createPortal(
                <DialerPill
                  state={state}
                  now={now}
                  mode={mode}
                  onOpen={() => store.openToDial()}
                />,
                pills,
              )
            : null}
        </div>
      </PillsContext.Provider>
    </DockContext.Provider>
  );
}

/** The dock's own pill: "JustCall" with its state (or "Turn on JustCall dialer" when turned off). */
function DialerPill({ state, now, mode, onOpen }: { state: DockState; now: number; mode: DockMode; onOpen: () => void }) {
  const off = mode === "embedded" && state.availability === "off";
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-expanded={off ? undefined : false}
      // On a phone the panel only exists while open (and the pill is hidden then), so there's nothing to point at.
      aria-controls={off || mode === "app" ? undefined : "dialer-dock-panel"}
      aria-keyshortcuts="c"
      title={off ? undefined : "Call a number (C)"}
      data-dialer-pill={mode === "app" ? "app" : state.availability}
      className="pointer-events-auto order-2 inline-flex min-h-11 max-w-full min-w-0 items-center gap-2 rounded-full border border-ruling bg-sheet px-4 text-sm font-semibold text-carbon shadow-[0_6px_20px_rgb(18_21_49/0.22)] hover:bg-wash"
    >
      {mode === "app" ? <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full bg-focus" /> : <Dot state={state} />}
      <span className="shrink-0">{off ? "Turn on JustCall dialer" : "JustCall"}</span>
      {off ? null : (
        <span className="truncate font-normal text-copy" data-dialer-pill-label>
          {mode === "app" ? "Call" : state.call ? callLine(state.call, now) : dockPillLabel(state, now)}
        </span>
      )}
    </button>
  );
}

/**
 * Unit 2.14: the dock on a phone or tablet, where JustCall's frame doesn't
 * load: the number field and Call (which opens the JustCall app). The whole
 * screen on a phone; a panel in the corner on a tablet.
 */
function AppDock({ onCollapse, entry }: { onCollapse: () => void; entry: React.ReactNode }) {
  const titleId = useId();
  return (
    <section
      id="dialer-dock-panel"
      aria-labelledby={titleId}
      data-dialer-dock="open"
      data-dialer-availability="app"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onCollapse();
        }
      }}
      className="fixed inset-0 z-[41] flex animate-rise flex-col bg-sheet text-carbon sm:inset-auto sm:right-3 sm:bottom-3 sm:max-h-[calc(100dvh-1.5rem)] sm:w-[367px] sm:max-w-[calc(100vw-1.5rem)] sm:rounded-panel sm:border sm:border-ruling sm:shadow-[0_12px_40px_rgb(18_21_49/0.28)]"
    >
      <div className="flex items-center gap-2 border-b border-ruling py-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] pr-1.5 pl-3">
        <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full bg-focus" />
        <h2 id={titleId} className="min-w-0 flex-1 text-sm font-semibold">
          JustCall dialer
        </h2>
        <button
          type="button"
          onClick={onCollapse}
          aria-label="Minimise the dialer"
          className="inline-flex size-10 items-center justify-center rounded-chip hover:bg-wash"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M3 11h10" />
          </svg>
        </button>
      </div>
      <p role="status" data-dialer-status className="border-b border-ruling px-3 py-2 text-sm leading-snug wrap-break-word text-copy">
        Calls open in the JustCall app with the number filled in. Sign in to the JustCall app on this phone first.
      </p>
      {entry}
    </section>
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
  sectionRef,
  containerRef,
  windowUrl,
  onCollapse,
  onTurnOff,
  onRetry,
  entry,
  inbound,
  script,
  prompt,
}: {
  state: DockState;
  now: number;
  expanded: boolean;
  /** Unit 3.35e: gets the dock's element, for its first-run tour. */
  sectionRef: (element: HTMLElement | null) => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Unit 3.33: where "Open JustCall in a window" goes (JustCall's web dialer, with the number when there is one). */
  windowUrl: string;
  onCollapse: () => void;
  onTurnOff: () => void;
  onRetry: () => void;
  /** Unit 2.14: the number field (src/components/dock/dial-entry.tsx). */
  entry: React.ReactNode;
  /** Unit 3.9: the caller card during an incoming call, or null. */
  inbound: React.ReactNode;
  /** Unit 3.11: the call's script while it rings or is answered, or null. */
  script: React.ReactNode;
  /** Unit 3.25: the outcome prompt after a call made from the CRM (or what JustCall logged instead), or null. */
  prompt: React.ReactNode;
}) {
  const off = state.availability === "off";
  const live = state.call !== null && state.call.phase !== "ended";
  const open = expanded && !off;

  // Off: no panel (the pill offers to turn it on). Collapsed, the frame stays loaded (and a call goes on)
  // but is out of sight and out of reach; the pill is in the dock's row (`DialerPill`).
  if (off) return null;
  return (
    <section
      ref={sectionRef}
      id="dialer-dock-panel"
      aria-label="JustCall dialer"
      data-dialer-dock={open ? "open" : "collapsed"}
      data-dialer-availability={state.availability}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onCollapse();
        }
      }}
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
          data-tour="dock-minimise"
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
          title={live ? "End the call first" : "Turn off the dialer (a phone button turns it back on)"}
          className="inline-flex size-9 items-center justify-center rounded-chip hover:bg-wash disabled:opacity-40"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <p role="status" data-dialer-status data-tour="dock-status" className="border-b border-ruling px-3 py-2 text-sm leading-snug break-words">
        {dockStatusLine(state, now)}
      </p>
      {inbound}
      {script}
      {prompt}
      {entry}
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
      {/* Unit 3.33 (docs/done/in-app-dialer.md rule 4): the only way to JustCall's separate window on a computer. */}
      <p className="border-b border-ruling px-3 py-1.5 text-xs leading-snug text-copy" data-dialer-window-link>
        Microphone blocked, or JustCall not working here?{" "}
        <a
          href={windowUrl}
          target={JUSTCALL_DIALER_WINDOW_NAME}
          rel="noopener noreferrer"
          onClick={(event) => {
            // A plain click opens JustCall's small window; Ctrl/Cmd/Shift-click keeps the browser's own handling.
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            openJustCallWindow(windowUrl);
          }}
          className="font-semibold whitespace-nowrap text-carbon underline underline-offset-2 hover:text-focus"
        >
          Open JustCall in a window
        </a>
      </p>
      {/* JustCall's frame goes in here (the SDK appends it); React never renders children into it. */}
      <div className="min-h-0 overflow-auto" data-tour="dock-frame">
        <div
          id={CONTAINER_ID}
          ref={containerRef}
          style={{ width: DIALER_FRAME.width + 2, height: DIALER_FRAME.height + 2 }}
          className="max-w-full"
        />
      </div>
    </section>
  );
}
