import type { TourSettings } from "@/lib/tours";

/**
 * Unit 3.35: fired on `window` when the person's tour settings change on this
 * page (the Tours switch or "Restart tours" on Settings), so the tour host
 * forgets what it knew and checks the current screen again.
 */
export const TOURS_CHANGED_EVENT = "crm:tours-changed";

/**
 * Unit 3.35: fired on `window` by the tour host after a tour closes and the
 * server has saved it (seen, or tours turned off), with the Tours card's new
 * numbers as `detail`, so an open Settings page shows the new count.
 */
export const TOUR_SAVED_EVENT = "crm:tour-saved";

/**
 * Unit 3.35c: fired on `window` when "Turn off tours" is pressed on a step,
 * by whichever host showed it (the screen's `TourHost` or the lead panel's
 * `LeadPanelTour`), so the other host closes a tour it has open (hidden
 * under the panel) without marking it seen, and starts no more.
 */
export const TOURS_OFF_EVENT = "crm:tours-off";

export function announceToursOff() {
  window.dispatchEvent(new Event(TOURS_OFF_EVENT));
}

export function announceTourSaved(settings: TourSettings) {
  window.dispatchEvent(new CustomEvent<TourSettings>(TOUR_SAVED_EVENT, { detail: settings }));
}

/**
 * Unit 3.35e: the tours showing now, in the order they opened: a screen's (`TourHost`) and the windows' (the lead
 * panel's `LeadPanelTour`, and `OverlayTour` for the email composer, the dialer dock and Merge duplicates). Only one
 * shows: the window tour that opened last, or the screen's when no window tour is showing (a window opens over the
 * screen, so its tour goes over the screen's even when the screen's started a moment later, as on a page loaded with
 * a lead's panel open). The others hide where they are and come back, on the same step, when it closes. Each host
 * raises its tour when it starts showing and drops it when it closes (seen, turned off, or its screen or window
 * closed); the step card reads `isTopTour` on every frame.
 */
const layers: { key: string; window: boolean }[] = [];

export function raiseTour(key: string, window: boolean) {
  dropTour(key);
  layers.push({ key, window });
}

export function dropTour(key: string) {
  const at = layers.findIndex((layer) => layer.key === key);
  if (at !== -1) layers.splice(at, 1);
}

/** Whether this tour is the one to show: no window tour opened after it (and, for a screen's, none at all). */
export function isTopTour(key: string): boolean {
  const windows = layers.filter((layer) => layer.window);
  const shown = windows.length > 0 ? windows[windows.length - 1] : layers[layers.length - 1];
  return shown === undefined || shown.key === key;
}
