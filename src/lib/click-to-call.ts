import type { LeadSummary } from "./lead-types";

/**
 * Click-to-call through JustCall (unit 2.6): where a call is started and the
 * shapes the server sends back. Pure and safe in the browser; the server side
 * (who may call, the outreach guard, the timeline row) is
 * src/server/click-to-call.ts.
 *
 * JustCall's API has no endpoint that starts a call for a person (its only
 * "Initiate a call" is for AI Voice Agents), so the CRM opens JustCall with the
 * number filled in, as JustCall documents for CRMs
 * (https://developer.justcall.io/docs/justcall-dialer-setup-guide, "Calls via
 * URL scheme"). The server decides whether a lead may be called and only then
 * hands these links to the browser; screens never build them themselves.
 *
 * - On a computer: the number goes into JustCall's dialer in the CRM's own
 *   dock (unit 2.6b; since unit 3.33 always, src/components/dialer/dialer-dock.tsx).
 *   JustCall's web dialer, `https://app.justcall.io/dialer?numbers=+1XXXXXXXXXX`,
 *   in a small window (JustCall's guide: about 385 × 665) is only opened by
 *   the dock's own "Open JustCall in a window" link.
 * - On a phone: the JustCall app, `justcall://app/call?number=+1XXXXXXXXXX`
 *   (the deep link JustCall's team gives for its iOS and Android apps; not on
 *   the developer site), with the web dialer link shown as a fallback.
 *
 * The number keeps a literal `+` as JustCall's examples do ("include the
 * country code with a + prefix so the dialer sets the correct country").
 */

export const JUSTCALL_WEB_DIALER_URL = "https://app.justcall.io/dialer";
export const JUSTCALL_APP_CALL_URL = "justcall://app/call";

/** The web dialer's window size, from JustCall's setup guide. */
export const JUSTCALL_DIALER_WINDOW = { width: 385, height: 665 } as const;
/** The web dialer window's name, so a second open reuses it. */
export const JUSTCALL_DIALER_WINDOW_NAME = "justcall-dialer";

export interface DialTargets {
  /** `+1` and the lead's ten digits. */
  number: string;
  /** JustCall's web dialer with the number filled in (computers; the fallback on phones). */
  webDialerUrl: string;
  /** The JustCall app with the number filled in (phones). */
  appUrl: string;
}

/**
 * The links that open JustCall with a lead's number (`phone`: ten digits, as
 * stored on leads). `bases` only for the end-to-end tests, which point them at
 * a fake (src/server/click-to-call.ts reads them only where test routes are on).
 */
export function justCallDialTargets(
  phone: string,
  bases: { webDialerUrl?: string; appUrl?: string } = {},
): DialTargets {
  if (!/^\d{10}$/.test(phone)) throw new Error("A lead's phone is ten digits.");
  const number = `+1${phone}`;
  const web = bases.webDialerUrl ?? JUSTCALL_WEB_DIALER_URL;
  const app = bases.appUrl ?? JUSTCALL_APP_CALL_URL;
  return {
    number,
    webDialerUrl: `${web}${web.includes("?") ? "&" : "?"}numbers=${number}`,
    appUrl: `${app}${app.includes("?") ? "&" : "?"}number=${number}`,
  };
}

/** What "Call" gives back once the server has allowed it and recorded it. */
export interface ClickToCallResult extends DialTargets {
  leadId: string;
  organizationName: string;
  /** "(609) 520-0900", for the screen. */
  phoneDisplay: string;
  /** The lead as it now is (version bumped, timeline row written); null if it couldn't be read back. */
  lead: LeadSummary | null;
}

/**
 * The timeline note of a call started from the CRM (the row reads "Call
 * started by Sehar through JustCall"; the call's disposition arrives later
 * through the webhook, unit 2.1).
 */
export function callStartedNote(phoneDisplay: string, contactName: string | null = null): string {
  // Unit 3.10: on a lead with several contacts, the contact called is named ("To Jane Doe (Owner), (609) 520-0900.").
  return contactName ? `To ${contactName}, ${phoneDisplay}.` : `To ${phoneDisplay}.`;
}

/**
 * Whether this browser is a phone or tablet, where the JustCall app is opened
 * rather than the web dialer. Reads the user agent (and iPadOS, which says
 * "Macintosh" but has a touch screen).
 */
export function isHandheld(nav: { userAgent: string; maxTouchPoints?: number; userAgentData?: { mobile?: boolean } }): boolean {
  if (nav.userAgentData?.mobile === true) return true;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent)) return true;
  return /Macintosh/i.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1;
}
