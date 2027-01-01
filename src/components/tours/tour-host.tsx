"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { markTourSeenAction, setToursEnabledAction } from "@/app/actions/tours";
import type { ActionResult } from "@/lib/lead-types";
import { tourScreenFor, type TourAnswer, type TourScreen, type TourSettings, type TourView } from "@/lib/tours";
import { announceTourSaved, announceToursOff, dropTour, isTopTour, raiseTour, TOURS_CHANGED_EVENT, TOURS_OFF_EVENT } from "./tour-events";

/**
 * First-run tours (unit 3.35, `docs/done/first-run-tours.md`).
 *
 * Rendered once by the app layout. When the person opens a screen that has a
 * tour (src/lib/tours.ts), it asks GET /api/tours whether the tour should
 * start: tours on, this screen not seen yet, and a screen their role can
 * open (rule 1). The server sends only the steps the role sees (rule 2).
 * Once the page has finished loading, the first step shows.
 *
 * Each step points at the part of the screen named by its anchor (the first
 * visible element with that `data-tour`), with a ring around it, and says
 * what it is for. Next, Back, Skip tour and Turn off tours are on every step
 * (rules 1 and 3); the last step links to the screen's Help page (rule 7).
 * A step whose part isn't on the screen right now shows without a ring.
 *
 * Never in the way (rule 5): it is not modal. The page underneath keeps
 * working (the ring and the dimming let clicks through), and Esc, Skip, Done,
 * the Help link, Turn off tours or leaving the page all close it and mark
 * the screen seen on the server, so it doesn't come back in any browser
 * (rule 4). While another dialog is open (the lead slide-over, the Help
 * panel, the palette, merge duplicates) the tour hides and Esc belongs to that
 * dialog; it comes back where it was when the dialog closes. The lead panel
 * has a tour of its own (unit 3.35c, `LeadPanelTour` in lead-panel-tour.tsx),
 * which uses the step card below inside the panel: a screen's tour still open
 * when the panel opens stays hidden under it and comes back when the panel
 * closes, so neither is lost and each is marked seen once, under its own key.
 * Esc pressed on the page (a field, an open menu) belongs to that part, so
 * Esc closes the tour only from inside it or with nothing focused. A page
 * with none of the tour's parts (a lead the person can't open) gets no tour
 * and stays unseen. The title takes focus when a
 * step shows, unless the person is typing in a field. The tour sits above the
 * page, the dock and open menus, and below toasts.
 *
 * On a computer the step is a card beside the part it points at, never taller
 * than the window. Below 640 px it is a sheet along the bottom of the screen,
 * and the part is scrolled into the space above it (rule 6); a part the sheet
 * would still cover (one fixed to the bottom, like the dock, or one at the end
 * of a short page) gets the sheet at the top instead, when it fits there. The
 * card, ring and sheet are fixed and never wider than the window, so the page
 * never scrolls sideways.
 *
 * Unit 3.35e: the Sales inbox's Emails due tab (`?tab=due`) is a screen of its
 * own (`emails-due`), so the host reads the `tab` query too, and a page here is
 * its path plus its screen: switching between the inbox and Emails due tabs is
 * leaving one screen for another. The overlays (the email composer, the dialer
 * dock, Merge duplicates) have tours of their own (`OverlayTour`,
 * overlay-tour.tsx), which use the step card below with `overlay` set. Only one
 * tour shows at a time (`raiseTour` / `isTopTour` in tour-events.ts): the
 * window tour (the lead panel's or an overlay's) that opened last, else the
 * screen's. A screen's tour under a window's hides where it is and comes back
 * when that one closes.
 */

const PHONE_QUERY = "(max-width: 39.99rem)";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
/** How long to wait for a streaming page to finish before starting anyway. */
export const PAGE_WAIT_MS = 6000;
/** Anchors in the shell around every page (top bar, dock), not on any one screen. */
const SHELL_ANCHORS = new Set(["search", "bell", "help-button", "dock"]);

type Active = { tour: TourView; index: number; path: string };

function subscribeMedia(query: string) {
  return (onChange: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  };
}
const subscribePhone = subscribeMedia(PHONE_QUERY);

export function TourHost() {
  const path = usePathname();
  const tab = useSearchParams().get("tab");
  const screen = path ? tourScreenFor(path, tab) : null;
  // Unit 3.35e: the page is its path and its screen, so the Sales inbox's two tabs (one path) are two pages here.
  const pathname = path ? `${path}#${screen ?? ""}` : null;
  const [active, setActive] = useState<Active | null>(null);
  const [generation, setGeneration] = useState(0);
  // A new page drops the tour of the one before (React's "adjust state while rendering" pattern).
  const [lastPath, setLastPath] = useState(pathname);
  if (lastPath !== pathname) {
    setLastPath(pathname);
    setActive(null);
  }
  // Screens this tab knows have no tour to show (seen, or closed here), and whether tours are off.
  const done = useRef(new Set<TourScreen>());
  const off = useRef(false);
  // The screen whose tour is open and the page it opened on, for "left the page" below (read in effects only).
  const openScreen = useRef<TourScreen | null>(null);
  const openPath = useRef<string | null>(null);

  // Another page, even one with the same tour (one lead's record to the next): a tour left open is done (rule 5).
  useEffect(() => {
    const left = openScreen.current;
    if (left && openPath.current !== pathname) {
      openScreen.current = null;
      openPath.current = null;
      done.current.add(left);
      saved(markTourSeenAction(left));
    }
  }, [pathname]);

  // The Tours switch or "Restart tours" on Settings: forget what this tab knew and ask again.
  useEffect(() => {
    const onChange = () => {
      // A tour open now closes without being marked seen (the switch turned tours off, or Restart
      // cleared what was seen); the server's answer below decides what shows next.
      openScreen.current = null;
      openPath.current = null;
      setActive(null);
      done.current.clear();
      off.current = false;
      setGeneration((g) => g + 1);
    };
    // "Turn off tours" on the lead panel's tour (unit 3.35c): a screen tour open under the panel closes without
    // being marked seen (as the Settings switch closes one), and no screen starts a tour after that.
    const onOff = () => {
      openScreen.current = null;
      openPath.current = null;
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

  useEffect(() => {
    if (!screen || !pathname || off.current || done.current.has(screen)) return;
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
        off.current = true;
        return;
      }
      if (!answer.tour || answer.tour.steps.length === 0) {
        done.current.add(screen);
        return;
      }
      await pageReady(answer.tour.steps[0].anchor, controller.signal);
      if (controller.signal.aborted || window.location.pathname !== path) return;
      if (tourScreenFor(window.location.pathname, new URLSearchParams(window.location.search).get("tab")) !== screen) return;
      // None of the tour's parts is on the page: not the screen the tour is about (a lead this person can't
      // open shows "Organization not found"), so no tour, and the screen stays unseen for the real thing.
      // (The top bar's parts are on every page, so they don't count.)
      if (!answer.tour.steps.some((s) => s.anchor !== null && !SHELL_ANCHORS.has(s.anchor) && findAnchor(s.anchor) !== null)) return;
      openScreen.current = screen;
      openPath.current = pathname;
      setActive({ tour: answer.tour, index: 0, path: pathname });
    })();
    return () => controller.abort();
  }, [screen, pathname, path, generation]);

  const close = useCallback((how: "seen" | "off") => {
    const current = openScreen.current;
    openScreen.current = null;
    openPath.current = null;
    setActive(null);
    if (!current) return;
    done.current.add(current);
    if (how === "off") {
      off.current = true;
      saved(setToursEnabledAction(false, current));
      announceToursOff();
    } else {
      saved(markTourSeenAction(current));
    }
  }, []);

  // Only the tour of the page on screen now; one left behind by a navigation is dropped.
  const shown = active && active.path === pathname ? active : null;
  // Unit 3.35e: one tour at a time; this screen's shows unless a window's tour (the lead panel's, an overlay's) is showing.
  const shownScreen = shown?.tour.screen ?? null;
  // A layout effect, so it is in place before the card's first frame and its focus effect read `isTopTour`.
  useLayoutEffect(() => {
    if (!shownScreen) return;
    raiseTour(shownScreen, false);
    return () => dropTour(shownScreen);
  }, [shownScreen]);
  if (!shown) return null;
  return (
    <TourStepCard
      key={`${shown.tour.screen}:${shown.index}`}
      tour={shown.tour}
      index={shown.index}
      onMove={(index) => setActive({ ...shown, index })}
      onClose={close}
    />
  );
}

/** Saves in the background; once the server has it, an open Tours card on Settings gets the new count. */
export function saved(request: Promise<ActionResult<TourSettings>>) {
  void request.then(
    (result) => {
      if (result.ok) announceTourSaved(result.data);
    },
    () => undefined,
  );
}

/** Resolves once the page has streamed in (no loading skeleton) and the first part is there, or after a while. */
async function pageReady(anchor: string | null, signal: AbortSignal): Promise<void> {
  const started = Date.now();
  let idleSince: number | null = null;
  while (!signal.aborted && Date.now() - started < PAGE_WAIT_MS) {
    const loading = document.querySelector('#main [aria-busy="true"]') !== null;
    if (!loading) {
      idleSince ??= Date.now();
      if (!anchor || findAnchor(anchor) || Date.now() - idleSince > 1200) return;
    } else {
      idleSince = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * The first visible element carrying `data-tour="<anchor>"` (the phone and computer headers each have one),
 * in the whole page or, for the lead panel's tour, only inside the panel.
 */
export function findAnchor(anchor: string, root: ParentNode = document): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>(`[data-tour="${CSS.escape(anchor)}"]`)) {
    const box = element.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) return element;
  }
  return null;
}

/**
 * Another dialog is open: a native one (the lead slide-over, the Help panel, the palette) or a modal overlay
 * (merge duplicates). For the lead panel's own tour, `own` is the panel: it doesn't count, but anything opened
 * over it does (the Help panel, the palette, a dialog opened from inside the panel).
 */
function otherDialogOpen(own: Element | null = null): boolean {
  for (const element of document.querySelectorAll('dialog[open], [aria-modal="true"]')) {
    if (element !== own) return true;
  }
  return false;
}

/**
 * Unit 3.35e: a modal dialog is open over an overlay (the email composer, the dialer dock, Merge duplicates): a
 * `<dialog>` shown modally (the lead panel opened from a list, the Help panel, the palette) or another
 * `[aria-modal="true"]` window. A lead panel kept open behind the dock (`keepOpenBehind`, no longer modal) doesn't
 * count: the composer and the dock sit over it.
 */
function modalOver(overlay: Element): boolean {
  for (const element of document.querySelectorAll('dialog:modal, [aria-modal="true"]')) {
    if (element === overlay || element.contains(overlay) || overlay.contains(element)) continue;
    return true;
  }
  return false;
}

/** Someone is typing here: a text field, a list box or an editable area. */
function isEditable(node: Element | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable) return true;
  if (node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) return true;
  if (node instanceof HTMLInputElement) {
    return !["button", "checkbox", "radio", "submit", "reset", "range", "color", "file", "image"].includes(node.type);
  }
  return false;
}

function isFixed(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (getComputedStyle(node).position === "fixed") return true;
  }
  return false;
}

/** The bottom of the sticky top bar showing now (the phone header or the computer one), so a part isn't scrolled under it. */
function topInset(): number {
  let bottom = 0;
  for (const bar of document.querySelectorAll<HTMLElement>(".sticky.top-0")) {
    const box = bar.getBoundingClientRect();
    if (box.height > 0 && box.top <= 1) bottom = Math.max(bottom, box.bottom);
  }
  return bottom;
}

/**
 * Scrolls the window so the part sits in the free band between the top bar
 * and the bottom sheet (phone) or the bottom of the window, centred when it
 * fits and its top at the top of the band when it doesn't.
 */
function bringIntoView(element: HTMLElement, bandBottom: number, smooth: boolean) {
  if (isFixed(element)) return;
  const box = element.getBoundingClientRect();
  const top = topInset() + 12;
  const bottom = bandBottom - 12;
  if (box.top >= top && box.bottom <= bottom) return;
  const room = bottom - top;
  const delta = box.height <= room ? box.top - (top + (room - box.height) / 2) : box.top - top;
  // A long way down a long page (Settings for an admin) jumps instead of gliding for a second.
  window.scrollBy({ top: delta, behavior: smooth && Math.abs(delta) < window.innerHeight ? "smooth" : "auto" });
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * Unit 3.35c: the lead panel scrolls inside itself, not the window. Scrolls the panel's own scroll areas (the
 * pinned lead header when it scrolls, then the panel's body) so the part sits in the free band: below the
 * panel's sticky parts that don't hold it (the pinned header, for Contacts and Outreach) and above the bottom
 * sheet (phone) or the bottom of the window. A part inside a sticky area is only scrolled within that area:
 * scrolling the body doesn't move it.
 */
function bringIntoPanelView(element: HTMLElement, panel: HTMLElement, bandBottom: number, smooth: boolean) {
  const scrollers: HTMLElement[] = [];
  let top = panel.getBoundingClientRect().top;
  for (let node = element.parentElement; node && node !== panel; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
      scrollers.push(node);
      top = Math.max(top, node.getBoundingClientRect().top);
    }
    if (style.position === "sticky") break;
  }
  for (const sticky of panel.querySelectorAll<HTMLElement>(".sticky")) {
    if (sticky.contains(element) || getComputedStyle(sticky).position !== "sticky") continue;
    // Only one before the part: it stays at the top of the panel over it.
    if (sticky.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) top = Math.max(top, sticky.getBoundingClientRect().bottom);
  }
  if (scrollers.length === 0) return;
  const box = element.getBoundingClientRect();
  const bandTop = top + 12;
  const bandEnd = bandBottom - 12;
  if (box.top >= bandTop && box.bottom <= bandEnd) return;
  const room = bandEnd - bandTop;
  let remaining = box.height <= room ? box.top - (bandTop + (room - box.height) / 2) : box.top - bandTop;
  for (const scroller of scrollers) {
    if (Math.abs(remaining) < 1) break;
    const next = clamp(scroller.scrollTop + remaining, 0, scroller.scrollHeight - scroller.clientHeight);
    remaining -= next - scroller.scrollTop;
    scroller.scrollTo({ top: next, behavior: smooth ? "smooth" : "auto" });
  }
}

/** The lead panel (its `<dialog>`) that holds the outlet a panel tour renders into. */
function panelOf(outlet: HTMLElement | null): HTMLElement | null {
  return outlet ? (outlet.closest("dialog") ?? outlet) : null;
}

/**
 * One step: the ring and the card. A screen's tour (no `panel`, no `overlay`) looks for its parts in the whole page and
 * scrolls the window. The lead panel's tour (unit 3.35c) passes `panel`, the element inside the panel it is
 * rendered into (the panel is a modal `<dialog>` in the browser's top layer, so anything outside it would be
 * under it and inert): it looks for its parts only inside the panel, scrolls the panel rather than the page,
 * hides only for a dialog opened over the panel, sits to the left of the panel on a computer when there is
 * room, and keeps Esc pressed in the card from closing the panel too.
 *
 * Unit 3.35e: an overlay's tour (the email composer, the dialer dock, Merge duplicates; `OverlayTour`) passes
 * `overlay`, the window itself. The card is rendered in the page's body (none of the three is in the top layer), and
 * works as the panel's does: parts only inside the window, the window's own scroll areas, beside the window on its
 * left (beside the window and the part, for a part drawn outside the window's box, like the dock's script) when
 * there is room, and the phone sheet at the edge that hides less of the part. It hides only for a modal dialog over
 * the window (`modalOver`). Esc pressed in the card closes only the tour: it is caught before anything else hears it
 * (the window's own Esc, which minimises the composer or the dock and closes Merge duplicates). And every card hides
 * while a tour that opened after its own is showing (`isTopTour`), so only one tour shows at a time.
 */
export function TourStepCard({
  tour,
  index,
  onMove,
  onClose,
  panel = null,
  overlay = null,
}: {
  tour: TourView;
  index: number;
  onMove: (index: number) => void;
  onClose: (how: "seen" | "off") => void;
  panel?: HTMLElement | null;
  overlay?: HTMLElement | null;
}) {
  const id = useId();
  const phone = useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const step = tour.steps[index];
  const last = index === tour.steps.length - 1;
  const total = tour.steps.length;

  // The step's title gets focus, so a keyboard or screen reader user is in the card (it is not a trap),
  // unless they are typing somewhere: a tour that starts late never takes the caret out of a field.
  // A hidden card can't hold focus (the browser moves it to the page), so the title waits until the card is shown:
  // the lead panel's card hides while a new panel slides in (Previous / Next), for a fraction of a second.
  const layer = tour.screen;
  useEffect(() => {
    const own = overlay ?? panelOf(panel);
    let frame = 0;
    let tries = 0;
    const focus = () => {
      const heading = headingRef.current;
      if (!heading || isEditable(document.activeElement) || !isTopTour(layer)) return;
      if (overlay ? modalOver(overlay) : otherDialogOpen(own)) return;
      const waiting = (!overlay && own !== null && own.getAnimations().length > 0) || getComputedStyle(heading).visibility === "hidden";
      if (waiting && tries++ < 60) {
        frame = requestAnimationFrame(focus);
        return;
      }
      heading.focus({ preventScroll: true });
    };
    focus();
    return () => cancelAnimationFrame(frame);
  }, [panel, overlay, layer]);

  // Esc closes the tour and marks the screen seen when it is pressed in the tour (the title has focus when a
  // step shows) or with nothing focused. Pressed anywhere on the page (a field, an open filter menu, a dialog)
  // it belongs to that part, which may close itself with it; the tour stays.
  useEffect(() => {
    if (overlay) {
      // Unit 3.35e: an overlay's tour. Esc pressed in the card closes only the tour; it is caught on the way down
      // (the window's capture phase), before the window's own Esc (the composer's and the dock's, which minimise
      // them, or Merge duplicates' on the document, which closes it) can hear it. Pressed anywhere else it belongs
      // to the window, which may close itself with it (that counts as seen).
      const onOverlayKey = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || !isTopTour(layer) || modalOver(overlay)) return;
        const target = event.target;
        if (!(target instanceof Node) || cardRef.current?.contains(target) !== true) return;
        event.preventDefault();
        event.stopPropagation();
        onClose("seen");
      };
      window.addEventListener("keydown", onOverlayKey, true);
      return () => window.removeEventListener("keydown", onOverlayKey, true);
    }
    const own = panelOf(panel);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !isTopTour(layer) || otherDialogOpen(own)) return;
      const target = event.target;
      const inTour = target instanceof Node && cardRef.current?.contains(target) === true;
      if (own) {
        // In the lead panel, Esc pressed anywhere else in the panel belongs to the panel: it closes it, which
        // counts as seen. Pressed in the card it closes only the tour: the panel (a modal dialog) would close
        // on the same key, so the key is kept from it.
        if (!inTour) return;
        event.preventDefault();
        onClose("seen");
        return;
      }
      const nowhere = target === document.body || target === document.documentElement || target === document;
      if (!inTour && !nowhere) return;
      // Safari and Firefox on a Mac don't focus a button on click, so after opening a filter menu nothing is
      // focused: an open menu on the page (its button says aria-expanded) still gets the Esc to itself.
      if (nowhere && document.querySelector('#main [aria-expanded="true"]')) return;
      onClose("seen");
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, panel, overlay, layer]);

  // Follow the part as the page scrolls, resizes or streams in: positions are written straight to the
  // card and the ring each frame (no React state), and the part is scrolled into view once it is there.
  useEffect(() => {
    const card = cardRef.current;
    const ring = ringRef.current;
    if (!card || !ring) return;
    const smooth = !phone && !window.matchMedia(REDUCED_MOTION).matches;
    const own = overlay ?? panelOf(panel);
    let target: HTMLElement | null = null;
    let lookedAt = 0;
    let scrolled = false;
    let frame = 0;

    const place = (now: number) => {
      if (step.anchor && (!target || !target.isConnected || now - lookedAt > 400)) {
        target = findAnchor(step.anchor, own ?? document);
        lookedAt = now;
      }
      const vw = document.documentElement.clientWidth;
      const vh = window.innerHeight;
      // Hidden while another dialog is open (for the panel's tour, one over the panel); it comes back when that
      // closes. The panel's tour also waits out the panel sliding in (Previous / Next open a new panel): while it
      // moves, the panel is what the fixed card and ring are placed against, not the window.
      // Unit 3.35e: also while a tour that opened later shows (an overlay's over a screen's or the panel's, or the
      // other way round); an overlay's hides only for a modal dialog over its window.
      const covered =
        !isTopTour(layer) || (overlay ? modalOver(overlay) : otherDialogOpen(own) || (own !== null && own.getAnimations().length > 0));
      card.style.visibility = covered ? "hidden" : "visible";
      // An overlay's card on a computer may sit as high as the top bar, beside the window (a short composer is low down).
      const inset = own && !(overlay && !phone) ? Math.max(0, own.getBoundingClientRect().top) : topInset();
      // On a computer the card never runs past the window (a short landscape phone counts): it scrolls inside.
      card.style.maxHeight = phone ? "" : `${Math.max(160, vh - inset - 8 - 16)}px`;
      const cardHeight = card.offsetHeight;

      if (target && !scrolled) {
        if (own) bringIntoPanelView(target, own, phone ? vh - cardHeight : vh, smooth);
        else bringIntoView(target, phone ? vh - cardHeight : vh, smooth);
        scrolled = true;
      }

      const box = target?.getBoundingClientRect() ?? null;
      const onScreen = box && box.bottom > 0 && box.top < vh && box.right > 0 && box.left < vw;
      if (box && onScreen && !covered) {
        const pad = 6;
        const left = clamp(box.left - pad, 2, vw - 6);
        const top = clamp(box.top - pad, 2, vh - 6);
        const right = clamp(box.right + pad, left + 4, vw - 2);
        const bottom = clamp(box.bottom + pad, top + 4, vh - 2);
        ring.style.display = "block";
        ring.style.transform = `translate(${left}px, ${top}px)`;
        ring.style.width = `${right - left}px`;
        ring.style.height = `${bottom - top}px`;
      } else {
        ring.style.display = "none";
      }

      if (phone) {
        // The sheet is along the bottom. A part it would still cover once scrolled (one fixed to the bottom, like the
        // dock, or one at the end of a page too short to scroll it higher) gets the sheet at the top, if it fits there.
        // In the lead panel the pinned header doesn't scroll away, so a part in it may not clear the sheet at either
        // edge: the sheet goes to the edge where it hides less of the part.
        const atTop = own
          ? Boolean(box && onScreen && box.bottom > vh - cardHeight && inset + cardHeight - box.top < box.bottom - (vh - cardHeight))
          : Boolean(box && onScreen && box.bottom > vh - cardHeight && box.top > cardHeight + inset);
        card.dataset.edge = atTop ? "top" : "bottom";
        card.style.transform = "";
      } else {
        const width = card.offsetWidth;
        const gap = 14;
        const margin = 16;
        let x: number;
        let y: number;
        // The lead panel's tour: beside the panel, on its left, level with the part, so the whole panel stays in
        // view and usable; when the window is too narrow for that, as a screen's tour places it. An overlay's tour
        // (3.35e) likewise, left of both the window and the part (the dock's script sits beside the dock, outside it).
        const ownBox = own?.getBoundingClientRect() ?? null;
        const panelBox =
          ownBox && overlay && box && onScreen
            ? new DOMRect(Math.min(ownBox.left, box.left), ownBox.top, Math.max(ownBox.right, box.right) - Math.min(ownBox.left, box.left), ownBox.height)
            : ownBox;
        const besidePanel = panelBox !== null && panelBox.left - gap - width >= margin;
        if (panelBox && besidePanel) {
          x = panelBox.left - gap - width;
          y = box && onScreen ? box.top : overlay ? panelBox.top : inset + 72;
        } else if (!box || !onScreen) {
          // Attached to the page (or the panel): at the top of the content, under the top bar.
          const area = panelBox ?? document.getElementById("main")?.getBoundingClientRect() ?? null;
          x = area ? area.left + (area.width - width) / 2 : (vw - width) / 2;
          y = inset + (panelBox ? 72 : 24);
        } else if (box.bottom + gap + cardHeight <= vh - margin) {
          x = box.left;
          y = box.bottom + gap;
        } else if (box.top - gap - cardHeight >= inset + margin) {
          x = box.left;
          y = box.top - gap - cardHeight;
        } else if (box.right + gap + width <= vw - margin) {
          x = box.right + gap;
          y = box.top;
        } else if (box.left - gap - width >= margin) {
          x = box.left - gap - width;
          y = box.top;
        } else {
          // A part bigger than the window: the card sits in the bottom corner, over it.
          x = vw - width - margin;
          y = vh - cardHeight - margin;
        }
        x = clamp(x, margin, vw - width - margin);
        y = clamp(y, inset + 8, vh - cardHeight - margin);
        card.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      }
      frame = requestAnimationFrame(place);
    };
    frame = requestAnimationFrame(place);
    return () => cancelAnimationFrame(frame);
  }, [step.anchor, phone, panel, overlay, layer]);

  return (
    <>
      {/* The ring around the part, with the rest of the page dimmed a little. It lets every click through. */}
      <div
        ref={ringRef}
        aria-hidden="true"
        className="pointer-events-none fixed top-0 left-0 z-[46] hidden rounded-panel outline-2 outline-offset-0 outline-carbon shadow-[0_0_0_9999px_rgb(18_21_49/0.22)] transition-[transform,width,height] duration-200 ease-out motion-reduce:transition-none"
        data-tour-ring
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-body`}
        data-tour-card={tour.screen}
        data-tour-step={index + 1}
        data-tour-anchor={step.anchor ?? ""}
        className={
          phone
            ? "fixed inset-x-0 bottom-0 z-[47] max-h-[48dvh] overflow-x-hidden overflow-y-auto overscroll-contain rounded-t-panel bg-carbon px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] text-sheet shadow-[0_-10px_30px_rgb(18_21_49/0.3)] data-[edge=top]:top-0 data-[edge=top]:bottom-auto data-[edge=top]:rounded-t-none data-[edge=top]:rounded-b-panel data-[edge=top]:pt-[max(0.75rem,env(safe-area-inset-top))]"
            : "fixed top-0 left-0 z-[47] w-[min(23rem,calc(100vw-2rem))] overflow-x-hidden overflow-y-auto overscroll-contain rounded-panel bg-carbon px-5 pt-3 pb-4 text-sheet shadow-[0_14px_40px_rgb(18_21_49/0.35)]"
        }
      >
        {/* The stub: which tour and which step, above a perforated line, like the tear-off edge of a message slip. */}
        <div className="flex items-center justify-between gap-3 border-b border-dashed border-sheet/35 pb-2 text-xs">
          <span className="min-w-0 truncate font-semibold">Tour: {tour.name}</span>
          <span className="shrink-0 tabular-nums" data-tour-count>
            Step {index + 1} of {total}
          </span>
        </div>
        <ol aria-hidden="true" className="mt-2 flex gap-1">
          {tour.steps.map((s, i) => (
            <li key={i} className={`h-1 flex-1 rounded-full ${i <= index ? "bg-sheet" : "bg-sheet/25"}`} />
          ))}
        </ol>
        <div className="mt-3 animate-rise motion-reduce:animate-none">
          {step.admin ? (
            <p className="mb-1">
              <span className="inline-flex items-center rounded-full bg-sheet px-2 py-0.5 text-xs leading-none font-bold text-carbon" data-tour-admin>
                Admins
              </span>
            </p>
          ) : null}
          <h2 id={`${id}-title`} ref={headingRef} tabIndex={-1} className="text-lg leading-snug font-bold break-words focus:outline-none">
            {step.title}
          </h2>
          <p id={`${id}-body`} className="mt-1 text-[0.9375rem] leading-relaxed break-words text-sheet/90">
            {step.body}
          </p>
          {last ? (
            <p className="mt-3 text-[0.9375rem]">
              <Link
                href={tour.help.href}
                onClick={() => onClose("seen")}
                className="font-semibold break-words underline underline-offset-2"
                data-tour-help
              >
                Read the Help page: {tour.help.title}
              </Link>
            </p>
          ) : null}
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => onClose("seen")}
            className="-ml-2 min-h-11 rounded-chip px-2 text-sm font-semibold text-sheet/85 underline-offset-2 hover:text-sheet hover:underline"
            data-tour-skip
          >
            Skip tour
          </button>
          <div className="flex gap-2">
            {index > 0 ? (
              <button
                type="button"
                onClick={() => onMove(index - 1)}
                className="min-h-11 rounded-chip border border-sheet/40 px-4 text-sm font-semibold hover:bg-sheet/10"
                data-tour-back
              >
                Back
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => (last ? onClose("seen") : onMove(index + 1))}
              className="min-h-11 rounded-chip bg-sheet px-4 text-sm font-semibold text-carbon hover:bg-sheet/90"
              data-tour-next
            >
              {last ? "Done" : "Next"}
            </button>
          </div>
        </div>
        <p className="mt-2 border-t border-sheet/20 pt-2 text-xs text-sheet/75">
          <button
            type="button"
            onClick={() => onClose("off")}
            className="min-h-8 underline underline-offset-2 hover:text-sheet"
            data-tour-off
          >
            Turn off tours
          </button>{" "}
          on every screen. Turn them back on in Settings.
        </p>
      </div>
    </>
  );
}
