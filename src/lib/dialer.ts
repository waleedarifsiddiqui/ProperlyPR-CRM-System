/**
 * The embedded JustCall dialer (unit 2.6b): the dock's state, as pure
 * functions so they can be tested without a browser. The dock itself is
 * src/components/dialer/dialer-dock.tsx; the SDK wrapper is
 * src/components/dialer/justcall-sdk-client.ts.
 *
 * On a computer, JustCall's own dialer (the `@justcall/justcall-dialer-sdk`
 * iframe from https://app.justcall.io) lives in a dock inside the CRM page.
 * "Call" still asks the server first (src/server/click-to-call.ts, which
 * refuses do-not-call, paused, trashed and phone-less leads); only a number
 * the server has just returned is handed to the dock. Since unit 3.33
 * (docs/done/in-app-dialer.md) a phone button never opens JustCall's window:
 * if the dock is off, the press turns it on; if it can't take the number yet
 * (loading, not signed in to JustCall, failed), the dock opens with the number
 * in its field and the reason (`dockStatusLine`), and the call goes as soon
 * as the dock is ready (`PENDING_DIAL_MS`). JustCall's own window is only
 * behind the dock's "Open JustCall in a window" link.
 */

/** The SDK's iframe origin; messages from anywhere else are ignored. */
export const JUSTCALL_ORIGIN = "https://app.justcall.io";

/** The SDK's iframe size (365 × 610, from @justcall/justcall-dialer-sdk 1.4.2). */
export const DIALER_FRAME = { width: 365, height: 610 } as const;

/** How long the dock waits for JustCall's frame to load before calling it unavailable. */
export const DIALER_LOAD_TIMEOUT_MS = 20_000;
/** How long the dock waits for the frame to answer "is anyone signed in?". */
export const DIALER_LOGIN_CHECK_TIMEOUT_MS = 8_000;
/** How often the dock asks again while nobody is signed in to JustCall in the frame. */
export const DIALER_SIGNED_OUT_POLL_MS = 15_000;
/** How long "Call ended, 1:03" stays after a call. */
export const ENDED_CALL_SHOWN_MS = 120_000;
/** A `call-ringing` this long after the dock was handed a number is no longer tied to that lead. */
export const DIAL_MATCH_WINDOW_MS = 10 * 60_000;
/**
 * Unit 3.33: a phone button pressed while the dock can't take the number yet
 * leaves it waiting this long for the dock to become ready (long enough to
 * sign in to JustCall in the dock); after that it is dropped and the number
 * simply stays in the dock's field. A newer press replaces it, and moving to
 * another page drops it.
 */
export const PENDING_DIAL_MS = 3 * 60_000;

// --- What the SDK reports (the shapes of @justcall/justcall-dialer-sdk 1.4.2) ---------------

export type CallDirection = "inbound" | "outbound";

export interface DialerAccount {
  name: string;
  email: string;
}

export interface CallRinging {
  direction: CallDirection;
  from: string;
  to: string;
  call_sid: string;
}

export interface CallAnswered {
  call_sid: string;
  direction: CallDirection;
  answered_status: string;
}

export interface CallEnded {
  call_sid: string;
  direction: CallDirection;
  /** Seconds. */
  duration: number;
}

/** What the dock is told by whichever dialer it runs (JustCall's SDK, or the e2e fake). */
export interface DialerHandlers {
  /** The frame has (re)loaded. */
  onReady: () => void;
  onLogin: (account: DialerAccount | null) => void;
  onLogout: () => void;
  onRinging: (data: CallRinging) => void;
  onAnswered: (data: CallAnswered) => void;
  onEnded: (data: CallEnded) => void;
}

/**
 * The few things the dock needs from a dialer. `JustCallSdkClient` wraps the
 * SDK; the e2e tests use a fake (src/components/dialer/fake-dialer-client.ts).
 */
export interface DialerClient {
  /** Resolves once the frame has loaded. */
  ready(): Promise<void>;
  /** Whether someone is signed in to JustCall in the frame (may never answer if the frame can't talk to us). */
  isLoggedIn(): Promise<boolean>;
  /** Puts the number into JustCall's dialer (`+1` and ten digits). Throws if the dialer isn't ready. */
  dialNumber(number: string): void;
  destroy(): void;
}

/** Builds a dialer inside `container` (an element already in the page). */
export type DialerFactory = (container: HTMLElement, handlers: DialerHandlers) => Promise<DialerClient>;

// --- The dock's state ---------------------------------------------------------------------

/**
 * - `off`: the person turned the dock off (remembered in this browser);
 * - `loading`: JustCall's frame is loading;
 * - `checking`: the frame loaded; asking whether anyone is signed in;
 * - `signed-out`: JustCall's own sign-in is showing in the frame;
 * - `ready`: signed in; "Call" puts numbers here;
 * - `unavailable`: the SDK or the frame failed, or JustCall doesn't answer.
 */
export type DockAvailability = "off" | "loading" | "checking" | "signed-out" | "ready" | "unavailable";

export type UnavailableReason = "load-failed" | "timeout" | "no-answer";

export interface DialedNumber {
  /** The lead whose number it is; null for a number the dock's own field dialled that no lead has (unit 2.14). */
  leadId: string | null;
  /** The organization's name (or the number), for the dock's status line. */
  label: string;
  number: string;
  at: number;
  /** Unit 3.33: JustCall's web dialer with this number, for the dock's "Open JustCall in a window" link (when the server gave it). */
  webDialerUrl?: string;
}

export interface DockCall {
  phase: "ringing" | "answered" | "ended";
  direction: CallDirection;
  callSid: string;
  /** The other party's number as JustCall reported it. */
  number: string;
  /** The lead whose Call put this number in the dock; null for any other call (incoming, or dialled by hand). */
  leadId: string | null;
  label: string | null;
  ringingAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  /** Seconds, from JustCall's `call-ended`. */
  duration: number | null;
}

/**
 * Unit 3.25 (docs/done/call-outcome-prompt.md): after a call made from the CRM
 * ends, the dock asks for its outcome (src/components/dock/call-outcome-prompt.tsx).
 * `result` is null while the outcome buttons show; once JustCall's
 * disposition for the call has logged the outcome first (rule 2), the buttons
 * close and `result` is the line the dock shows instead.
 */
export interface CallPrompt {
  leadId: string;
  /** The organization's name, as the Call that started it gave it. */
  label: string;
  /** JustCall's call id from the dialer ("" when it gave none). */
  callSid: string;
  /** When the dialer reported the call ringing (this browser's clock). */
  ringingAt: number;
  result: string | null;
  /**
   * Unit 3.9: an answered incoming call's outcome, offered from the caller
   * card (src/components/dock/inbound-call-card.tsx): the server's clock when
   * the card looked the caller up, sent as `since` to the outcome check
   * (src/server/call-outcome.ts). Absent for a call made from the CRM.
   */
  inboundSince?: string;
}

export interface DockState {
  availability: DockAvailability;
  reason: UnavailableReason | null;
  account: DialerAccount | null;
  /** The last number Call handed to the dock. */
  dialed: DialedNumber | null;
  call: DockCall | null;
  /** Unit 3.25: the outcome prompt of the last call made from the CRM, until it is answered, skipped or the next call starts. */
  prompt: CallPrompt | null;
}

export const initialDockState: DockState = {
  availability: "loading",
  reason: null,
  account: null,
  dialed: null,
  call: null,
  prompt: null,
};

export type DockAction =
  | { type: "start" }
  | { type: "frame-loaded" }
  | { type: "logged-in"; account: DialerAccount | null }
  | { type: "logged-out" }
  | { type: "unavailable"; reason: UnavailableReason }
  | { type: "dialed"; dialed: DialedNumber }
  | { type: "ringing"; data: CallRinging; at: number }
  | { type: "answered"; data: CallAnswered; at: number }
  | { type: "ended"; data: CallEnded; at: number }
  | { type: "expire-call"; callSid: string }
  // Unit 3.25: the outcome prompt. `prompt-resolved`: JustCall's disposition (or another screen) logged
  // the outcome first, so the buttons close and `result` shows; `prompt-closed`: answered, skipped or dismissed.
  | { type: "prompt-resolved"; callSid: string; leadId: string; result: string }
  | { type: "prompt-closed"; callSid: string; leadId: string }
  // Unit 3.9: the caller card offers the outcome prompt for an answered incoming call that ended, on its lead.
  | { type: "inbound-prompt"; callSid: string; leadId: string; label: string; since: string };

/** The last ten digits of a number, however it is written ("+1 (609) 520-0900" → "6095200900"). */
export function tenDigits(value: string): string {
  return value.replace(/\D/g, "").slice(-10);
}

/** Only numbers shaped like the server's (`+1` and ten digits) are ever put into the dock. */
export function isDialableNumber(value: unknown): value is string {
  return typeof value === "string" && /^\+1\d{10}$/.test(value);
}

/** Whether the dock can take a number now (otherwise a phone button's number waits for it, unit 3.33). */
export function isDockUsable(state: DockState): boolean {
  return state.availability === "ready";
}

function isLive(call: DockCall | null): boolean {
  return call !== null && call.phase !== "ended";
}

/**
 * The dock's state machine. "Off" isn't reduced: it is the person's stored
 * choice, and the dock destroys its dialer while off (`withOff`).
 */
export function dockReducer(state: DockState, action: DockAction): DockState {
  switch (action.type) {
    case "start":
      // A new dialer (turned back on, or Try again): nothing carries over.
      return initialDockState;
    case "frame-loaded":
      // A reload inside the frame (signing in, for one) loads it again: ask again.
      return state.availability === "ready" ? state : { ...state, availability: "checking", reason: null };
    case "logged-in":
      return { ...state, availability: "ready", reason: null, account: action.account ?? state.account };
    case "logged-out":
      // A call can't go on once JustCall has signed the person out.
      return { ...state, availability: "signed-out", reason: null, account: null, call: isLive(state.call) ? null : state.call };
    case "unavailable":
      // A late timeout doesn't undo an answer the frame already gave.
      if (state.availability === "ready" || state.availability === "signed-out") return state;
      return { ...state, availability: "unavailable", reason: action.reason };
    case "dialed":
      // Unit 3.25: the next call dismisses the last call's outcome prompt.
      return { ...state, dialed: action.dialed, prompt: null };
    case "ringing": {
      const { data, at } = action;
      const other = data.direction === "outbound" ? data.to : data.from;
      // Tied to the lead only when it is the number Call just handed over, going out.
      const dialed = state.dialed;
      const mine =
        data.direction === "outbound" &&
        dialed !== null &&
        at - dialed.at <= DIAL_MATCH_WINDOW_MS &&
        tenDigits(other) !== "" &&
        tenDigits(other) === tenDigits(dialed.number);
      return {
        ...state,
        call: {
          phase: "ringing",
          direction: data.direction,
          callSid: String(data.call_sid ?? ""),
          number: String(other ?? ""),
          leadId: mine ? dialed.leadId : null,
          label: mine ? dialed.label : null,
          ringingAt: at,
          answeredAt: null,
          endedAt: null,
          duration: null,
        },
        // Used once: a later call to the same number dialled by hand isn't this lead's Call.
        dialed: mine ? null : state.dialed,
        // Unit 3.25: the next call (any call) dismisses the last call's outcome prompt.
        prompt: null,
      };
    }
    case "answered": {
      const call = state.call;
      if (!call || call.phase === "ended" || !sameCall(call, action.data.call_sid)) return state;
      return { ...state, call: { ...call, phase: "answered", answeredAt: action.at } };
    }
    case "ended": {
      const call = state.call;
      if (!call || call.phase === "ended" || !sameCall(call, action.data.call_sid)) return state;
      const duration = Number.isFinite(action.data.duration) && action.data.duration >= 0 ? Math.round(action.data.duration) : null;
      // Unit 3.25: a call made from the CRM (tied to the lead whose Call put the number here) asks for its outcome.
      const prompt: CallPrompt | null =
        call.leadId !== null
          ? { leadId: call.leadId, label: call.label ?? call.number, callSid: call.callSid, ringingAt: call.ringingAt, result: null }
          : state.prompt;
      return { ...state, call: { ...call, phase: "ended", endedAt: action.at, duration }, prompt };
    }
    case "expire-call":
      return state.call && state.call.phase === "ended" && state.call.callSid === action.callSid ? { ...state, call: null } : state;
    case "prompt-resolved":
      return isPrompt(state.prompt, action) && state.prompt.result === null
        ? { ...state, prompt: { ...state.prompt, result: action.result } }
        : state;
    case "prompt-closed":
      return isPrompt(state.prompt, action) ? { ...state, prompt: null } : state;
    case "inbound-prompt": {
      const call = state.call;
      if (!call || call.direction !== "inbound" || call.phase !== "ended" || call.answeredAt === null || call.callSid !== action.callSid) {
        return state;
      }
      if (isPrompt(state.prompt, action)) return state;
      const { leadId, label, since } = action;
      return { ...state, prompt: { leadId, label, callSid: call.callSid, ringingAt: call.ringingAt, result: null, inboundSince: since } };
    }
  }
}

/**
 * Unit 3.25: whether JustCall's `call-ended` ends the call on screen and it
 * was made from the CRM, so the dock opens with the outcome prompt.
 */
export function endOpensPrompt(state: DockState, data: CallEnded): boolean {
  const call = state.call;
  return call !== null && call.phase !== "ended" && call.leadId !== null && sameCall(call, data.call_sid);
}

/** Whether an action about the outcome prompt is about the one on screen (not an older call's). */
function isPrompt(prompt: CallPrompt | null, action: { callSid: string; leadId: string }): prompt is CallPrompt {
  return prompt !== null && prompt.callSid === action.callSid && prompt.leadId === action.leadId;
}

/** The state to show: "off" when the person turned the dock off. */
export function withOff(state: DockState, off: boolean): DockState {
  return off ? { ...initialDockState, availability: "off" } : state;
}

/** A later event belongs to the call on screen when JustCall gives the same call id (or none at all). */
function sameCall(call: DockCall, callSid: unknown): boolean {
  return !call.callSid || !callSid || call.callSid === String(callSid);
}

/** "0:42", "1:03", "1:02:03". */
export function formatCallDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** "Ringing…", "On a call 0:42", "Call ended, 1:03" (for the dock and the lead whose Call was pressed). */
export function callLine(call: DockCall, now: number): string {
  if (call.phase === "ringing") return call.direction === "inbound" ? "Incoming call ringing…" : "Ringing…";
  if (call.phase === "answered") return `On a call ${formatCallDuration((now - (call.answeredAt ?? now)) / 1000)}`;
  return call.duration === null ? "Call ended" : `Call ended, ${formatCallDuration(call.duration)}`;
}

/** The dock's status line. */
export function dockStatusLine(state: DockState, now: number): string {
  if (state.call) {
    const who = state.call.label ?? (state.call.number || null);
    return who ? `${who} · ${callLine(state.call, now)}` : callLine(state.call, now);
  }
  switch (state.availability) {
    // Unit 3.33 (docs/done/in-app-dialer.md rule 3): the reasons, in the user's words.
    case "off":
      return "Dialer off.";
    case "loading":
    case "checking":
      return "JustCall is loading…";
    case "signed-out":
      return "Sign in to JustCall below.";
    case "ready":
      return state.dialed ? `${state.dialed.label}: number ready. Press call in the dialer.` : "Ready. Press Call on a lead.";
    case "unavailable":
      return "JustCall didn't load; reload the page.";
  }
}

/** Unit 3.33: the line under the dock's number field while a phone button's call waits for the dock. */
export function pendingDialLine(label: string): string {
  return `Calling ${label} as soon as JustCall is ready.`;
}

/**
 * Unit 2.14: why the dock's own number field can't call yet (it never opens
 * JustCall's window), or null when it can.
 */
export function dockNotReadyReason(state: DockState): string | null {
  switch (state.availability) {
    case "ready":
      return null;
    case "loading":
    case "checking":
      return "JustCall's dialer is still connecting. Wait until it says Ready, then press Call.";
    case "signed-out":
      return "Sign in to JustCall in the dialer below first, then press Call.";
    case "unavailable":
      // Unit 3.33: the status line's words (rule 3), with the dock's own Try again.
      return "JustCall didn't load; reload the page, or press Try again, then Call.";
    case "off":
      return "The dialer is off. Turn it on to call from here.";
  }
}

/** The collapsed pill's short label. */
export function dockPillLabel(state: DockState, now: number): string {
  if (state.call) return callLine(state.call, now);
  switch (state.availability) {
    case "off":
      return "Dialer off";
    case "loading":
    case "checking":
      return "Connecting…";
    case "signed-out":
      return "Sign in to JustCall";
    case "ready":
      return "Ready";
    case "unavailable":
      return "Unavailable";
  }
}
