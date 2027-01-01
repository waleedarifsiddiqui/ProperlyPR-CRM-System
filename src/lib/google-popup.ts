import { isHandheld } from "./click-to-call";
import { CALENDAR_CONNECT_RESULTS, CALENDAR_RESULT_COOKIE, isCalendarConnectResult, readCalendarResult } from "./meetings";
import { GMAIL_CONNECT_RESULTS, GMAIL_RESULT_COOKIE, isGmailConnectResult, readConnectResult } from "./email";
import {
  isSheetsConnectResult,
  readSheetsResult,
  SHEETS_RESULT_COOKIE,
  sheetsResultText,
  type SheetsConnectionKind,
} from "./google-sheets";

/**
 * Google's sign-in and consent in a popup window (unit 3.36; done rules
 * docs/done/google-popup.md). The shared pieces: which connections there are,
 * the `popup=1` flag on the existing connect routes, the page the popup ends
 * on, and the message that page sends back to the CRM page that opened it.
 *
 * The trip itself is unchanged (the same routes, scopes, token storage,
 * callback and audit rows). With `popup=1`, the connect route sends Google's
 * return to `GOOGLE_POPUP_DONE_PATH` instead of the page the person was on;
 * that page posts `{ type, service, kind, result }` to `window.opener` on the
 * CRM's own origin only, then closes itself. The result stays in the
 * connection's own two-minute result cookie too, so the page that opened the
 * popup can still read it if the message never arrives.
 */

export type GoogleConnectService = "gmail" | "calendar" | "sheets";

export const GOOGLE_CONNECT_MESSAGE = "ppcrm.google-connect";
/** Where a popup trip ends (a page on this site, outside the app shell; see src/app/google-connected). */
export const GOOGLE_POPUP_DONE_PATH = "/google-connected";
/** The popup's window name: pressing Connect again brings the same window forward. */
export const GOOGLE_POPUP_WINDOW = "ppcrm-google-connect";
export const GOOGLE_POPUP_WIDTH = 500;
export const GOOGLE_POPUP_HEIGHT = 650;
export const GOOGLE_CANCELLED_MESSAGE = "Google connection cancelled";
export const GOOGLE_POPUP_BLOCKED_MESSAGE = "Your browser blocked the Google window.";

export interface GoogleConnectMessage {
  type: typeof GOOGLE_CONNECT_MESSAGE;
  service: GoogleConnectService;
  /** Google Sheets only: the person's own connection or the live Sheet's. */
  kind: SheetsConnectionKind | null;
  /** The connection's own result code (`connected`, `denied`, …), or null when the page found none. */
  result: string | null;
}

export function isGoogleConnectService(value: unknown): value is GoogleConnectService {
  return value === "gmail" || value === "calendar" || value === "sheets";
}

/** Whether the connect route was asked for the popup way (`popup=1`). */
export function isPopupRequest(params: URLSearchParams): boolean {
  return params.get("popup") === "1";
}

/** The page a popup trip returns to, for `service` (and the Sheets `kind`). */
export function popupDonePath(service: GoogleConnectService, kind?: SheetsConnectionKind): string {
  const search = new URLSearchParams({ service });
  if (service === "sheets" && kind) search.set("kind", kind);
  return `${GOOGLE_POPUP_DONE_PATH}?${search}`;
}

/** The same connect address with `popup=1` added (a relative path stays relative). */
export function withPopupFlag(href: string): string {
  const [path, query = ""] = href.split("?");
  const search = new URLSearchParams(query);
  search.set("popup", "1");
  return `${path}?${search}`;
}

/** Whether `result` is one the connection can return. */
export function isConnectResultFor(service: GoogleConnectService, result: unknown): boolean {
  if (service === "gmail") return isGmailConnectResult(result);
  if (service === "calendar") return isCalendarConnectResult(result);
  return isSheetsConnectResult(result);
}

/**
 * A message from the popup page, checked field by field; anything else is null.
 * (The caller checks the origin and the sending window first: rule 7.)
 */
export function readGoogleConnectMessage(
  data: unknown,
  service: GoogleConnectService,
  kind: SheetsConnectionKind | null,
): GoogleConnectMessage | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (value.type !== GOOGLE_CONNECT_MESSAGE || value.service !== service) return null;
  if (service === "sheets" && value.kind !== kind) return null;
  if (value.result !== null && !isConnectResultFor(service, value.result)) return null;
  return { type: GOOGLE_CONNECT_MESSAGE, service, kind: service === "sheets" ? kind : null, result: (value.result as string | null) ?? null };
}

/** The connection's result in a `document.cookie` string, if there is one. */
export function readResultCookie(cookieHeader: string, service: GoogleConnectService, kind: SheetsConnectionKind | null): string | null {
  if (service === "gmail") return readConnectResult(cookieHeader);
  if (service === "calendar") return readCalendarResult(cookieHeader);
  return readSheetsResult(cookieHeader, kind ?? "person");
}

/** What the card says for `result` (the connection's own words). */
export function connectResultText(service: GoogleConnectService, kind: SheetsConnectionKind | null, result: string): string | null {
  if (service === "gmail") return isGmailConnectResult(result) ? GMAIL_CONNECT_RESULTS[result] : null;
  if (service === "calendar") return isCalendarConnectResult(result) ? CALENDAR_CONNECT_RESULTS[result] : null;
  return isSheetsConnectResult(result) ? sheetsResultText(kind ?? "person", result) : null;
}

/** The name of the connection's result cookie (cleared once the result is shown). */
export function resultCookieName(service: GoogleConnectService): string {
  if (service === "gmail") return GMAIL_RESULT_COOKIE;
  if (service === "calendar") return CALENDAR_RESULT_COOKIE;
  return SHEETS_RESULT_COOKIE;
}

/**
 * Whether this browser gets the popup (rule 5: on a phone the full-page way
 * stays). A phone or tablet by its user agent (`isHandheld`, as the dialer
 * decides), a touch-only screen, or a window narrower than 640 px: full page.
 */
export function popupAllowed(win: Pick<Window, "navigator" | "matchMedia" | "innerWidth">): boolean {
  if (isHandheld(win.navigator)) return false;
  if (win.innerWidth < 640) return false;
  try {
    if (win.matchMedia("(pointer: coarse)").matches && !win.matchMedia("(any-pointer: fine)").matches) return false;
  } catch {
    // No media queries: go by the width alone.
  }
  return true;
}

/** `window.open` features for a window about 500 × 650, centred on the CRM's window. */
export function popupFeatures(win: Pick<Window, "screenX" | "screenY" | "outerWidth" | "outerHeight">): string {
  const left = Math.round(win.screenX + Math.max(0, (win.outerWidth - GOOGLE_POPUP_WIDTH) / 2));
  const top = Math.round(win.screenY + Math.max(0, (win.outerHeight - GOOGLE_POPUP_HEIGHT) / 2));
  return `popup=yes,width=${GOOGLE_POPUP_WIDTH},height=${GOOGLE_POPUP_HEIGHT},left=${left},top=${top}`;
}
