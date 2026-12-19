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
 * text, email or export a lead to JustCall (done rules 2 and 5). Nothing in
 * phase 1 contacts leads; the class is here so later units use the same one.
 */
export class DoNotCallError extends Error {
  constructor(message = "This lead is do-not-call. The CRM won't call, text, email or export it.") {
    super(message);
    this.name = "DoNotCallError";
  }
}

/** Errors whose message is safe and useful to show to the person. */
export function isExpectedError(error: unknown): error is Error {
  return (
    error instanceof ForbiddenError ||
    error instanceof NotFoundError ||
    error instanceof InvalidInputError ||
    error instanceof ConflictError ||
    error instanceof DoNotCallError
  );
}
