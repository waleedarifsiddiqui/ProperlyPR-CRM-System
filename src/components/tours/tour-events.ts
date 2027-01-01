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
