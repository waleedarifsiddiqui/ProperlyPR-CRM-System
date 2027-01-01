"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { markTourSeenAction, setToursEnabledAction } from "@/app/actions/tours";
import type { OverlayTour as OverlayTourKey, TourAnswer, TourView } from "@/lib/tours";
import { announceToursOff, dropTour, raiseTour, TOURS_CHANGED_EVENT, TOURS_OFF_EVENT } from "./tour-events";
import { findAnchor, saved, TourStepCard } from "./tour-host";

/**
 * The overlays' first-run tours (unit 3.35e, first-run-tours.md rule 12): the
 * email composer (`email-composer`), the dialer dock (`dialer-dock`) and the
 * Merge duplicates dialog (`merge-duplicates`, admins only).
 *
 * Each window renders one `OverlayTour` beside itself (never inside it in the
 * React tree, so the card's keys don't reach the window's own key handlers),
 * saying whether the window is open, whether it has loaded (the composer's
 * lead, both organizations in Merge duplicates), and the window's element.
 * The first time the window opens and has loaded, if tours are on and the
 * server has no record of this tour being seen, the tour starts, with the
 * screen tours' step card in `overlay` mode (tour-host.tsx): the same Next,
 * Back, Skip tour, Turn off tours, ring, phone bottom sheet and Help link
 * (rules 1, 3-7), parts looked up only inside the window. The card goes in the
 * page's body: none of the windows is a modal `<dialog>` in the top layer.
 *
 * Closing the window while a step shows (Close, Discard, Send, minimising the
 * composer or the dock, Esc pressed in the window rather than in the card, or
 * the window going away with the page) counts as seen, as leaving a screen
 * does (rule 5). Esc pressed in the card closes only the tour; the window
 * stays.
 *
 * One tour at a time (`raiseTour`, tour-events.ts): the tour shows over a
 * screen's tour and over a window tour already showing (the lead panel's,
 * another window's), which hide where they are and come back when this one
 * closes; a window tour that opens after this one hides this one the same way.
 * A screen's tour never goes over it. "Turn off tours" here
 * announces `crm:tours-off`, and every other host closes its tour without
 * marking it seen; this one does the same for theirs.
 *
 * What this tab knows (a tour done, or tours off) is kept for the page's life,
 * not per window, because Merge duplicates (and the composer) mount a new
 * window each time they open.
 */

const memory = { off: false, done: new Set<OverlayTourKey>(), listening: false };

/** Once per page: the Tours card's change (switch, Restart) clears what this tab knew; Turn off tours anywhere stops these tours. */
function listenOnce() {
  if (memory.listening) return;
  memory.listening = true;
  window.addEventListener(TOURS_CHANGED_EVENT, () => {
    memory.off = false;
    memory.done.clear();
  });
  window.addEventListener(TOURS_OFF_EVENT, () => {
    memory.off = true;
  });
}

/** How long to wait, once the window has loaded, for the first step's part before starting anyway. */
const PART_WAIT_MS = 1200;

async function partReady(overlay: HTMLElement, anchor: string | null, signal: AbortSignal): Promise<void> {
  const started = Date.now();
  while (anchor && !signal.aborted && Date.now() - started < PART_WAIT_MS && !findAnchor(anchor, overlay)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * The field to give focus back to in the window when the tour closes from the card: its first text field (the
 * composer's To or Subject, the dock's number field), else its first control (Merge duplicates' first choice).
 */
function focusTargetIn(overlay: HTMLElement): HTMLElement | null {
  return (
    overlay.querySelector<HTMLElement>("input:not([disabled]):not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea:not([disabled])") ??
    overlay.querySelector<HTMLElement>("input:not([disabled]):not([type=hidden]), button:not([disabled])")
  );
}

type Active = { tour: TourView; index: number };

export function OverlayTour({
  screen,
  open,
  ready,
  overlay,
}: {
  screen: OverlayTourKey;
  /** The window is open and on screen (not minimised). */
  open: boolean;
  /** The window has loaded what it is about, so its parts are there. */
  ready: boolean;
  /** The window's element; the tour's parts are looked up only inside it. */
  overlay: HTMLElement | null;
}) {
  const [active, setActive] = useState<Active | null>(null);
  const [generation, setGeneration] = useState(0);
  // The window closing drops the tour (React's "adjust state while rendering" pattern); the effect below saves it.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) setActive(null);
  }
  const showing = useRef(false);

  // The window closed (or minimised) while a step was showing: seen, as leaving a screen is (rule 5).
  useEffect(() => {
    if (open || !showing.current) return;
    showing.current = false;
    memory.done.add(screen);
    saved(markTourSeenAction(screen));
  }, [open, screen]);

  // The window went away altogether (Merge duplicates closed, the composer sent or discarded) while a step showed.
  useEffect(
    () => () => {
      if (!showing.current) return;
      showing.current = false;
      memory.done.add(screen);
      saved(markTourSeenAction(screen));
    },
    [screen],
  );

  useEffect(() => {
    listenOnce();
    // The Tours card's switch or Restart: a tour open now closes without being marked seen; ask again.
    const onChange = () => {
      showing.current = false;
      setActive(null);
      setGeneration((g) => g + 1);
    };
    // "Turn off tours" on another tour: this one closes without being marked seen.
    const onOff = () => {
      showing.current = false;
      setActive(null);
    };
    window.addEventListener(TOURS_CHANGED_EVENT, onChange);
    window.addEventListener(TOURS_OFF_EVENT, onOff);
    return () => {
      window.removeEventListener(TOURS_CHANGED_EVENT, onChange);
      window.removeEventListener(TOURS_OFF_EVENT, onOff);
    };
  }, []);

  // The window is open and loaded: ask whether its tour should start, and start it.
  useEffect(() => {
    if (!open || !ready || !overlay || memory.off || memory.done.has(screen) || showing.current) return;
    const controller = new AbortController();
    void (async () => {
      let answer: TourAnswer;
      try {
        const response = await fetch(`/api/tours?screen=${encodeURIComponent(screen)}`, {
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
        memory.off = true;
        return;
      }
      const tour = answer.tour;
      if (!tour || tour.steps.length === 0) {
        memory.done.add(screen);
        return;
      }
      await partReady(overlay, tour.steps[0].anchor, controller.signal);
      if (controller.signal.aborted || memory.off || memory.done.has(screen) || !overlay.isConnected) return;
      showing.current = true;
      setActive({ tour, index: 0 });
    })();
    return () => controller.abort();
  }, [open, ready, overlay, screen, generation]);

  // One tour at a time: this one shows over any that opened before it, until it closes.
  const visible = open && active !== null && overlay !== null;
  // A layout effect, so it is in place before the card's first frame and its focus effect read `isTopTour`.
  useLayoutEffect(() => {
    if (!visible) return;
    raiseTour(screen, true);
    return () => dropTour(screen);
  }, [visible, screen]);

  const close = useCallback(
    (how: "seen" | "off") => {
      if (!showing.current) return;
      showing.current = false;
      memory.done.add(screen);
      // Focus was in the card (Esc, Skip, Done, Turn off): it goes back into the window rather than to the page.
      if (overlay && document.activeElement?.closest("[data-tour-card]")) focusTargetIn(overlay)?.focus({ preventScroll: true });
      setActive(null);
      if (how === "off") {
        memory.off = true;
        saved(setToursEnabledAction(false, screen));
        announceToursOff();
      } else {
        saved(markTourSeenAction(screen));
      }
    },
    [overlay, screen],
  );

  if (!visible || !active || !overlay) return null;
  return createPortal(
    <TourStepCard
      key={active.index}
      tour={active.tour}
      index={active.index}
      onMove={(index) => setActive({ ...active, index })}
      onClose={close}
      overlay={overlay}
    />,
    document.body,
  );
}
