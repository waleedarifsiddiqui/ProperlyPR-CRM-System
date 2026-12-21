/**
 * Errors thrown by server functions. Server Actions turn the expected ones
 * into `{ ok: false, error }` results that the UI shows (and rolls back on).
 */

/** The user is signed in and approved but may not do this. */
export class ForbiddenError extends Error {
  constructor(message = "Only admins can do this.") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** No such record, or not one this user can see (the two are not told apart). */
export class NotFoundError extends Error {
  constructor(message = "That lead no longer exists or isn't yours to see.") {
    super(message);
    this.name = "NotFoundError";
  }
}

/** The request itself is malformed (unknown status, empty note, bad id). */
export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
  }
}

/**
 * Someone else got there first: the thing was already done (unit 2.2: a call
 * Review item that was already sorted out). Nothing was changed.
 */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/**
 * Refused because the lead is do-not-call. Thrown by anything that would call,
 * text, email or export a lead to JustCall (done rules 2 and 5), through
 * `assertOutreachAllowed` (src/server/outreach.ts, unit 2.3c).
 */
export class DoNotCallError extends Error {
  constructor(message = "This lead is do-not-call. The CRM won't call, text, email or export it.") {
    super(message);
    this.name = "DoNotCallError";
  }
}

/**
 * Refused because outreach to the lead is paused (unit 2.3c): its phone is
 * also a do-not-call lead's number and the Review item about it is still
 * open. A kind of DoNotCallError, so code that catches that catches this too.
 */
export class OutreachPausedError extends DoNotCallError {
  constructor(
    message = "Outreach to this lead is paused: its phone matches a do-not-call lead. Resolve the item on Review first.",
  ) {
    super(message);
    this.name = "OutreachPausedError";
  }
}

/**
 * Refused because the lead may not be emailed (unit 2.7): it is marked do not
 * email (it unsubscribed or replied "stop" through Instantly), or its "Email
 * allowed" is No. Thrown by `assertEmailAllowed` (src/server/outreach.ts) for
 * every email channel; calls are not affected. Not a DoNotCallError: the lead
 * may still be called.
 */
export class DoNotEmailError extends Error {
  constructor(message = "This lead is marked do not email. The CRM won't email it or add it to a campaign.") {
    super(message);
    this.name = "DoNotEmailError";
  }
}

/**
 * Refused because the lead's address unsubscribed (unit 2.8): another lead
 * with the same address, in Trash or not, is marked do not email, or the
 * address unsubscribed through Instantly when no lead had it. Thrown by
 * `assertAddressNotUnsubscribed` (src/server/outreach.ts). A kind of
 * DoNotEmailError.
 */
export class AddressUnsubscribedError extends DoNotEmailError {
  constructor(
    message = "This address unsubscribed: another lead with the same email is marked do not email. The CRM won't email it or add it to a campaign.",
  ) {
    super(message);
    this.name = "AddressUnsubscribedError";
  }
}

/**
 * An integration this server would need isn't set up (unit 2.4: Export to
 * JustCall without `JUSTCALL_API_KEY` / `JUSTCALL_API_SECRET`). The message
 * names what is missing, never a value.
 */
export class NotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

/**
 * Refused because the person did this too often just now (unit 2.13: "Check
 * Instantly"'s cooldown). Nothing was done. `reason` says why in one
 * sentence; `retryAfterSeconds` is how long until it would be allowed; the
 * message is both ("… Check again in 18 s.").
 */
export class RateLimitedError extends Error {
  readonly reason: string;
  readonly retryAfterSeconds: number;
  constructor(reason: string, retryAfterSeconds: number, message: string) {
    super(message);
    this.name = "RateLimitedError";
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Errors whose message is safe and useful to show to the person. */
export function isExpectedError(error: unknown): error is Error {
  return (
    error instanceof ForbiddenError ||
    error instanceof NotFoundError ||
    error instanceof InvalidInputError ||
    error instanceof ConflictError ||
    error instanceof DoNotCallError ||
    error instanceof DoNotEmailError ||
    error instanceof NotConfiguredError ||
    error instanceof RateLimitedError
  );
}
