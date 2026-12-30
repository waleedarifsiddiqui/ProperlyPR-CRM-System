import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Unit 1.10: src/instrumentation.ts installs the live-updates transport when
 * a server starts, in the Node.js runtime only and never during `next build`.
 * Which transport it installs is tested in live-transport.test.ts.
 *
 * Unit 5.4: it also starts the scheduled jobs' timer, under the same rules
 * (the timer itself is tested in jobs.test.ts).
 */

const install = vi.hoisted(() => vi.fn());
const startTimer = vi.hoisted(() => vi.fn());
vi.mock("@/server/live-transport", () => ({ installLiveTransport: install }));
vi.mock("@/server/job-timer", () => ({ startJobTimer: startTimer }));

afterEach(() => {
  vi.unstubAllEnvs();
  install.mockClear();
  startTimer.mockClear();
});

describe("instrumentation register()", () => {
  it("installs the live transport and starts the jobs timer in the Node.js runtime", async () => {
    const { register } = await import("@/instrumentation");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    await register();
    expect(install).toHaveBeenCalledTimes(1);
    expect(startTimer).toHaveBeenCalledTimes(1);
  });

  it("does nothing in the Edge runtime", async () => {
    const { register } = await import("@/instrumentation");
    vi.stubEnv("NEXT_RUNTIME", "edge");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    await register();
    expect(install).not.toHaveBeenCalled();
    expect(startTimer).not.toHaveBeenCalled();
  });

  it("does nothing while next build prerenders pages", async () => {
    const { register } = await import("@/instrumentation");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    await register();
    expect(install).not.toHaveBeenCalled();
    expect(startTimer).not.toHaveBeenCalled();
  });
});
