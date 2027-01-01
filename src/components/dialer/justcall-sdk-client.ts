import {
  JUSTCALL_ORIGIN,
  type CallAnswered,
  type CallEnded,
  type CallRinging,
  type DialerAccount,
  type DialerClient,
  type DialerFactory,
} from "@/lib/dialer";

/**
 * JustCall's Dialer SDK (`@justcall/justcall-dialer-sdk`, pinned in
 * package.json) behind the dock's small `DialerClient` interface (unit 2.6b).
 * Browser only: the SDK is loaded with `import()` when the dock starts, never
 * during server rendering, and a failed load is reported to the dock (which
 * then says "JustCall didn't load; reload the page" and offers its "Open
 * JustCall in a window" link, unit 3.33).
 *
 * What the SDK (1.4.2) does, read from its source: it appends
 * `<iframe src="https://app.justcall.io/dialer" allow="microphone; autoplay;
 * clipboard-read; clipboard-write;">` (365 × 610) to the element with the
 * given id; `onReady` fires on the frame's `load`; `dialNumber` posts
 * `{ type: "dial-number", phoneNumber }` to the frame (JustCall's README:
 * it "prepopulates the dialer"); call events arrive as `message` events.
 *
 * The SDK's own `message` listener doesn't check where a message came from,
 * so this wrapper does: a listener added before the SDK's (listeners run in
 * the order they were added) marks each message as trusted only when it comes
 * from JustCall's origin and from this dock's own frame, stops any untrusted
 * message shaped like the SDK's (`{ name: "is-logged-in" | "call-ringing" | … }`)
 * before the SDK sees it, and drops every callback the SDK makes for an
 * untrusted message. After `destroy()` nothing is passed on (the SDK leaves
 * its listener on the window).
 */
export const createJustCallSdkClient: DialerFactory = async (container, handlers) => {
  const { JustCallDialer } = await import("@justcall/justcall-dialer-sdk");
  if (!container.id) throw new Error("The dialer's container needs an id.");

  let frame: HTMLIFrameElement | null = null;
  let trusted = false;
  let destroyed = false;
  const gate = (event: MessageEvent) => {
    trusted = event.origin === JUSTCALL_ORIGIN && frame !== null && event.source === frame.contentWindow;
    // A message dressed as JustCall's from anywhere else never reaches the SDK
    // (its `is-logged-in` answer resolves `isLoggedIn()` without any check).
    if (!trusted && isDialerMessage(event.data)) event.stopImmediatePropagation();
  };
  /** Runs `fn` only for a message from JustCall's frame, and never after destroy(). */
  const ifTrusted =
    <Args extends unknown[]>(fn: (...args: Args) => void) =>
    (...args: Args) => {
      if (!destroyed && trusted) fn(...args);
    };
  window.addEventListener("message", gate);

  let sdk: InstanceType<typeof JustCallDialer>;
  try {
    sdk = new JustCallDialer({
      dialerId: container.id,
      onLogin: ifTrusted((data) => handlers.onLogin(accountOf(data))),
      onLogout: ifTrusted(() => handlers.onLogout()),
      // The frame's own load event, not a message.
      onReady: () => {
        if (!destroyed) handlers.onReady();
      },
    });
  } catch (error) {
    window.removeEventListener("message", gate);
    throw error;
  }
  frame = container.querySelector("iframe");
  if (frame) {
    frame.title = "JustCall dialer";
    frame.style.display = "block";
  }
  sdk.on("call-ringing", ifTrusted((data: CallRinging) => handlers.onRinging(data)));
  sdk.on("call-answered", ifTrusted((data: CallAnswered) => handlers.onAnswered(data)));
  sdk.on("call-ended", ifTrusted((data: CallEnded) => handlers.onEnded(data)));

  const client: DialerClient = {
    ready: () => sdk.ready(),
    isLoggedIn: () => sdk.isLoggedIn(),
    dialNumber: (number) => sdk.dialNumber(number),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener("message", gate);
      try {
        sdk.destroy();
      } catch {
        // Already gone.
      }
    },
  };
  return client;
};

/** The messages the SDK 1.4.2 acts on (`{ name, data }`). */
const DIALER_MESSAGES = new Set(["logged-in-status", "is-logged-in", "call-ringing", "call-answered", "call-ended", "sms-received"]);

function isDialerMessage(data: unknown): boolean {
  return typeof data === "object" && data !== null && DIALER_MESSAGES.has((data as { name?: unknown }).name as string);
}

function accountOf(data: unknown): DialerAccount | null {
  const info = (data as { user_info?: { name?: unknown; email?: unknown } } | null)?.user_info;
  if (!info) return null;
  return {
    name: typeof info.name === "string" ? info.name : "",
    email: typeof info.email === "string" ? info.email : "",
  };
}
