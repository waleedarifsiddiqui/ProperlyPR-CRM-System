import { describe, expect, it } from "vitest";
import {
  REFRESH_LEAD_COOLDOWN_MS,
  REFRESH_PER_MINUTE,
  RefreshLimiter,
  refreshRefusalMessage,
  refreshRefusalReason,
  refreshWaitText,
  waitSeconds,
} from "@/lib/conversation-cooldown";

/**
 * Unit 2.13 (done rule phase2-followups.md 6, "add cooldown for sure"): the
 * "Check Instantly" limits on their own, with a clock passed in. One check
 * per lead per person per 30 s; ten a minute per person across leads; a
 * refusal records nothing and says how long to wait.
 */

const T0 = Date.parse("2026-12-21T15:00:00Z");

describe("the wait message", () => {
  it("rounds up to whole seconds, never below 1", () => {
    expect(waitSeconds(18_000)).toBe(18);
    expect(waitSeconds(17_001)).toBe(18);
    expect(waitSeconds(1)).toBe(1);
    expect(waitSeconds(0)).toBe(1);
    expect(waitSeconds(-5)).toBe(1);
  });

  it("reads 'Check again in 18 s' on the button and says why in the refusal", () => {
    expect(refreshWaitText(18)).toBe("Check again in 18 s");
    expect(refreshWaitText(1)).toBe("Check again in 1 s");
    expect(refreshWaitText(0)).toBe("Check again in 1 s");
    expect(refreshRefusalReason("lead")).toBe("Instantly was checked for this lead less than 30 seconds ago.");
    expect(refreshRefusalReason("person")).toMatch(/^You've checked Instantly 10 times in the last minute/);
    expect(refreshRefusalMessage("lead", 18)).toBe("Instantly was checked for this lead less than 30 seconds ago. Check again in 18 s.");
  });
});

describe("one check per lead per person every 30 s", () => {
  it("refuses a second check of the same lead within 30 s, with the time left, and allows it after", () => {
    const limiter = new RefreshLimiter();
    expect(limiter.take("ann", "lead-1", T0)).toEqual({ ok: true });
    expect(limiter.take("ann", "lead-1", T0 + 12_000)).toEqual({ ok: false, waitMs: 18_000, limit: "lead" });
    expect(limiter.take("ann", "lead-1", T0 + REFRESH_LEAD_COOLDOWN_MS - 1)).toEqual({ ok: false, waitMs: 1, limit: "lead" });
    expect(limiter.take("ann", "lead-1", T0 + REFRESH_LEAD_COOLDOWN_MS)).toEqual({ ok: true });
  });

  it("a refused check doesn't restart the wait", () => {
    const limiter = new RefreshLimiter();
    limiter.take("ann", "lead-1", T0);
    for (let s = 1; s < 30; s++) expect(limiter.take("ann", "lead-1", T0 + s * 1000).ok).toBe(false);
    expect(limiter.take("ann", "lead-1", T0 + 30_000).ok).toBe(true);
  });

  it("is per person: someone else may check the same lead at once; another lead is fine", () => {
    const limiter = new RefreshLimiter();
    expect(limiter.take("ann", "lead-1", T0).ok).toBe(true);
    expect(limiter.take("bob", "lead-1", T0 + 1).ok).toBe(true);
    expect(limiter.take("ann", "lead-2", T0 + 2).ok).toBe(true);
  });

  it("never asks for more than the cooldown if the clock steps back", () => {
    const limiter = new RefreshLimiter();
    limiter.take("ann", "lead-1", T0);
    const refused = limiter.take("ann", "lead-1", T0 - 60_000);
    expect(refused).toMatchObject({ ok: false, limit: "lead" });
    expect(refused.ok === false && refused.waitMs).toBeLessThanOrEqual(REFRESH_LEAD_COOLDOWN_MS);
  });
});

describe("at most 10 checks a minute per person, across leads", () => {
  it("refuses the 11th within a minute until the oldest of the last ten is a minute old", () => {
    const limiter = new RefreshLimiter();
    for (let i = 0; i < REFRESH_PER_MINUTE; i++) expect(limiter.take("ann", `lead-${i}`, T0 + i * 2_000).ok).toBe(true);
    // The 11th lead at T0 + 25 s: the first check (T0) leaves the window at T0 + 60 s.
    expect(limiter.take("ann", "lead-x", T0 + 25_000)).toEqual({ ok: false, waitMs: 35_000, limit: "person" });
    expect(limiter.take("ann", "lead-x", T0 + 59_999)).toEqual({ ok: false, waitMs: 1, limit: "person" });
    expect(limiter.take("ann", "lead-x", T0 + 60_000)).toEqual({ ok: true });
    // The next one waits for the second check (T0 + 2 s) to leave the window.
    expect(limiter.take("ann", "lead-y", T0 + 60_500)).toEqual({ ok: false, waitMs: 1_500, limit: "person" });
  });

  it("is per person: another person still has all ten", () => {
    const limiter = new RefreshLimiter();
    for (let i = 0; i < REFRESH_PER_MINUTE; i++) limiter.take("ann", `lead-${i}`, T0 + i);
    expect(limiter.take("ann", "lead-x", T0 + 100).ok).toBe(false);
    for (let i = 0; i < REFRESH_PER_MINUTE; i++) expect(limiter.take("bob", `lead-${i}`, T0 + 100 + i).ok).toBe(true);
  });

  it("refused checks don't count towards the ten", () => {
    const limiter = new RefreshLimiter();
    limiter.take("ann", "lead-0", T0);
    for (let i = 0; i < 20; i++) expect(limiter.take("ann", "lead-0", T0 + 100 + i).ok).toBe(false);
    for (let i = 1; i < REFRESH_PER_MINUTE; i++) expect(limiter.take("ann", `lead-${i}`, T0 + 1_000 + i).ok).toBe(true);
    expect(limiter.take("ann", "lead-z", T0 + 2_000).ok).toBe(false);
  });

  it("gives the longer of the two waits when both refuse", () => {
    const limiter = new RefreshLimiter();
    for (let i = 0; i < REFRESH_PER_MINUTE; i++) limiter.take("ann", `lead-${i}`, T0 + i * 1_000);
    // lead-9 was checked at T0 + 9 s (lead wait to T0 + 39 s); the person's window frees at T0 + 60 s.
    expect(limiter.take("ann", "lead-9", T0 + 10_000)).toEqual({ ok: false, waitMs: 50_000, limit: "person" });
  });

  it("reset forgets everything", () => {
    const limiter = new RefreshLimiter();
    limiter.take("ann", "lead-1", T0);
    limiter.reset();
    expect(limiter.take("ann", "lead-1", T0 + 1).ok).toBe(true);
  });
});
