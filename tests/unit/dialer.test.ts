import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DIAL_MATCH_WINDOW_MS,
  JUSTCALL_ORIGIN,
  callLine,
  dockPillLabel,
  dockReducer,
  dockStatusLine,
  formatCallDuration,
  initialDockState,
  isDialableNumber,
  isDockUsable,
  tenDigits,
  withOff,
  type DialerHandlers,
  type DockAction,
  type DockState,
} from "@/lib/dialer";

/**
 * Unit 2.6b: the embedded JustCall dialer. The dock's state machine and
 * wording (src/lib/dialer.ts), the wrapper around JustCall's real Dialer SDK
 * 1.4.2 (src/components/dialer/justcall-sdk-client.ts) run against a minimal
 * stand-in for the browser's window and document, and source checks that the
 * dock only ever receives the number the server returned (done rules 2 and 5:
 * the server's refusal stays the only gate; see click-to-call.test.ts for the
 * refusals themselves).
 */

const T0 = 1_766_000_000_000;

function run(...actions: DockAction[]): DockState {
  return actions.reduce(dockReducer, initialDockState);
}

const ready: DockAction[] = [{ type: "frame-loaded" }, { type: "logged-in", account: { name: "Sehar", email: "sehar@properlypr.com" } }];
const dialed = (number = "+16095200900", at = T0): DockAction => ({
  type: "dialed",
  dialed: { leadId: "lead-1", label: "Asbury Park Arts Council", number, at },
});
const ringing = (to: string, at = T0 + 2_000, direction: "inbound" | "outbound" = "outbound", sid = "CA1"): DockAction => ({
  type: "ringing",
  data: { direction, from: direction === "outbound" ? "+17325550100" : to, to: direction === "outbound" ? to : "+17325550100", call_sid: sid },
  at,
});

describe("the dock's state", () => {
  it("loads, checks the sign-in, and is usable only once someone is signed in to JustCall", () => {
    expect(initialDockState.availability).toBe("loading");
    expect(isDockUsable(initialDockState)).toBe(false);
    const checking = run({ type: "frame-loaded" });
    expect(checking.availability).toBe("checking");
    expect(isDockUsable(checking)).toBe(false);
    const signedIn = run(...ready);
    expect(signedIn).toMatchObject({ availability: "ready", account: { name: "Sehar" } });
    expect(isDockUsable(signedIn)).toBe(true);
    // A later frame load (signing in again, say) keeps it ready.
    expect(dockReducer(signedIn, { type: "frame-loaded" }).availability).toBe("ready");
  });

  it("signed out: JustCall's own sign-in shows in the frame and Call doesn't use the dock", () => {
    const out = run({ type: "frame-loaded" }, { type: "logged-out" });
    expect(out.availability).toBe("signed-out");
    expect(isDockUsable(out)).toBe(false);
    // Unit 3.33 (in-app-dialer.md rule 3): the reason in the user's words; no window is offered.
    expect(dockStatusLine(out, T0)).toBe("Sign in to JustCall below.");
    expect(dockPillLabel(out, T0)).toBe("Sign in to JustCall");
    // Signing in inside the frame makes it usable.
    expect(dockReducer(out, { type: "logged-in", account: null }).availability).toBe("ready");
    // Signed out during a call: the call is gone.
    const onCall = run(...ready, dialed(), ringing("+16095200900"));
    expect(dockReducer(onCall, { type: "logged-out" }).call).toBeNull();
  });

  it("failed to load, timed out or no answer from the frame: unavailable, and a late timeout doesn't undo an answer", () => {
    for (const reason of ["load-failed", "timeout", "no-answer"] as const) {
      const failed = run({ type: "unavailable", reason });
      expect(failed).toMatchObject({ availability: "unavailable", reason });
      expect(isDockUsable(failed)).toBe(false);
    }
    // Unit 3.33 (in-app-dialer.md rule 3): "JustCall didn't load; reload the page", with no window offered.
    expect(dockStatusLine(run({ type: "unavailable", reason: "timeout" }), T0)).toBe("JustCall didn't load; reload the page.");
    expect(dockStatusLine(run({ type: "frame-loaded" }, { type: "unavailable", reason: "no-answer" }), T0)).toBe(
      "JustCall didn't load; reload the page.",
    );
    expect(run(...ready, { type: "unavailable", reason: "timeout" }).availability).toBe("ready");
    expect(run({ type: "frame-loaded" }, { type: "logged-out" }, { type: "unavailable", reason: "no-answer" }).availability).toBe("signed-out");
    // A frame that loads late, or an answer that comes late, recovers it.
    expect(run({ type: "unavailable", reason: "timeout" }, { type: "frame-loaded" }).availability).toBe("checking");
    expect(run({ type: "frame-loaded" }, { type: "unavailable", reason: "no-answer" }, { type: "logged-in", account: null }).availability).toBe(
      "ready",
    );
  });

  it("start (turned back on, Try again) begins afresh; off is shown from the stored choice", () => {
    const busy = run(...ready, dialed(), ringing("+16095200900"));
    expect(dockReducer(busy, { type: "start" })).toEqual(initialDockState);
    const off = withOff(busy, true);
    expect(off).toMatchObject({ availability: "off", call: null, dialed: null });
    expect(isDockUsable(off)).toBe(false);
    expect(dockPillLabel(off, T0)).toBe("Dialer off");
    expect(withOff(busy, false)).toBe(busy);
  });
});

describe("the call on the dock", () => {
  it("ties ringing to the lead whose Call handed over the number, then answered and ended", () => {
    const afterDial = run(...ready, dialed());
    expect(dockStatusLine(afterDial, T0)).toBe("Asbury Park Arts Council: number ready. Press call in the dialer.");

    const ring = dockReducer(afterDial, ringing("+1 (609) 520-0900"));
    expect(ring.call).toMatchObject({ phase: "ringing", leadId: "lead-1", label: "Asbury Park Arts Council", callSid: "CA1" });
    expect(ring.dialed).toBeNull();
    expect(callLine(ring.call!, T0)).toBe("Ringing…");
    expect(dockStatusLine(ring, T0)).toBe("Asbury Park Arts Council · Ringing…");

    const answered = dockReducer(ring, { type: "answered", data: { call_sid: "CA1", direction: "outbound", answered_status: "answered" }, at: T0 + 5_000 });
    expect(answered.call).toMatchObject({ phase: "answered", answeredAt: T0 + 5_000 });
    expect(callLine(answered.call!, T0 + 47_000)).toBe("On a call 0:42");
    expect(dockPillLabel(answered, T0 + 47_000)).toBe("On a call 0:42");
    // Before the clock has ticked, never a negative time.
    expect(callLine(answered.call!, 0)).toBe("On a call 0:00");

    const ended = dockReducer(answered, { type: "ended", data: { call_sid: "CA1", direction: "outbound", duration: 63 }, at: T0 + 68_000 });
    expect(ended.call).toMatchObject({ phase: "ended", duration: 63, leadId: "lead-1" });
    expect(callLine(ended.call!, T0)).toBe("Call ended, 1:03");
    // It fades later; an expiry for another call changes nothing.
    expect(dockReducer(ended, { type: "expire-call", callSid: "CA2" })).toBe(ended);
    expect(dockReducer(ended, { type: "expire-call", callSid: "CA1" }).call).toBeNull();
  });

  it("doesn't tie a call to the lead when it is incoming, another number, or long after the Call", () => {
    const afterDial = run(...ready, dialed());
    const inbound = dockReducer(afterDial, ringing("+16095200900", T0 + 1_000, "inbound"));
    expect(inbound.call).toMatchObject({ leadId: null, direction: "inbound", number: "+16095200900" });
    expect(callLine(inbound.call!, T0)).toBe("Incoming call ringing…");
    expect(inbound.dialed).not.toBeNull();

    expect(dockReducer(afterDial, ringing("+17325559999")).call).toMatchObject({ leadId: null, label: null });
    expect(dockReducer(afterDial, ringing("+16095200900", T0 + DIAL_MATCH_WINDOW_MS + 1)).call?.leadId).toBeNull();
    expect(dockReducer(afterDial, ringing("")).call?.leadId).toBeNull();
    // Nothing handed over: an outgoing call dialled by hand is nobody's.
    expect(run(...ready, ringing("+16095200900")).call?.leadId).toBeNull();
  });

  it("ignores answered and ended events for another call id, and repeated ends", () => {
    const ring = run(...ready, dialed(), ringing("+16095200900"));
    expect(dockReducer(ring, { type: "answered", data: { call_sid: "OTHER", direction: "outbound", answered_status: "x" }, at: T0 })).toBe(ring);
    expect(dockReducer(ring, { type: "ended", data: { call_sid: "OTHER", direction: "outbound", duration: 5 }, at: T0 })).toBe(ring);
    const ended = dockReducer(ring, { type: "ended", data: { call_sid: "CA1", direction: "outbound", duration: 0 }, at: T0 });
    expect(callLine(ended.call!, T0)).toBe("Call ended, 0:00");
    expect(dockReducer(ended, { type: "ended", data: { call_sid: "CA1", direction: "outbound", duration: 99 }, at: T0 })).toBe(ended);
    const noDuration = dockReducer(ring, { type: "ended", data: { call_sid: "CA1", direction: "outbound", duration: Number.NaN }, at: T0 });
    expect(callLine(noDuration.call!, T0)).toBe("Call ended");
    expect(dockReducer(initialDockState, { type: "answered", data: { call_sid: "CA1", direction: "outbound", answered_status: "x" }, at: T0 })).toBe(
      initialDockState,
    );
  });

  it("formats durations and digits", () => {
    expect(formatCallDuration(0)).toBe("0:00");
    expect(formatCallDuration(42)).toBe("0:42");
    expect(formatCallDuration(63)).toBe("1:03");
    expect(formatCallDuration(3723)).toBe("1:02:03");
    expect(formatCallDuration(-5)).toBe("0:00");
    expect(tenDigits("+1 (609) 520-0900")).toBe("6095200900");
    expect(tenDigits("16095200900")).toBe("6095200900");
  });

  it("accepts only numbers shaped like the server's (+1 and ten digits)", () => {
    expect(isDialableNumber("+16095200900")).toBe(true);
    for (const bad of ["6095200900", "+1609520090", "+160952009001", "tel:+16095200900", "+16095200900;ext=1", " +16095200900", "+44 20 7946 0958", 16095200900, null, undefined]) {
      expect(isDialableNumber(bad)).toBe(false);
    }
  });
});

// --- The SDK wrapper, against JustCall's real SDK (1.4.2) --------------------------------------------

type Listener = (event: { origin: string; source: unknown; data: unknown; stopImmediatePropagation: () => void }) => void;

/** Just enough of a browser for the SDK: a window with message listeners, a document with one container. */
function fakeBrowser() {
  const listeners: Listener[] = [];
  const frameWindow = { postMessage: vi.fn() };
  const otherWindow = { postMessage: vi.fn() };
  let iframe: (Record<string, unknown> & { style: Record<string, string>; parentNode: unknown; onload?: () => void }) | null = null;
  const container = {
    id: "properlypr-justcall-dialer",
    children: [] as unknown[],
    appendChild(child: typeof iframe) {
      child!.parentNode = container;
      container.children.push(child);
      return child;
    },
    removeChild(child: unknown) {
      container.children = container.children.filter((c) => c !== child);
      if (iframe === child) iframe!.parentNode = null;
    },
    querySelector(selector: string) {
      return selector === "iframe" ? (container.children[0] ?? null) : null;
    },
  };
  const window = {
    addEventListener: (type: string, fn: Listener) => {
      if (type === "message") listeners.push(fn);
    },
    removeEventListener: (type: string, fn: Listener) => {
      const i = listeners.indexOf(fn);
      if (type === "message" && i >= 0) listeners.splice(i, 1);
    },
  };
  const document = {
    getElementById: (id: string) => (id === container.id ? container : null),
    createElement: (tag: string) => {
      iframe = { tag, style: {}, parentNode: null, contentWindow: frameWindow };
      return iframe;
    },
  };
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  return {
    container,
    frameWindow,
    otherWindow,
    iframe: () => iframe!,
    listenerCount: () => listeners.length,
    post: (data: unknown, origin = JUSTCALL_ORIGIN, source: unknown = frameWindow) => {
      let stopped = false;
      const event = { origin, source, data, stopImmediatePropagation: () => (stopped = true) };
      for (const fn of [...listeners]) {
        fn(event);
        if (stopped) break;
      }
    },
  };
}

function handlers() {
  return {
    onReady: vi.fn(),
    onLogin: vi.fn(),
    onLogout: vi.fn(),
    onRinging: vi.fn(),
    onAnswered: vi.fn(),
    onEnded: vi.fn(),
  } satisfies DialerHandlers;
}

describe("the JustCall SDK wrapper", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("puts JustCall's dialer frame in the container with the microphone allowed, and reports its load", async () => {
    const browser = fakeBrowser();
    const h = handlers();
    const { createJustCallSdkClient } = await import("@/components/dialer/justcall-sdk-client");
    const client = await createJustCallSdkClient(browser.container as unknown as HTMLElement, h);
    const frame = browser.iframe();
    expect(frame).toMatchObject({ tag: "iframe", src: "https://app.justcall.io/dialer", title: "JustCall dialer" });
    expect(String(frame.allow)).toMatch(/\bmicrophone\b/);
    expect(String(frame.allow)).toMatch(/\bautoplay\b/);

    // Not loaded yet: dialling refuses.
    expect(() => client.dialNumber("+16095200900")).toThrow(/dialer_not_ready/);
    frame.onload!();
    expect(h.onReady).toHaveBeenCalledTimes(1);
    await expect(client.ready()).resolves.toBeUndefined();

    // dialNumber posts the number to JustCall's frame only, at JustCall's origin.
    client.dialNumber("+16095200900");
    expect(browser.frameWindow.postMessage).toHaveBeenCalledWith({ type: "dial-number", phoneNumber: "+16095200900" }, "https://app.justcall.io");

    // isLoggedIn asks the frame and waits for its answer: an answer from anywhere else doesn't count.
    const answer = client.isLoggedIn();
    expect(browser.frameWindow.postMessage).toHaveBeenLastCalledWith({ type: "is-logged-in" }, "https://app.justcall.io");
    let settled: boolean | null = null;
    void answer.then((value) => (settled = value));
    browser.post({ name: "is-logged-in", data: "true" }, "https://evil.example");
    browser.post({ name: "is-logged-in", data: "true" }, JUSTCALL_ORIGIN, browser.otherWindow);
    await Promise.resolve();
    expect(settled).toBeNull();
    browser.post({ name: "is-logged-in", data: "false" });
    await expect(answer).resolves.toBe(false);
    client.destroy();
  });

  it("passes on JustCall's events only from JustCall's origin and its own frame", async () => {
    const browser = fakeBrowser();
    const h = handlers();
    const { createJustCallSdkClient } = await import("@/components/dialer/justcall-sdk-client");
    const client = await createJustCallSdkClient(browser.container as unknown as HTMLElement, h);
    browser.iframe().onload!();

    const ringingData = { direction: "outbound", from: "+17325550100", to: "+16095200900", call_sid: "CA1" };
    browser.post({ name: "call-ringing", data: ringingData }, "https://evil.example");
    browser.post({ name: "call-ringing", data: ringingData }, JUSTCALL_ORIGIN, browser.otherWindow);
    browser.post({ name: "logged-in-status", data: { logged_in: true, login_numbers: [], user_info: { name: "X", email: "x@y" } } }, "https://evil.example");
    browser.post({ name: "logged-in-status", data: { logged_in: false } }, "https://evil.example");
    expect(h.onRinging).not.toHaveBeenCalled();
    expect(h.onLogin).not.toHaveBeenCalled();
    expect(h.onLogout).not.toHaveBeenCalled();

    browser.post({ name: "call-ringing", data: ringingData });
    browser.post({ name: "call-answered", data: { call_sid: "CA1", direction: "outbound", answered_status: "answered" } });
    browser.post({ name: "call-ended", data: { call_sid: "CA1", direction: "outbound", duration: 63 } });
    browser.post({
      name: "logged-in-status",
      data: { logged_in: true, login_numbers: ["+17325550100"], user_info: { name: "Sehar", email: "sehar@properlypr.com" } },
    });
    browser.post({ name: "logged-in-status", data: { logged_in: false } });
    expect(h.onRinging).toHaveBeenCalledWith(ringingData);
    expect(h.onAnswered).toHaveBeenCalledWith({ call_sid: "CA1", direction: "outbound", answered_status: "answered" });
    expect(h.onEnded).toHaveBeenCalledWith({ call_sid: "CA1", direction: "outbound", duration: 63 });
    expect(h.onLogin).toHaveBeenCalledWith({ name: "Sehar", email: "sehar@properlypr.com" });
    expect(h.onLogout).toHaveBeenCalledTimes(1);

    // After destroy nothing is passed on, though the SDK leaves its own listener behind.
    const before = browser.listenerCount();
    client.destroy();
    expect(browser.listenerCount()).toBe(before - 1);
    expect(browser.container.children).toHaveLength(0);
    browser.post({ name: "call-ringing", data: ringingData });
    expect(h.onRinging).toHaveBeenCalledTimes(1);
  });

  it("fails (so Call keeps JustCall's window) when the container isn't in the page", async () => {
    const browser = fakeBrowser();
    const { createJustCallSdkClient } = await import("@/components/dialer/justcall-sdk-client");
    const missing = { ...browser.container, id: "not-in-the-page" };
    const before = browser.listenerCount();
    await expect(createJustCallSdkClient(missing as unknown as HTMLElement, handlers())).rejects.toThrow(/dialer_id_not_found/);
    expect(browser.listenerCount()).toBe(before);
  });
});

// --- Only the server's number reaches the dock -------------------------------------------------------

describe("the dock dials only what the server approved (done rules 2 and 5)", () => {
  const root = join(__dirname, "..", "..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");

  it("Call hands the dock the number from the server's answer, and only after the server agreed", () => {
    const button = read("src/components/leads/click-to-call.tsx");
    const refusedAt = button.indexOf("if (!result.ok)");
    const numberAt = button.indexOf("const { appUrl, webDialerUrl, number, phoneDisplay } = result.data;");
    // Unit 3.33 (in-app-dialer.md rules 1-3): the phone button hands the dock the server's number through
    // callFromButton, which dials now or keeps it waiting in the open dock; never a window.
    const dialAt = button.indexOf("dock.callFromButton({ leadId: lead.id, label: lead.organizationName, number, phoneDisplay, webDialerUrl })");
    expect(refusedAt).toBeGreaterThan(0);
    expect(numberAt).toBeGreaterThan(refusedAt);
    expect(dialAt).toBeGreaterThan(numberAt);
    // One place dials, and it never builds a number itself.
    expect(button.match(/\.callFromButton\(/g)).toHaveLength(1);
    expect(button).not.toMatch(/\.dial\(/);
    expect(button).not.toMatch(/lead\.phone\s*[,)}]|`\+1\$\{|justCallDialTargets|app\.justcall\.io|justcall:\/\//);
  });

  it("the dock checks the number's shape and its own readiness before dialling", () => {
    const dock = read("src/components/dialer/dialer-dock.tsx");
    expect(dock).toMatch(/if \(!client \|\| !isDockUsable\(stateRef\.current\) \|\| !isDialableNumber\(input\.number\)\) return false;/);
    // Unit 3.33: a phone button's number that has to wait for the dock is checked the same way first.
    expect(dock).toMatch(/if \(!enabledRef\.current \|\| !isDialableNumber\(input\.number\)\) return "no-dock";/);
    expect(dock.match(/\.dialNumber\(/g)).toHaveLength(1);
  });

  it("the e2e fake dialer is chosen only where the test-only routes are on, and loaded only then", () => {
    expect(read("src/app/(app)/layout.tsx")).toContain("<WorkspaceProvider testDialer={areTestRoutesEnabled()}>");
    const dock = read("src/components/dialer/dialer-dock.tsx");
    expect(dock).toContain(
      'if (process.env.NODE_ENV !== "production" && testDialer) return (await import("./fake-dialer-client")).createFakeDialerClient;',
    );
    expect(dock).not.toMatch(/^import .*fake-dialer-client/m);
  });
});
