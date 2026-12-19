import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Unit 1.10: src/instrumentation.ts installs the live-updates transport when
 * a server starts, in the Node.js runtime only and never during `next build`.
 * Which transport it installs is tested in live-transport.test.ts.
 */

const install = vi.hoisted(() => vi.fn());
vi.mock("@/server/live-transport", () => ({ installLiveTransport: install }));

afterEach(() => {
  vi.unstubAllEnvs();
  install.mockClear();
});

describe("instrumentation register()", () => {
  it("installs the live transport in the Node.js runtime", async () => {
    const { register } = await import("@/instrumentation");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    await register();
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("does nothing in the Edge runtime", async () => {
    const { register } = await import("@/instrumentation");
    vi.stubEnv("NEXT_RUNTIME", "edge");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    await register();
    expect(install).not.toHaveBeenCalled();
  });

  it("does nothing while next build prerenders pages", async () => {
    const { register } = await import("@/instrumentation");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    await register();
    expect(install).not.toHaveBeenCalled();
  });
});
