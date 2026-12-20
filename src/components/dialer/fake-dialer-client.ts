import type { CallAnswered, CallEnded, CallRinging, DialerClient, DialerFactory } from "@/lib/dialer";

/**
 * A stand-in for JustCall's Dialer SDK, for the end-to-end tests only (unit
 * 2.6b). The dock uses it instead of the real SDK when the test-only routes
 * are on (src/server/test-routes.ts: never in a production build); the
 * Playwright browser can't load app.justcall.io.
 *
 * - `dialNumber` records the number on the page (`window.__properlyprFakeDialer.dialed`)
 *   and with the fake JustCall routes (`GET /api/test/justcall/requests`, path `sdk/dial`).
 * - A test fires JustCall's events with
 *   `window.__properlyprFakeDialer.emit("call-ringing", { … })`, and signs in or
 *   out with `login()` / `logout()`.
 * - `window.__properlyprFakeDialerMode`, set before the page loads, picks how
 *   the dialer behaves: "signed-in" (the default), "signed-out", "unavailable"
 *   (fails to load, like a blocked script) or "silent" (loads, never answers).
 * - `window.__properlyprFakeDialerCreated` counts the dialers built in this page,
 *   so a test can see the dock wasn't rebuilt by a navigation.
 */

export interface FakeDialerControl {
  dialed: string[];
  emit: (name: "call-ringing" | "call-answered" | "call-ended", data: CallRinging | CallAnswered | CallEnded) => void;
  login: (account?: { name: string; email: string }) => void;
  logout: () => void;
}

type FakeWindow = Window & {
  __properlyprFakeDialer?: FakeDialerControl;
  __properlyprFakeDialerMode?: "signed-in" | "signed-out" | "unavailable" | "silent";
  __properlyprFakeDialerCreated?: number;
};

export const createFakeDialerClient: DialerFactory = async (container, handlers) => {
  const w = window as FakeWindow;
  const mode = w.__properlyprFakeDialerMode ?? "signed-in";
  if (mode === "unavailable") throw new Error("The fake JustCall dialer was told not to load.");
  w.__properlyprFakeDialerCreated = (w.__properlyprFakeDialerCreated ?? 0) + 1;

  let loggedIn = mode === "signed-in";
  let destroyed = false;
  const frame = document.createElement("div");
  frame.setAttribute("data-fake-justcall-dialer", "");
  frame.style.cssText = "width:100%;height:100%;padding:16px;font:14px/1.4 system-ui;";
  const render = (dialed: string[]) => {
    frame.textContent = `Fake JustCall dialer (tests). ${loggedIn ? "Signed in." : "Sign in to JustCall."}${
      dialed.length ? ` Number: ${dialed.at(-1)}` : ""
    }`;
  };
  const control: FakeDialerControl = {
    dialed: [],
    emit: (name, data) => {
      if (destroyed) return;
      if (name === "call-ringing") handlers.onRinging(data as CallRinging);
      else if (name === "call-answered") handlers.onAnswered(data as CallAnswered);
      else handlers.onEnded(data as CallEnded);
    },
    login: (account = { name: "Test Rep", email: "rep@properlypr.com" }) => {
      loggedIn = true;
      render(control.dialed);
      if (!destroyed) handlers.onLogin(account);
    },
    logout: () => {
      loggedIn = false;
      render(control.dialed);
      if (!destroyed) handlers.onLogout();
    },
  };
  render(control.dialed);
  container.appendChild(frame);
  w.__properlyprFakeDialer = control;

  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  setTimeout(() => {
    if (destroyed) return;
    markReady();
    handlers.onReady();
  }, 50);

  const client: DialerClient = {
    ready: () => ready,
    isLoggedIn: () => (mode === "silent" ? new Promise<boolean>(() => {}) : Promise.resolve(loggedIn)),
    dialNumber: (number) => {
      if (destroyed) throw new Error("dialer_not_ready");
      control.dialed.push(number);
      render(control.dialed);
      void fetch(`/api/test/justcall/sdk/dial?number=${encodeURIComponent(number)}`, { method: "POST" }).catch(() => {});
    },
    destroy: () => {
      destroyed = true;
      frame.remove();
      if (w.__properlyprFakeDialer === control) delete w.__properlyprFakeDialer;
    },
  };
  return client;
};
