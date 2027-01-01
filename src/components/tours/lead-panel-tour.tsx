"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { markTourSeenAction, setToursEnabledAction } from "@/app/actions/tours";
import { LEAD_PANEL_TOUR, type TourAnswer, type TourView } from "@/lib/tours";
import { announceToursOff, dropTour, raiseTour, TOURS_CHANGED_EVENT, TOURS_OFF_EVENT } from "./tour-events";
import { findAnchor, PAGE_WAIT_MS, saved, TourStepCard } from "./tour-host";

/**
 * The lead panel's first-run tour (unit 3.35c, first-run-tours.md rule 11).
 *
 * The panel (src/components/leads/lead-slide-over.tsx) is a modal `<dialog>`:
 * it sits in the browser's top layer and makes the rest of the page inert,
 * so the screen tours' host, rendered in the page, can't show over it (it
 * hides while the panel is open). This tour renders inside the panel
 * instead, into the `<PanelTourOutlet />` the panel carries (the same way
 * toasts do), with the screen tours' step card: the same Next, Back, Skip,
 * Turn off tours, Esc, ring, phone bottom sheet and Help link (rules 1, 3-7).
 *
 * `LeadPanelTour` sits beside the panel in the slide-over host, outside it,
 * because Previous and Next open each lead as a new panel: the tour, its step
 * and what this tab knows live here, so moving to another lead while a step
 * shows keeps the step (on the new panel) and neither restarts the tour nor
 * marks it again. It starts the first time the panel opens (from any list:
 * one seen key, `lead-panel`) once the lead has loaded, if tours are on and
 * the server has no record of it being seen. Closing the panel while it shows
 * counts as seen, like leaving a screen (rule 5). A panel that didn't load its
 * lead (gone, not theirs) gets no tour and it stays unseen.
 *
 * A screen's tour still open when the panel opens stays hidden under the
 * panel and comes back where it was when the panel closes (TourHost); each
 * tour is marked seen once, under its own key.
 *
 * Unit 3.35e: one tour at a time (`raiseTour`, tour-events.ts). This is a
 * window's tour, so it shows over a screen's; a window opened after it (the
 * email composer or the dialer dock, from Call or Email in the panel) shows
 * its own tour over this one, which hides on its step and comes back when
 * that one closes.
 */

let outlet: HTMLElement | null = null;
const outletListeners = new Set<() => void>();

function setOutlet(next: HTMLElement | null) {
  outlet = next;
  for (const listener of outletListeners) listener();
}

function subscribeOutlet(listener: () => void) {
  outletListeners.add(listener);
  return () => {
    outletListeners.delete(listener);
  };
}

/** Where the lead panel's tour shows: one per open panel, inside it. Renders an empty element. */
export function PanelTourOutlet() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setOutlet(element);
    return () => {
      if (outlet === element) setOutlet(null);
    };
  }, []);
  return <div ref={ref} data-panel-tour-outlet />;
}

/** The open panel, when its outlet is on the page. */
function openPanel(): HTMLElement | null {
  const dialog = outlet?.closest("dialog") ?? null;
  return dialog?.open ? dialog : null;
}

/**
 * The part that says the panel has loaded its lead: the lead's header, drawn only with the lead's record
 * (`LeadRecord`). The panel's own top bar (`panel-nav`: "Lead", Previous, Next, Close) is there in every state,
 * "That lead no longer exists" and "didn't load" included, so it doesn't count.
 */
const LEAD_LOADED_ANCHOR = "panel-header";

/**
 * The open panel once it has loaded its lead, or null when it hasn't within `PAGE_WAIT_MS` (gone, not theirs,
 * an error, a very slow load) or the wait was aborted. No tour starts on null.
 */
async function panelReady(signal: AbortSignal): Promise<HTMLElement | null> {
  const started = Date.now();
  while (!signal.aborted && Date.now() - started < PAGE_WAIT_MS) {
    const panel = openPanel();
    if (panel && findAnchor(LEAD_LOADED_ANCHOR, panel)) return panel;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

type Active = { tour: TourView; index: number };

export function LeadPanelTour({ leadId }: { leadId: string | null }) {
  const open = leadId !== null;
  const container = useSyncExternalStore(
    subscribeOutlet,
    () => outlet,
    () => null,
  );
  const [active, setActive] = useState<Active | null>(null);
  const [generation, setGeneration] = useState(0);
  // The panel closing drops the tour (React's "adjust state while rendering" pattern); the effect below saves it.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) setActive(null);
  }
  // What this tab knows: the tour is done (seen, or closed here), tours are off, a tour is showing now.
  const done = useRef(false);
  const off = useRef(false);
  const showing = useRef(false);

  // The panel closed while a step was showing (Close, Esc in the panel, the backdrop, a link that left the list):
  // seen, as leaving a screen is (rule 5).
  useEffect(() => {
    if (open || !showing.current) return;
    showing.current = false;
    done.current = true;
    saved(markTourSeenAction(LEAD_PANEL_TOUR));
  }, [open]);

  useEffect(() => {
    // The Tours switch or "Restart tours" on Settings: forget what this tab knew; a tour open now closes
    // without being marked seen, and the server decides next time.
    const onChange = () => {
      showing.current = false;
      setActive(null);
      done.current = false;
      off.current = false;
      setGeneration((g) => g + 1);
    };
    // "Turn off tours" on a screen's tour: no panel tour after that; one open now closes without being marked.
    const onOff = () => {
      showing.current = false;
      setActive(null);
      off.current = true;
    };
    window.addEventListener(TOURS_CHANGED_EVENT, onChange);
    window.addEventListener(TOURS_OFF_EVENT, onOff);
    return () => {
      window.removeEventListener(TOURS_CHANGED_EVENT, onChange);
      window.removeEventListener(TOURS_OFF_EVENT, onOff);
    };
  }, []);

  // The panel opened: ask whether its tour should start, and start it once the lead is on screen. Asked again
  // on Previous / Next only while no tour is showing yet (a first lead that didn't load, or one still loading),
  // so the tour starts on the next lead that does load; once it shows, moving to another lead leaves it alone.
  useEffect(() => {
    if (!leadId || off.current || done.current || showing.current) return;
    const controller = new AbortController();
    void (async () => {
      let answer: TourAnswer;
      try {
        const response = await fetch(`/api/tours?screen=${encodeURIComponent(LEAD_PANEL_TOUR)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) return;
        answer = (await response.json()) as TourAnswer;
      } catch {
        return;
      }
      if (controller.signal.aborted) return;
      if (!answer.enabled) {
        off.current = true;
        return;
      }
      const tour = answer.tour;
      if (!tour || tour.steps.length === 0) {
        done.current = true;
        return;
      }
      // The lead didn't load (gone, not theirs, an error, or slower than the wait): no tour now, and it stays
      // unseen, so it starts on the next lead that loads (Previous / Next asks again) or the next panel.
      const panel = await panelReady(controller.signal);
      if (!panel || controller.signal.aborted || off.current || done.current || openPanel() !== panel) return;
      showing.current = true;
      setActive({ tour, index: 0 });
    })();
    return () => controller.abort();
  }, [leadId, generation]);

  // Unit 3.35e: one tour at a time; this one shows over a screen's, and under a window's tour opened after it.
  const visible = open && active !== null;
  // A layout effect, so it is in place before the card's first frame and its focus effect read `isTopTour`.
  useLayoutEffect(() => {
    if (!visible) return;
    raiseTour(LEAD_PANEL_TOUR, true);
    return () => dropTour(LEAD_PANEL_TOUR);
  }, [visible]);

  const close = useCallback((how: "seen" | "off") => {
    if (!showing.current) return;
    showing.current = false;
    done.current = true;
    // Focus was in the card (Esc, Skip, Done, Turn off): it goes back into the panel, to Close, where the panel
    // puts it when it opens, rather than falling to the page behind the still-open modal panel.
    const panel = openPanel();
    if (panel && outlet?.contains(document.activeElement)) panel.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    setActive(null);
    if (how === "off") {
      off.current = true;
      saved(setToursEnabledAction(false, LEAD_PANEL_TOUR));
      announceToursOff();
    } else {
      saved(markTourSeenAction(LEAD_PANEL_TOUR));
    }
  }, []);

  if (!open || !active || !container) return null;
  return createPortal(
    <TourStepCard
      key={active.index}
      tour={active.tour}
      index={active.index}
      onMove={(index) => setActive({ ...active, index })}
      onClose={close}
      panel={container}
    />,
    container,
  );
}
