/**
 * The cooldown on "Check Instantly" (unit 2.13; done rule
 * docs/done/phase2-followups.md 6: "add cooldown for sure").
 *
 * Instantly allows 20 `GET /emails` a minute (its limits apply to the whole
 * workspace), and one press of "Check Instantly" costs one or two of them
 * (one per address the lead has). So each person may check a given lead once
 * every 30 seconds, and at most 10 times a minute across all leads. The limit
 * is per person: two or three people checking hard at the same moment can
 * still reach Instantly's limit (the client then waits out the 429). A refused press does nothing and says how
 * long to wait. The automatic read after a reply webhook is not counted and
 * never refused (src/server/instantly-replies.ts).
 *
 * The limiter is pure (the clock is passed in) so it can be tested; the
 * server keeps one in memory per instance, like the N8N limits (unit 2.5).
 * Wording is here so the browser and the server say the same thing.
 */

/** One check per lead per person in this many milliseconds. */
export const REFRESH_LEAD_COOLDOWN_MS = 30_000;
/** At most this many checks per person in `REFRESH_WINDOW_MS`, across leads. */
export const REFRESH_PER_MINUTE = 10;
export const REFRESH_WINDOW_MS = 60_000;

export type RefreshDecision = { ok: true } | { ok: false; waitMs: number; limit: "lead" | "person" };

/** Whole seconds to wait, rounded up, at least 1. */
export function waitSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** "Check again in 18 s": the button's label while it waits. */
export function refreshWaitText(seconds: number): string {
  return `Check again in ${Math.max(1, Math.ceil(seconds))} s`;
}

/** Why a check was refused, one sentence. */
export function refreshRefusalReason(limit: "lead" | "person"): string {
  return limit === "lead"
    ? `Instantly was checked for this lead less than ${REFRESH_LEAD_COOLDOWN_MS / 1000} seconds ago.`
    : `You've checked Instantly ${REFRESH_PER_MINUTE} times in the last minute, and Instantly only allows so many reads.`;
}

/** The whole refusal: "Instantly was checked … ago. Check again in 18 s." */
export function refreshRefusalMessage(limit: "lead" | "person", seconds: number): string {
  return `${refreshRefusalReason(limit)} ${refreshWaitText(seconds)}.`;
}

/**
 * Both limits, kept in memory. `take` either records the check and says yes,
 * or records nothing and says how long until both limits would allow it.
 */
export class RefreshLimiter {
  private readonly lastByLead = new Map<string, number>();
  private readonly byPerson = new Map<string, number[]>();

  constructor(
    private readonly leadCooldownMs = REFRESH_LEAD_COOLDOWN_MS,
    private readonly perWindow = REFRESH_PER_MINUTE,
    private readonly windowMs = REFRESH_WINDOW_MS,
  ) {}

  take(personId: string, leadId: string, now: number): RefreshDecision {
    this.prune(now);
    const key = `${personId}\u0000${leadId}`;
    const last = this.lastByLead.get(key);
    // Clamped, so a clock that steps back never asks for more than the cooldown.
    const leadWait = last === undefined ? 0 : Math.min(this.leadCooldownMs, last + this.leadCooldownMs - now);
    const recent = (this.byPerson.get(personId) ?? []).filter((t) => now - t < this.windowMs && t <= now);
    const personWait =
      recent.length >= this.perWindow ? Math.min(this.windowMs, recent[recent.length - this.perWindow] + this.windowMs - now) : 0;
    if (leadWait > 0 || personWait > 0) {
      return { ok: false, waitMs: Math.max(leadWait, personWait), limit: leadWait >= personWait ? "lead" : "person" };
    }
    recent.push(now);
    this.byPerson.set(personId, recent);
    this.lastByLead.set(key, now);
    return { ok: true };
  }

  reset(): void {
    this.lastByLead.clear();
    this.byPerson.clear();
  }

  /** Forgets what can no longer refuse anything, once the maps grow. */
  private prune(now: number): void {
    if (this.lastByLead.size > 5_000) {
      for (const [k, at] of this.lastByLead) if (now - at >= this.leadCooldownMs) this.lastByLead.delete(k);
    }
    if (this.byPerson.size > 5_000) {
      for (const [k, times] of this.byPerson) if (!times.some((t) => now - t < this.windowMs)) this.byPerson.delete(k);
    }
  }
}
