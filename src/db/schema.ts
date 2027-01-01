import { sql } from "drizzle-orm";
import { SHARED_SENDER_EMAIL } from "../lib/shared-sender";
import { LEAD_STATUSES, type LeadStatus } from "../lib/status-values";
import type { GoalMetric, GoalScope } from "../lib/goal-values";
import type { ContestResult } from "../lib/contest-values";
import type { LeadSource } from "../lib/lead-source";
import type { WorkflowAction, WorkflowActionDone, WorkflowConditions, WorkflowTriggerKind } from "../lib/workflow-rule-types";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/**
 * Drizzle schema. The same schema and the same generated SQL in `drizzle/`
 * run on Postgres (production) and PGlite (development and tests).
 *
 * Conventions (see docs/architecture.md):
 * - every table has a uuid `id`, `createdAt` and `updatedAt`
 * - all timestamps are `timestamptz` and stored in UTC
 * - organizations and leads add `deletedAt` for soft delete
 */

/** `createdAt` / `updatedAt` columns shared by every table. */
export const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/** Only ProperlyPR Google Workspace accounts may hold a user row. */
export const ALLOWED_EMAIL_DOMAIN = "properlypr.com";

export const userRole = pgEnum("user_role", ["admin", "rep"]);
export const userStatus = pgEnum("user_status", [
  "pending",
  "approved",
  "disabled",
]);

/**
 * Call-outcome statuses (see "Organizations and leads" below). Defined before
 * `users` because a person's board pins are a list of them (unit 1.2c).
 */
export const leadStatus = pgEnum("lead_status", LEAD_STATUSES);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Stored lowercase; must be an @properlypr.com address. */
    email: text("email").notNull().unique(),
    name: text("name"),
    image: text("image"),
    role: userRole("role").notNull().default("rep"),
    status: userStatus("status").notNull().default("pending"),
    approvedBy: uuid("approved_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    /** Set on every accepted sign-in (src/server/users.ts). Null until the first one. */
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
    /**
     * Permission an admin grants a rep: use the Assign-rep actions in the
     * workspace (on the leads the rep can see). Admins can always assign.
     */
    canAssignReps: boolean("can_assign_reps").notNull().default(false),
    /** Why an admin rejected or disabled this person; cleared when re-enabled. */
    disabledReason: text("disabled_reason"),
    /**
     * Unit 3.1b: when this person last looked at the notification bell's new
     * tasks (the newest assignment they were shown). Tasks someone else gave
     * them after this count as new on the bell. Null: never looked.
     */
    tasksSeenAt: timestamp("tasks_seen_at", { withTimezone: true }),
    /**
     * Unit 3.7a-2 (migration 0029): the person's phone number, 10 US digits,
     * which they save on Settings → Your details. Null until saved. Since unit
     * 5.2 (done rule follow-up.md 9b) no email uses it: emails are signed
     * "ProperlyPR" with the company phone (`company_settings.phone`).
     */
    phone: text("phone"),
    /**
     * Unit 1.2c (migration 0030): the statuses this person pins as full
     * columns on the pipeline board (docs/done/board-layout.md rule 5); the
     * rest are parked in the rail. Null: the defaults (`DEFAULT_PINNED` in
     * src/lib/board-layout.ts), which "Reset to default" goes back to.
     */
    boardPinnedStatuses: leadStatus("board_pinned_statuses").array(),
    /**
     * Unit 3.35 (migration 0070, docs/done/first-run-tours.md rules 3-4):
     * whether the first-run tours start on their own for this person. "Turn
     * off tours" on any step sets it false; the Tours switch on Settings sets
     * it back. On for everyone until they turn it off.
     */
    toursEnabled: boolean("tours_enabled").notNull().default(true),
    /**
     * Unit 3.35: the screens whose tour this person has finished, skipped or
     * closed, as `{ "<screen>": "<ISO time seen>" }` (screen keys from
     * src/lib/tours.ts). Kept on the person's own row, so it follows them to
     * every browser and phone; "Restart tours" empties it.
     */
    toursSeen: jsonb("tours_seen").$type<Record<string, string>>().notNull().default({}),
    ...timestamps,
  },
  (table) => [
    check("users_phone_digits", sql`${table.phone} IS NULL OR ${table.phone} ~ '^[0-9]{10}$'`),
    // Do not call is never on the board (board-layout.md rule 2), so it can't be pinned.
    check(
      "users_board_pins_no_dnc",
      sql`${table.boardPinnedStatuses} IS NULL OR NOT ('do_not_call' = ANY(${table.boardPinnedStatuses}))`,
    ),
    // Defence in depth for done rule 1: even if application code had a bug,
    // the database refuses a user whose email is not lowercase @properlypr.com.
    check(
      "users_email_properlypr",
      sql`${table.email} = lower(${table.email}) AND ${table.email} LIKE ${sql.raw(`'%@${ALLOWED_EMAIL_DOMAIN}'`)}`,
    ),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

/**
 * Unit 3.31 (migration 0045; done rules docs/done/user-emails.md): a person's
 * extra sign-in emails. `users.email` stays the primary address (shown in the
 * UI); each row here is one more @properlypr.com Google account that signs in
 * as the same user. An admin adds and removes them on Settings → Users.
 *
 * An address belongs to one person across the whole CRM: `email` is unique
 * here, and two triggers from migration 0045 refuse an extra email that is
 * some user's primary address and a user whose primary address is someone's
 * extra email (Postgres error 23505, like a unique index). Look a person up
 * by any of their addresses with `findUserByAnyEmail` (src/server/users.ts).
 * Deleting the person deletes their extra emails.
 */
export const userEmails = pgTable(
  "user_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    /** Stored lowercase; must be an @properlypr.com address, like `users.email`. */
    email: text("email").notNull().unique(),
    /** The admin who added it (null for the seed, or once that admin is removed). */
    addedById: uuid("added_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    index("user_emails_user_idx").on(table.userId),
    // Done rule 1 in the database as well, the same CHECK as `users_email_properlypr`.
    check(
      "user_emails_email_properlypr",
      sql`${table.email} = lower(${table.email}) AND ${table.email} LIKE ${sql.raw(`'%@${ALLOWED_EMAIL_DOMAIN}'`)}`,
    ),
  ],
);

export type UserEmail = typeof userEmails.$inferSelect;

/** What an admin did to a user account (the Users page history). */
export const userEventAction = pgEnum("user_event_action", [
  "added",
  "approved",
  "rejected",
  "role_changed",
  "permission_changed",
  "disabled",
  "enabled",
  "removed",
  // Unit 3.31: extra sign-in emails, and merging one account into another.
  "email_added",
  "email_removed",
  "merged",
  // Unit 6.4: an admin made or downloaded a full export (the subject is that admin).
  "data_export",
]);

/**
 * Audit trail of user management (unit 1.3). One row per change, written in
 * the same transaction as the change. The subject's email is copied so the
 * history still reads correctly after the user row is removed.
 */
export const userEvents = pgTable(
  "user_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The admin who made the change. */
    actorId: uuid("actor_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    /** The account that changed; null once that account is removed. */
    subjectId: uuid("subject_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    subjectEmail: text("subject_email").notNull(),
    action: userEventAction("action").notNull(),
    /** e.g. { role: "admin" }, { from: "rep", to: "admin" }, { reason: "..." }. */
    details: jsonb("details").$type<Record<string, unknown>>(),
    ...timestamps,
  },
  (table) => [
    index("user_events_created_idx").on(table.createdAt),
    index("user_events_subject_idx").on(table.subjectId),
  ],
);

export type UserEvent = typeof userEvents.$inferSelect;

// --- Organizations and leads (docs/architecture.md, "Data model") ----------

/**
 * Call-outcome statuses from docs/decisions.md ("Statuses"), defined in
 * src/lib/status-values.ts. The labels shown to people live in
 * src/lib/statuses.ts.
 */
export { LEAD_STATUSES, type LeadStatus };

export const emailAllowed = pgEnum("email_allowed", ["yes", "no", "unknown"]);
/**
 * Where a timeline entry came from. `n8n` (unit 2.5, migration `0014`): an N8N
 * workflow's push to `POST /api/n8n/push`; the row has no `changedById` and
 * carries "N8N (workflow name)" in `actorLabel`.
 */
export const historySource = pgEnum("history_source", [
  "manual",
  "justcall",
  "import",
  "n8n",
  "instantly",
  // Unit 2.12 (migration `0020`): the CRM itself, acting on its own after a change ("CRM (automatic)"),
  // e.g. taking a do-not-call lead out of JustCall and its Instantly campaigns.
  "crm",
  // Unit 5.4 (migration `0027`): an email that arrived in the shared mailbox (hunza.k@properlypr.com) and
  // was read into the lead's timeline by the inbox poll; `actorLabel` is the sender's name or address.
  "mailbox",
  // Unit 5.6 (migration `0038`): a change to a meeting made in the rep's Google Calendar and read back by the
  // meetings job (moved, cancelled); `actorLabel` is "Google Calendar".
  "calendar",
  // Unit 3.3 (migration `0046`): the lead assignment rules gave an unassigned lead a rep (round-robin);
  // `actorLabel` is "The assignment rules" and the row has no `changedById`.
  "rules",
]);
/**
 * What a timeline entry records: a status change, a note, a change of rep, an
 * edit of the organization's or contact's details (unit 1.5), moving the
 * organization to Trash and restoring it, and an admin clearing do-not-call
 * (unit 1.7).
 */
export const historyKind = pgEnum("history_kind", [
  "status_change",
  "note",
  "assignment",
  "edit",
  "trashed",
  "restored",
  "dnc_cleared",
  // Unit 2.4 (migration `0012`): someone sent the lead to JustCall as a contact.
  "justcall_export",
  // Unit 2.6 (migration `0013`): someone started a call to the lead from the CRM through JustCall.
  "justcall_call",
  // Unit 2.7 (migration `0015`): an Instantly.ai email event (sent, opened, clicked, replied, ...)
  // that didn't change the status; one that did is a `status_change` with `source: "instantly"`.
  "instantly_event",
  // Unit 2.7 (migration `0015`): an admin cleared the lead's do-not-email mark, with a reason.
  "dne_cleared",
  // Unit 2.8 (migration `0016`): someone added the lead to an Instantly campaign from the CRM.
  // The note's first line says which campaign ("Added to Instantly campaign “Spring outreach”").
  "instantly_campaign_add",
  // Unit 2.10 (migration `0017`): someone sent an email to the lead from the CRM through their own
  // Google Workspace mailbox (Gmail API). The note's first line is the subject; `lead_emails` has the rest.
  "email_sent",
  // Unit 2.9 (migration `0018`): someone answered a reply to an Instantly campaign from the CRM, through
  // Instantly's reply API and the campaign's own mailbox. The note's first line is the subject, the
  // second "From <mailbox> to <address>"; `lead_email_messages` has the message.
  "instantly_reply_sent",
  // Unit 2.12 (migration `0020`): the CRM took the lead out of JustCall or out of an Instantly campaign
  // because it became do not call, paused, trashed (or, for Instantly, do not email or Email allowed = No).
  // The note says which and why ("Removed from JustCall: marked do not call.").
  "outreach_removed",
  // Unit 3.1a (migration `0022`): a task on the lead was added, completed, edited (or reopened) or deleted
  // by a person. The note's first line names the task ("Call back (due Dec 24, 2026 at 11:00 AM ET)"; rows written before unit 3.15 say PKT).
  "task_created",
  "task_completed",
  "task_edited",
  "task_deleted",
  // Unit 3.1a (migration `0022`): the lead became do not call, so its open outreach tasks were cancelled
  // (one row for all of them: "Cancelled 2 open tasks: the lead is do not call").
  "task_cancelled",
  // Unit 2.16 (migration `0026`): someone added the lead to a JustCall Sales Dialer campaign from the CRM.
  // The note's first line names the campaign ("Added to Sales Dialer campaign “Spring calls”").
  "dialer_campaign_added",
  // Unit 2.16 (migration `0026`): the CRM took the lead out of a Sales Dialer campaign because it became
  // do not call, paused or trashed; by "CRM (automatic)" ("Removed from Sales Dialer campaign “X”: …").
  "dialer_campaign_removed",
  // Unit 5.4 (migration `0027`): an email from the lead (or someone in a thread the CRM started) arrived in
  // the shared mailbox. The note's first line is the subject, the second "From <name> <address>";
  // `received_emails` has the text. Status, rep, do not call and do not email never change with it.
  "email_received",
  // Unit 3.7a-1 (migration `0028`; done rules follow-up.md 1, 3, 6): the follow-up system's own rows, by
  // "CRM (automatic)" (`source` `crm`). `track_started`: a track began, with its first step; `track_step`:
  // a step was done and the next one is due; `track_ended`: a track finished (moving the lead to Nurture
  // or Closed for now: `fromStatus` → `toStatus`), was stopped (a yes, do not call, Trash, Closed for now,
  // Missed meeting, its step deleted) or replaced by another track. The note's first line says what.
  "track_started",
  "track_step",
  "track_ended",
  // Unit 5.6 (migration `0038`; done rules meetings.md 3 and 4): a meeting changed without a status change:
  // moved or cancelled in Google Calendar (`source` `calendar`), cancelled in the CRM keeping the status, an
  // outcome logged (held, no-show, rescheduled), or a cancellation answered. The note's first line says what.
  // Booking and rescheduling from the CRM are status changes to Meeting booked (with the meeting time).
  "meeting",
  // Unit 3.6 (migration `0050`; done rules files.md 4 and 5): a person added a file to the lead or removed one.
  // The note is the file's display name ("proposal.pdf"); `lead_files` has the rest.
  "file_added",
  "file_removed",
  // Unit 6.1 (migration `0061`; done rules platform.md 1-3): a workflow rule acted on the lead after a change
  // (notified someone, created a task, added or removed a tag), by "Workflow rules" (`source` `crm`). The note
  // names the rule and the action ("Rule “Hot leads” added tag Hot."). It never changes status, rep or do not call.
  "workflow_rule",
]);
/**
 * Why a record is on Review. Unit 2.3c (migration `0010`) adds
 * `possible_duplicate` (an organization added by hand with the same EIN, or
 * the same name and domain, as one already in the CRM) and `dnc_phone` (a
 * lead whose phone is also the number of a do-not-call lead: while that item
 * is open, outreach to the lead is refused, src/server/outreach.ts).
 * Unit 3.4a reuses `possible_duplicate` for duplicate detection's items, one per
 * pair of organizations (`review_items.pair_low_id`/`pair_high_id`).
 */
export const reviewReason = pgEnum("review_reason", [
  "rep_not_matched",
  "duplicate_phone",
  "missing_phone",
  "csv_row_invalid",
  "wrong_number",
  "unmatched_call",
  "multi_match_call",
  "possible_duplicate",
  "dnc_phone",
  // Unit 2.7 (migration `0015`): an Instantly event for an address no lead has (no lead; admins only).
  "instantly_unmatched",
  // Unit 2.7 (migration `0015`): Instantly reported a bounce for the lead's address; a person fixes it.
  "email_bounced",
  // Unit 2.11 (migration `0019`): JustCall reported a call with a lead that is do not call (dialled by
  // hand in JustCall, or an incoming call). One per lead per call; admins only see and resolve it.
  "dnc_call",
  // Unit 2.12 (migration `0020`): the CRM couldn't take a lead out of JustCall or an Instantly campaign
  // after its retries (`outreach_removals`); admins only, shown even when the lead is in Trash.
  "removal_failed",
  // Unit 5.4 (migration `0027`): an email in the shared mailbox from an address on no lead, or on several,
  // outside a thread the CRM started (no lead; admins only). Attaching it links its thread to a lead.
  "email_unmatched",
  // Unit 5.4 (migration `0027`): an email the inbox poll failed to store on three runs, set aside so the poll
  // goes on reading (`mailbox_failures`); names the message so an admin can deal with it in Gmail. No lead; admins only.
  "email_set_aside",
]);

/**
 * `deletedAt` for soft delete; nothing is hard-deleted from the UI. Unit 1.7
 * adds who moved it to Trash: a rep may restore only what they deleted.
 */
const softDelete = {
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  deletedById: uuid("deleted_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
};

// --- N8N (unit 2.5; docs/architecture.md, "N8N endpoint") -------------------

/**
 * One key per N8N workflow, created and revoked by an admin (Settings → N8N).
 * Only a SHA-256 hash of the key is stored; the key itself is shown once, when
 * it is created. `keyPrefix` (the first characters) lets admins tell keys
 * apart. A revoked key is kept, so its pushes in the log still name it.
 */
export const n8nKeys = pgTable(
  "n8n_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workflowName: text("workflow_name").notNull(),
    /** SHA-256 of the whole key, hex. */
    keyHash: text("key_hash").notNull().unique(),
    /** The first characters of the key ("n8n_AbCdEf"), for display. */
    keyPrefix: text("key_prefix").notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: uuid("revoked_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("n8n_keys_created_idx").on(table.createdAt)],
);

/**
 * Every request to `POST /api/n8n/push`, refused ones included (a request
 * with an unknown key has no `keyId`). `workflowName` is copied from the key,
 * so the log reads on its own. A processed push's row is written in the same
 * transaction as its work and keeps the answer (`response`), so a repeat with
 * the same `idempotencyKey` under the same key within 24 hours gets the first
 * answer without writing again.
 */
export const n8nPushLog = pgTable(
  "n8n_push_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    keyId: uuid("key_id").references((): AnyPgColumn => n8nKeys.id, { onDelete: "set null" }),
    workflowName: text("workflow_name"),
    /** `note`, `signal`, `organization`, `fill`, or what the body said (null when unreadable). */
    kind: text("kind"),
    /** `processed`, `refused` or `error`. */
    outcome: text("outcome").notNull(),
    httpStatus: integer("http_status").notNull(),
    /** What happened, in words. */
    detail: text("detail"),
    bodyBytes: integer("body_bytes"),
    idempotencyKey: text("idempotency_key"),
    organizationId: uuid("organization_id").references((): AnyPgColumn => organizations.id, { onDelete: "set null" }),
    /** The JSON answer of a processed push, replayed for a repeated idempotency key. */
    response: jsonb("response").$type<Record<string, unknown>>(),
    /** The caller's address as the proxy reported it (x-forwarded-for), for refused attempts. */
    ip: text("ip"),
    ...timestamps,
  },
  (table) => [
    index("n8n_push_log_created_idx").on(table.createdAt),
    index("n8n_push_log_idempotency_idx").on(table.keyId, table.idempotencyKey),
    check("n8n_push_log_outcome_known", sql`${table.outcome} IN ('processed', 'refused', 'error')`),
  ],
);

export const importBatches = pgTable("import_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  fileName: text("file_name").notNull(),
  uploadedById: uuid("uploaded_by_id").references(() => users.id, { onDelete: "set null" }),
  /**
   * Unit 2.5 (migration `0014`): set when the "import" was an N8N push of a
   * new organization (one row, `fileName` "N8N: workflow name"), not a file
   * someone uploaded. Such batches are left out of the batch filter's list.
   */
  n8nKeyId: uuid("n8n_key_id").references((): AnyPgColumn => n8nKeys.id, { onDelete: "set null" }),
  rowCount: integer("row_count").notNull().default(0),
  importedCount: integer("imported_count").notNull().default(0),
  reviewCount: integer("review_count").notNull().default(0),
  /**
   * Existing leads this import gave a rep (it only ever assigns leads nobody
   * had), stored so another server instance can rebuild the `leads.imported`
   * live event from the batch id alone: a Postgres NOTIFY payload is capped at
   * 8000 bytes, too small for a large import's list (unit 1.10, migration
   * `0006`). Empty for imports made before it existed.
   */
  reassigned: jsonb("reassigned")
    .$type<{ leadId: string; assignedRepId: string | null; previousAssignedRepId: string | null }[]>()
    .notNull()
    .default([]),
  ...timestamps,
});

// --- Duplicate detection keys (unit 3.4a) ------------------------------------------

const ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz";

/**
 * Unit 3.4a: the SQL twin of `organizationNameKey` (src/lib/duplicates.ts),
 * which the `organizations_name_key_idx` expression index is built on. It must
 * give exactly the JavaScript key's text (or null) for every name: dots and
 * apostrophes dropped, runs of anything but ASCII letters and digits made one
 * space, ASCII lower-cased, trimmed, trailing company suffixes removed.
 * Only immutable functions, so it can be indexed.
 */
export function organizationNameKeySql(column: AnyPgColumn) {
  return sql`nullif(regexp_replace(btrim(translate(regexp_replace(regexp_replace(${column}, '[''’.]', '', 'g'), '[^A-Za-z0-9]+', ' ', 'g'), '${sql.raw(ASCII_UPPER)}', '${sql.raw(ASCII_LOWER)}')), '( (llc|inc|corp|corporation|co|company|ltd|limited))+$', ''), '')`;
}

/**
 * Unit 3.4a: the SQL twin of `websiteDomainKey` (src/lib/duplicates.ts), for
 * the `organizations_domain_key_idx` and `organizations_website_key_idx`
 * expression indexes: spaces trimmed, ASCII lower-cased, then the scheme,
 * path/query/fragment, port and a leading "www." dropped.
 */
export function websiteDomainKeySql(column: AnyPgColumn) {
  return sql`nullif(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(btrim(${column}), '${sql.raw(ASCII_UPPER)}', '${sql.raw(ASCII_LOWER)}'), '^[a-z][a-z0-9+.-]*://', ''), '[/?#].*$', ''), ':[0-9]*$', ''), '^www[.]', ''), '')`;
}

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** General category for any kind of business (nonprofit, plumber, ...). */
    industry: text("industry"),
    /** Nonprofit-only fields are optional. */
    ein: text("ein"),
    website: text("website"),
    domain: text("domain"),
    mailingAddress: text("mailing_address"),
    /** IRS focus-area code, e.g. B82Z. */
    focusArea: text("focus_area"),
    mission: text("mission"),
    reportedRevenueUsd: bigint("reported_revenue_usd", { mode: "number" }),
    /** YYYY-MM. */
    taxPeriod: text("tax_period"),
    researchNotes: text("research_notes"),
    researchSource: text("research_source"),
    assignedRepId: uuid("assigned_rep_id").references(() => users.id, { onDelete: "set null" }),
    importBatchId: uuid("import_batch_id").references(() => importBatches.id, {
      onDelete: "set null",
    }),
    ...timestamps,
    ...softDelete,
  },
  (table) => [
    index("organizations_name_idx").on(table.name),
    index("organizations_assigned_rep_idx").on(table.assignedRepId),
    // CSV import (unit 1.4): the batch filter and the duplicate checks.
    index("organizations_import_batch_idx").on(table.importBatchId),
    index("organizations_ein_idx").on(table.ein),
    // Unit 3.4a (migration `0049`): duplicate detection looks a saved organization's keys up
    // among the organizations outside Trash (src/server/duplicates.ts).
    index("organizations_name_key_idx").on(organizationNameKeySql(table.name)).where(sql`${table.deletedAt} IS NULL`),
    index("organizations_domain_key_idx").on(websiteDomainKeySql(table.domain)).where(sql`${table.deletedAt} IS NULL`),
    index("organizations_website_key_idx").on(websiteDomainKeySql(table.website)).where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const leads = pgTable(
  "leads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** One lead per organization today; the FK is on the lead so that can grow. */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    personName: text("person_name"),
    contactRole: text("contact_role"),
    /** Ten US digits, or null when unknown (src/lib/phone.ts normalises). */
    phone: text("phone"),
    workingEmail: text("working_email"),
    publishedEmailCandidate: text("published_email_candidate"),
    emailAllowed: emailAllowed("email_allowed").notNull().default("unknown"),
    permissionEvidence: text("permission_evidence"),
    workTab: text("work_tab"),
    /**
     * The Status column of the CSV row this lead was imported from, kept for
     * reference only ("Contact review", "Cold calls", ...). An imported lead's
     * `status` is always New (docs/decisions.md); null for leads not imported.
     */
    importedStatus: text("imported_status"),
    status: leadStatus("status").notNull().default("new"),
    nextStep: text("next_step"),
    /** A calendar date (YYYY-MM-DD), not an instant. */
    dueDate: date("due_date", { mode: "string" }),
    /** The agreed call-back or meeting time; shown in US Eastern. */
    agreedTime: timestamp("agreed_time", { withTimezone: true }),
    /**
     * Set whenever the status becomes "Do not call" and never cleared by the
     * app, even if the status changes afterwards (docs/architecture.md).
     */
    doNotCall: boolean("do_not_call").notNull().default(false),
    /** Denormalised copy of the organization's rep, for fast filtering. */
    assignedRepId: uuid("assigned_rep_id").references(() => users.id, { onDelete: "set null" }),
    /** Goes up by one on every change; live updates use it to ignore stale events. */
    version: integer("version").notNull().default(1),
    /**
     * Export to JustCall (unit 2.4, migration `0012`): the id of the JustCall
     * contact this lead was last sent to (JustCall's number, as text), when and
     * by whom. A re-export updates that contact instead of adding another.
     * Null until the lead is first exported.
     */
    justcallContactId: text("justcall_contact_id"),
    justcallExportedAt: timestamp("justcall_exported_at", { withTimezone: true }),
    justcallExportedById: uuid("justcall_exported_by_id").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    /**
     * Do not email (unit 2.7, migration `0015`; done rule instantly.md 4): set
     * at once when Instantly reports an unsubscribe or a "stop" reply. Sticky
     * like `doNotCall`: nothing turns it off except an admin's "Clear do not
     * email" (src/server/do-not-email.ts). Blocks every email channel
     * (`assertEmailAllowed`, src/server/outreach.ts), not calls.
     * - `doNotEmailReason`: why, as shown ("unsubscribed", "replied “stop”").
     * - `doNotEmailAt`: when it was set.
     * - `doNotEmailById`: the person who set it; null when Instantly did.
     */
    doNotEmail: boolean("do_not_email").notNull().default(false),
    doNotEmailReason: text("do_not_email_reason"),
    doNotEmailAt: timestamp("do_not_email_at", { withTimezone: true }),
    doNotEmailById: uuid("do_not_email_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    /**
     * Deal (unit 4.1, migration `0053`; done rule reporting.md 1): the deal's
     * value in US cents (0 to $100,000,000) and its expected close date (a
     * calendar date). Null until someone enters them on the record. The
     * probability is not stored per lead: it is the status's % from
     * `status_probabilities`, read at display time (src/lib/deal.ts).
     */
    dealValueCents: bigint("deal_value_cents", { mode: "number" }),
    expectedCloseDate: date("expected_close_date", { mode: "string" }),
    /**
     * Unit 3.10 (migration `0066`; done rule several-contacts.md 6): the
     * contact who asked not to be called, picked (optionally) when the lead
     * was marked do not call. Do not call stays on the lead and blocks every
     * contact; this only records who asked. Cleared with the flag.
     */
    doNotCallContactId: uuid("do_not_call_contact_id").references((): AnyPgColumn => leadContacts.id, {
      onDelete: "set null",
    }),
    /**
     * Lead source (unit 4.3b, migration `0067`; done rules lead-source.md 1-4):
     * where the lead came from, one of `LEAD_SOURCES` (src/lib/lead-source.ts;
     * text with a CHECK, not an enum). Every insert path sets it explicitly
     * through `insertLeads` (src/db/lead-insert.ts); the default only
     * placed the rows that existed when the column was added, before the
     * backfill sorted them out. Only an admin corrects it afterwards.
     * - `sourceDetail`: the file, campaign or workflow name, "referred by",
     *   or "from call"; null when there is nothing to add.
     * - `sourceSetById`: the person who set it (the importer, the person who
     *   added it, the admin who corrected it); null for N8N and the backfill.
     */
    source: text("source").$type<LeadSource>().notNull().default("unknown"),
    sourceDetail: text("source_detail"),
    sourceSetById: uuid("source_set_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
    ...softDelete,
  },
  (table) => [
    // Unit 4.3b: the Source filter and Sales Analytics' conversion by source.
    index("leads_source_idx").on(table.source),
    check(
      "leads_source_known",
      sql`${table.source} IN ('csv', 'n8n', 'campaign_import', 'hand_add', 'referral', 'api', 'unknown')`,
    ),
    index("leads_organization_idx").on(table.organizationId),
    index("leads_assigned_rep_idx").on(table.assignedRepId),
    index("leads_status_idx").on(table.status),
    index("leads_due_date_idx").on(table.dueDate),
    // Shared-phone checks on import (and JustCall's phone matching later).
    index("leads_phone_idx").on(table.phone),
    // Instantly's events are matched by email, ignoring case and spaces (unit 2.7).
    index("leads_working_email_match_idx").on(sql`lower(btrim(${table.workingEmail}))`),
    index("leads_published_email_match_idx").on(sql`lower(btrim(${table.publishedEmailCandidate}))`),
    check("leads_phone_ten_digits", sql`${table.phone} IS NULL OR ${table.phone} ~ '^[0-9]{10}$'`),
    // A lead whose status is "Do not call" always carries the flag.
    check(
      "leads_do_not_call_flag",
      sql`${table.status} <> 'do_not_call' OR ${table.doNotCall}`,
    ),
    // Unit 4.1: a deal value is never negative and at most $100,000,000 (src/lib/deal.ts, DEAL_VALUE_MAX_CENTS).
    check(
      "leads_deal_value_range",
      sql`${table.dealValueCents} IS NULL OR ${table.dealValueCents} BETWEEN 0 AND 10000000000`,
    ),
  ],
);

/**
 * Unit 3.10 (migration `0066`; done rules several-contacts.md 1-6): the
 * people at an organization the CRM talks to, per lead: name, role, phone,
 * email and notes. Exactly one contact per lead may be the primary
 * (`lead_contacts_one_primary`); the lead's own `personName`, `contactRole`,
 * `phone` and `workingEmail` mirror the primary (src/server/lead-contacts.ts),
 * so every reader of those columns keeps working. A lead with no person at
 * all has no contact until one is added. Matching (calls, emails, search,
 * duplicates) and the do-not-call checks read every contact's phone and email.
 */
export const leadContacts = pgTable(
  "lead_contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    name: text("name"),
    /** `owner`, `office_manager`, `decision_maker` or `other` (CONTACT_ROLES, src/lib/contacts.ts). */
    role: text("role").notNull().default("other"),
    /** Ten US digits, or null (src/lib/phone.ts normalises), like `leads.phone`. */
    phone: text("phone"),
    email: text("email"),
    notes: text("notes"),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    index("lead_contacts_lead_idx").on(table.leadId),
    index("lead_contacts_phone_idx").on(table.phone),
    index("lead_contacts_email_idx").on(sql`lower(btrim(${table.email}))`),
    uniqueIndex("lead_contacts_one_primary").on(table.leadId).where(sql`${table.isPrimary}`),
    check("lead_contacts_phone_ten_digits", sql`${table.phone} IS NULL OR ${table.phone} ~ '^[0-9]{10}$'`),
    check(
      "lead_contacts_role_known",
      sql`${table.role} IN ('owner', 'office_manager', 'decision_maker', 'other')`,
    ),
  ],
);

export const leadStatusHistory = pgTable(
  "lead_status_history",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    kind: historyKind("kind").notNull().default("status_change"),
    /** Null for the first status a lead was given. */
    fromStatus: leadStatus("from_status"),
    toStatus: leadStatus("to_status").notNull(),
    /** Null for changes made by the system or JustCall. */
    changedById: uuid("changed_by_id").references(() => users.id, { onDelete: "set null" }),
    source: historySource("source").notNull().default("manual"),
    note: text("note"),
    /**
     * True on the entry that turned the lead's do-not-call flag on (unit 1.7):
     * the Do Not Call section reads when, by whom and why from it.
     */
    marksDoNotCall: boolean("marks_do_not_call").notNull().default(false),
    /**
     * Unit 2.5 (migration `0014`): the author's name when the author isn't a
     * user, "N8N (Prospect research)" for an N8N workflow's push. Null for
     * everything else (people have `changedById`; JustCall and imports are
     * named by `source`).
     */
    actorLabel: text("actor_label"),
    /**
     * Unit 3.7e (migration `0039`, done rule follow-up.md 1a): true on a
     * `status_change` row whose change logged a call outcome for the
     * follow-up: a person's status change, note or not (not the toast's Undo),
     * or a JustCall disposition (`applyLeadChangeInTx`'s `outcome`). The
     * Nurture page's "Outcome logged" last contact reads it. Rows from before
     * 0039 were backfilled with what logged an outcome then: a person's status
     * change with a note, and JustCall's status changes.
     */
    logsOutcome: boolean("logs_outcome").notNull().default(false),
    /**
     * Run 4, R08-C (migration `0040`): the id the browser gave one click on
     * an outcome button. A second request with the same id for the same lead
     * (a double click, a retried request) writes nothing and starts no
     * follow-up (`applyLeadChangeInTx`, `requestKey`); the unique index
     * below is the last guard. Null on every other row.
     */
    requestKey: uuid("request_key"),
    /**
     * Unit 3.10 (migration `0066`; done rule several-contacts.md 3, 4, 6): the
     * contact the row is about: who a call started from the CRM was to
     * (`justcall_call`), the contact added, edited or made primary, the
     * decision maker named on a Not connected outcome, the contact who asked
     * not to be called. Null on every other row.
     */
    contactId: uuid("contact_id").references((): AnyPgColumn => leadContacts.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    index("lead_status_history_lead_idx").on(table.leadId, table.createdAt),
    index("lead_status_history_created_idx").on(table.createdAt),
    uniqueIndex("lead_status_history_request_key").on(table.leadId, table.requestKey).where(sql`${table.requestKey} IS NOT NULL`),
  ],
);

export const reviewItems = pgTable(
  "review_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "cascade" }),
    reason: reviewReason("reason").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: uuid("resolved_by_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * Unit 3.4a (migration `0049`): a `possible_duplicate` item raised by duplicate
     * detection (src/server/duplicates.ts) is about one unordered pair of
     * organizations, stored as (smaller id, larger id). The item itself sits on the
     * organization whose save raised it (`organizationId`, `leadId`: its first lead),
     * which decides who sees it. Null on every other item, and on 2.3c's older
     * `possible_duplicate` items (which list several matches in `details`).
     */
    pairLowId: uuid("pair_low_id").references((): AnyPgColumn => organizations.id, { onDelete: "cascade" }),
    pairHighId: uuid("pair_high_id").references((): AnyPgColumn => organizations.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    index("review_items_unresolved_idx").on(table.resolvedAt),
    index("review_items_lead_idx").on(table.leadId),
    // Unit 3.4a (rule 3): at most one open item per pair, whatever the number of signals.
    uniqueIndex("review_items_open_pair")
      .on(table.pairLowId, table.pairHighId)
      .where(sql`${table.resolvedAt} IS NULL AND ${table.pairLowId} IS NOT NULL`),
    index("review_items_pair_high_idx").on(table.pairHighId),
    check(
      "review_items_pair_ordered",
      sql`(${table.pairLowId} IS NULL AND ${table.pairHighId} IS NULL) OR (${table.reason} = 'possible_duplicate' AND ${table.pairLowId} < ${table.pairHighId})`,
    ),
  ],
);

/**
 * Unit 3.4a (done rule duplicates.md 3, migration `0049`): pairs of organizations
 * a person resolved as "Not a duplicate", with the signals present then
 * (`DuplicateSignal`, src/lib/duplicates.ts). Duplicate detection raises the pair
 * again only for a signal not in `signals`; a second "Not a duplicate" adds its
 * signals here. One row per unordered pair, (smaller id, larger id).
 */
export const duplicateDismissals = pgTable(
  "duplicate_dismissals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    lowOrganizationId: uuid("low_organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    highOrganizationId: uuid("high_organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    signals: text("signals").array().notNull(),
    /** Who last marked the pair "Not a duplicate", and from which item. */
    dismissedById: uuid("dismissed_by_id").references(() => users.id, { onDelete: "set null" }),
    reviewItemId: uuid("review_item_id").references(() => reviewItems.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("duplicate_dismissals_pair").on(table.lowOrganizationId, table.highOrganizationId),
    index("duplicate_dismissals_high_idx").on(table.highOrganizationId),
    check("duplicate_dismissals_pair_ordered", sql`${table.lowOrganizationId} < ${table.highOrganizationId}`),
    check(
      "duplicate_dismissals_signals_known",
      sql`cardinality(${table.signals}) > 0 AND ${table.signals} <@ ARRAY['email', 'domain', 'name_state', 'name_city', 'ein']::text[]`,
    ),
  ],
);

// --- JustCall (phase 2, unit 2.1; docs/architecture.md, "JustCall") ---------

/** One utterance of JustCall's transcript (`justcall_ai.call_transcription[]`). */
export interface CallTranscriptLine {
  /** JustCall's `speaker_id` (0, 1, ...); which one is the agent isn't documented. */
  speaker: number | null;
  text: string;
  /** Seconds from the start of the call. */
  start: number | null;
  end: number | null;
}

/** The small lists in JustCall's AI report. */
export interface CallAiInsights {
  moments: string[];
  tags: string[];
  actionItems: string[];
}

/**
 * One call JustCall told us about (webhook, src/server/justcall.ts), keyed by
 * JustCall's own call id within its product: JustCall calls (`call.*` events)
 * and Sales Dialer calls (`sd.*` events) are numbered separately, so the key
 * is the pair. Created by whichever event arrives first (JustCall doesn't
 * promise order): "call completed" fills in the call, "call updated" carries
 * the disposition and notes.
 */
export const calls = pgTable(
  "calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** `justcall` or `sales_dialer`: which product's numbering `justcallCallId` is in. */
    source: text("source").notNull(),
    /** JustCall's call id (`data.id`, or `data.call_id` for Sales Dialer), as text. */
    justcallCallId: text("justcall_call_id").notNull(),
    callSid: text("call_sid"),
    /** `incoming` or `outgoing`; null until the call-completed event arrives. */
    direction: text("direction"),
    /** The other party's number as JustCall sent it (e.g. "16095200900"). */
    contactNumberRaw: text("contact_number_raw"),
    /** The same number as ten US digits, like `leads.phone`; null when it isn't a US number. */
    contactPhone: text("contact_phone"),
    /** The ProperlyPR JustCall number (or Sales Dialer number) used. */
    justcallNumber: text("justcall_number"),
    agentEmail: text("agent_email"),
    agentName: text("agent_name"),
    /** The CRM user whose email is the agent's; null for an unknown agent. */
    agentUserId: uuid("agent_user_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * `pending` (the call-completed event hasn't arrived, so there is no
     * number to match yet), `matched` (exactly one lead), `unmatched` or
     * `multiple` (a Review item was created).
     */
    matchStatus: text("match_status").notNull().default("pending"),
    /** The lead the number matched (exactly one, not in Trash). */
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationSeconds: integer("duration_seconds"),
    /** The disposition the agent set in JustCall, as written there. */
    disposition: text("disposition"),
    notes: text("notes"),
    recordingUrl: text("recording_url"),
    /** JustCall's request time of the event that last set disposition or notes (out-of-order guard). */
    dispositionEventAt: timestamp("disposition_event_at", { withTimezone: true }),
    /** The disposition already applied to the lead (so a repeat never applies it twice). */
    handledDisposition: text("handled_disposition"),
    /** The notes already written to the lead's timeline. */
    timelineNotes: text("timeline_notes"),
    /**
     * How a person sorted out a call that matched no lead or several, from
     * Review (unit 2.2): `attached` (Attach to lead), `new_organization` (Add
     * organization from this call; the call is attached to the new lead) or
     * `wrong_number` (no lead touched; `matchStatus` stays as it was). Null for
     * calls the webhook matched by itself and calls nobody has sorted out. Who
     * and when are on the call's Review item (`resolvedById`, `resolvedAt`).
     */
    resolution: text("resolution"),
    /**
     * Unit 2.3b (migration `0011`), from the call-completed event:
     * - `callType`: JustCall's `call_info.type`, lower case ("answered",
     *   "missed", "voicemail", ...); null until that event arrives.
     * - `missed`: an incoming call nobody answered (`isMissedIncomingCall` in
     *   src/lib/calls.ts). One that matches no lead, or several, gets no Review
     *   item; it is listed on Calls under the "Missed" filter (decisions.md,
     *   "Missed inbound calls"). Outgoing calls are never marked missed.
     * - `missedReason`: JustCall's `call_info.missed_call_reason` ("Call
     *   arrived after your working hours"), as sent.
     * Calls stored before 0011 are `missed = false` (no backfill).
     */
    callType: text("call_type"),
    missed: boolean("missed").notNull().default(false),
    missedReason: text("missed_reason"),
    /**
     * JustCall's AI report for the call (unit 2.3, migration `0009`), from the
     * "Call AI report generated" event (`jc.call_ai_generated` /
     * `sd.call_ai_generated`, `data.justcall_ai`). All null until a report
     * arrives; a newer report replaces an older one whole.
     * - `aiSummary`: `call_summary`, the AI notes (summary and action items) as text.
     * - `aiTranscript`: `call_transcription`, one entry per utterance.
     * - `aiSentiment`: `customer_sentiment` ("Positive", ...).
     * - `aiScore`: `call_score`.
     * - `aiInsights`: `call_moments`, `tags` and `action_items`.
     * - `aiReportAt`: the signed request time of the report stored.
     */
    aiSummary: text("ai_summary"),
    aiTranscript: jsonb("ai_transcript").$type<CallTranscriptLine[]>(),
    aiSentiment: text("ai_sentiment"),
    aiScore: integer("ai_score"),
    aiInsights: jsonb("ai_insights").$type<CallAiInsights>(),
    aiReportAt: timestamp("ai_report_at", { withTimezone: true }),
    /** The `data` object of each event type, latest per type, for debugging and the Calls tab. */
    rawPayload: jsonb("raw_payload").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Unit 3.10 (migration `0066`; done rule several-contacts.md 3): the
     * contact of the matched lead whose phone is `contactPhone`, set when the
     * call gets its lead (the webhook's match, an attach from Review or the
     * dock). Null when the lead has no contact with that number.
     */
    contactId: uuid("contact_id").references((): AnyPgColumn => leadContacts.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("calls_source_call_id_idx").on(table.source, table.justcallCallId),
    index("calls_lead_idx").on(table.leadId, table.startedAt),
    index("calls_contact_phone_idx").on(table.contactPhone),
    index("calls_agent_user_idx").on(table.agentUserId),
    // The Calls list's "Missed" filter (unit 2.3b): only the missed ones, which are few next to all calls.
    index("calls_missed_idx").on(table.startedAt).where(sql`${table.missed}`),
    check("calls_source_known", sql`${table.source} IN ('justcall', 'sales_dialer')`),
    check("calls_match_status_known", sql`${table.matchStatus} IN ('pending', 'matched', 'unmatched', 'multiple')`),
    check("calls_contact_phone_ten_digits", sql`${table.contactPhone} IS NULL OR ${table.contactPhone} ~ '^[0-9]{10}$'`),
    check(
      "calls_resolution_known",
      sql`${table.resolution} IS NULL OR ${table.resolution} IN ('attached', 'new_organization', 'wrong_number')`,
    ),
  ],
);

/**
 * Unit 3.9 (migration `0051_inbound_call_picks`; docs/done/inbound-calls.md
 * rule 3): which lead an incoming call is about, picked by the rep on the
 * dock's caller card when several leads have the caller's number. The call's
 * own row (`calls`) only exists once JustCall's "call completed" webhook
 * arrives, after the call, so the pick is kept here, one per person and
 * number (a new pick replaces the old one), and the webhook's several-match
 * path attaches the call to the picked lead when the answering agent picked
 * it for that number during that call (from its start, less two minutes for
 * the clocks) and at most `INBOUND_PICK_MAX_AGE_MS` before
 * (src/server/caller-lookup.ts).
 */
export const inboundCallPicks = pgTable(
  "inbound_call_picks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The caller's number as ten US digits, like `leads.phone` and `calls.contactPhone`. */
    phone: text("phone").notNull(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    /** Who picked it: the rep on the call. */
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    pickedAt: timestamp("picked_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * The dialer's call id for the call the pick was made on (the SDK's
     * `call-ringing` `call_sid`), so the card shows the pick again only for
     * that same call (after a reload, say), never for a later call from the
     * number. Null when the dialer gave none.
     */
    callSid: text("call_sid"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("inbound_call_picks_user_phone_unique").on(table.userId, table.phone),
    index("inbound_call_picks_lead_idx").on(table.leadId),
    check("inbound_call_picks_phone_ten_digits", sql`${table.phone} ~ '^[0-9]{10}$'`),
  ],
);

/**
 * Every JustCall webhook delivery we accepted, by JustCall's `request_id`:
 * a retried delivery finds its row and is answered without doing anything
 * again. Written in the same transaction as the work, so a delivery that
 * failed half-way leaves no row and JustCall's retry does it again.
 */
export const justcallWebhookEvents = pgTable(
  "justcall_webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: text("request_id").notNull().unique(),
    eventType: text("event_type").notNull(),
    justcallCallId: text("justcall_call_id"),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    /** `processed` or `ignored`. */
    outcome: text("outcome").notNull(),
    /** What it did, in words, for troubleshooting. */
    detail: text("detail"),
    /** `x-justcall-request-timestamp`. */
    eventAt: timestamp("event_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("justcall_webhook_events_created_idx").on(table.createdAt)],
);

// --- Instantly.ai (unit 2.7; docs/architecture.md, "Instantly") --------------

/**
 * The webhook subscriptions the CRM created in Instantly (Settings →
 * Instantly, "Connect webhooks"). Instantly doesn't sign its deliveries, so
 * each subscription is created with a long random secret in a custom header
 * (`Authorization: Bearer <secret>`, Instantly's `headers` field); only its
 * SHA-256 is stored here, and a delivery is accepted only with the secret of
 * a subscription that hasn't been removed. `instantlyId` is Instantly's id for
 * the subscription, used to remove it.
 */
export const instantlyWebhooks = pgTable(
  "instantly_webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instantlyId: text("instantly_id").notNull().unique(),
    /** The event type subscribed to (`all_events`). */
    eventType: text("event_type").notNull(),
    targetUrl: text("target_url").notNull(),
    /** SHA-256 of the secret, hex. */
    secretHash: text("secret_hash").notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedById: uuid("removed_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [index("instantly_webhooks_secret_idx").on(table.secretHash)],
);

/**
 * Every delivery to `POST /api/instantly/webhook`, refused ones included (no
 * payload kept for those). Instantly's payloads carry no event id, so
 * `dedupeKey` is a SHA-256 of the event type, lead email, campaign id, the
 * event's own timestamp and the step and variant: unique, so a repeat finds
 * the first one's row and is logged as `ignored` (its own row has no key).
 * The row of an accepted delivery is written in the transaction that does
 * the work, so a delivery that failed leaves none and Instantly's retry runs
 * again. `payload` keeps what Instantly sent (the timeline keeps a short line).
 */
export const instantlyWebhookEvents = pgTable(
  "instantly_webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    dedupeKey: text("dedupe_key").unique(),
    eventType: text("event_type"),
    leadEmail: text("lead_email"),
    campaignId: text("campaign_id"),
    campaignName: text("campaign_name"),
    /** The event's own `timestamp`, when it can be read. */
    eventAt: timestamp("event_at", { withTimezone: true }),
    /**
     * `processed`, `ignored` (a repeat, an event type the CRM doesn't handle,
     * no lead email) or `refused` (no or wrong secret, too large, not JSON);
     * `error` when processing failed (nothing was saved; written on its own,
     * without a dedupe key, so Instantly's retry runs again).
     */
    outcome: text("outcome").notNull(),
    httpStatus: integer("http_status").notNull(),
    /** What it did, in words. */
    detail: text("detail"),
    /** The leads the event was applied to. */
    leadIds: jsonb("lead_ids").$type<string[]>().notNull().default([]),
    reviewItemId: uuid("review_item_id").references((): AnyPgColumn => reviewItems.id, { onDelete: "set null" }),
    /**
     * After an unsubscribe or a "stop" reply: removing the address from
     * Instantly's campaigns (best effort, after the answer was sent).
     * `{ status: "removed" | "failed" | "none", deleted, attempts, error? }`.
     */
    campaignRemoval: jsonb("campaign_removal").$type<Record<string, unknown>>(),
    /**
     * Unit 2.9, after a reply: reading the conversation from Instantly (best
     * effort, after the answer was sent).
     * `{ status: "stored" | "fallback" | "failed" | "none", messages, added, error?, at }`.
     */
    threadFetch: jsonb("thread_fetch").$type<Record<string, unknown>>(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    bodyBytes: integer("body_bytes"),
    ...timestamps,
  },
  (table) => [
    index("instantly_webhook_events_created_idx").on(table.createdAt),
    index("instantly_webhook_events_email_idx").on(table.leadEmail),
    check("instantly_webhook_events_outcome_known", sql`${table.outcome} IN ('processed', 'ignored', 'refused', 'error')`),
  ],
);

/**
 * Unit 2.8: which reps an Instantly campaign is assigned to (Settings →
 * Instantly, admins only; user decision 2026-12-20: "if a campaign is shared
 * between two reps show them that if not then individual, admins assign it").
 * A rep may see and add leads to the campaigns assigned to them; a campaign
 * with two or more reps is shared; admins see every campaign whether or not
 * it has reps. `campaignName` is the name when it was last assigned, for when
 * Instantly can't be asked.
 */
export const instantlyCampaignReps = pgTable(
  "instantly_campaign_reps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Instantly's campaign id. */
    campaignId: text("campaign_id").notNull(),
    campaignName: text("campaign_name").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    assignedById: uuid("assigned_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("instantly_campaign_reps_campaign_user_unique").on(table.campaignId, table.userId),
    index("instantly_campaign_reps_user_idx").on(table.userId),
  ],
);

/**
 * Unit 2.8: a lead the CRM put into an Instantly campaign ("Add to Instantly
 * campaign"), or found already there when it tried. The record and the
 * slide-over show the open rows ("In Instantly campaign X since …").
 * `email` is the address sent to Instantly; when that address unsubscribes
 * and Instantly removes it from its campaigns (unit 2.7's follow-up), the
 * rows with it get `removedAt`. One open row per lead and campaign.
 */
export const leadCampaigns = pgTable(
  "lead_campaigns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id").notNull(),
    /** The campaign's name when the lead was added. */
    campaignName: text("campaign_name").notNull(),
    email: text("email").notNull(),
    /** Instantly's id for the lead in that campaign; null when it was already there. */
    instantlyLeadId: text("instantly_lead_id"),
    addedById: uuid("added_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    /** Why it left the campaign (`unsubscribed`). */
    removedReason: text("removed_reason"),
    ...timestamps,
  },
  (table) => [
    index("lead_campaigns_lead_idx").on(table.leadId),
    index("lead_campaigns_email_idx").on(sql`lower(btrim(${table.email}))`),
    uniqueIndex("lead_campaigns_open_unique")
      .on(table.leadId, table.campaignId)
      .where(sql`${table.removedAt} is null`),
  ],
);

/**
 * Unit 2.16: a lead the CRM put into a JustCall Sales Dialer campaign ("Add
 * to Sales Dialer"), or found already there when it tried. The record's and
 * the slide-over's JustCall row show the open rows ("In Sales Dialer campaign
 * X since …"). `phone` is the number sent to JustCall (`+1` and ten digits)
 * and `dialerContactId` the Sales Dialer contact JustCall answered with (null
 * when it was already there); the removal (unit 2.12's runner, target
 * `sales_dialer`) uses them, so a later change of the lead's phone doesn't
 * leave the old number in the campaign. One open row per lead, campaign and
 * number: a lead whose phone was edited and that was added again has a row
 * for each number the CRM put in the campaign, and leaving takes out all of them.
 */
export const leadDialerCampaigns = pgTable(
  "lead_dialer_campaigns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    /** JustCall's campaign id (a number there), as text. */
    campaignId: text("campaign_id").notNull(),
    /** The campaign's name when the lead was added. */
    campaignName: text("campaign_name").notNull(),
    phone: text("phone").notNull(),
    dialerContactId: text("dialer_contact_id"),
    addedById: uuid("added_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    /** Why it left the campaign (`do_not_call`, `paused`, `trashed`). */
    removedReason: text("removed_reason"),
    ...timestamps,
  },
  (table) => [
    index("lead_dialer_campaigns_lead_idx").on(table.leadId),
    index("lead_dialer_campaigns_campaign_idx").on(table.campaignId, table.phone),
    uniqueIndex("lead_dialer_campaigns_open_unique")
      .on(table.leadId, table.campaignId, table.phone)
      .where(sql`${table.removedAt} is null`),
  ],
);

/**
 * Unit 3.24 (migration 0042): the Sales Dialer campaigns the CRM created in
 * JustCall ("New campaign" in Add to Sales Dialer). Written as soon as
 * JustCall has created one, before any lead is added, so the Sales Dialer
 * page lists it at once and keeps it when no lead could be added. Never
 * deleted from the UI.
 */
export const dialerCampaignsCreated = pgTable(
  "dialer_campaigns_created",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** JustCall's campaign id (a number there), as text. */
    campaignId: text("campaign_id").notNull(),
    /** The name it was created with. */
    name: text("name").notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("dialer_campaigns_created_campaign_unique").on(table.campaignId),
    index("dialer_campaigns_created_by_idx").on(table.createdById),
  ],
);

/** Unit 2.17: one Sales Dialer campaign to take a number out of (`outreach_removals.request`). */
export interface DialerRemovalRequest {
  campaignId: string;
  campaignName: string;
  /** `+1` and ten digits. */
  phone: string;
  /** The Sales Dialer contact's id from the campaign's contact list, when JustCall gave one. */
  dialerContactId: string | null;
}

/**
 * Unit 2.12: taking a lead out of JustCall or out of its Instantly campaigns
 * because it became do not call, paused, trashed (and, for Instantly, do not
 * email or Email allowed = No). The change that blocks the lead queues a row
 * here in its own transaction; the work (the API calls) runs after the
 * response (src/server/outreach-removals.ts), never inside a transaction,
 * with retries. A row that runs out of attempts is `failed` and raises a
 * `removal_failed` Review item; an admin's Retry queues it again.
 *
 * - `target`: `justcall` (delete the contact) or `instantly` (take it out of
 *   the campaigns in its open `lead_campaigns` rows).
 * - `reason`: `do_not_call`, `paused`, `trashed`, `do_not_email` or
 *   `email_not_allowed`.
 * - `status`: `queued` → `running` → `done`, `failed` or `cancelled` (the lead
 *   was no longer blocked when it ran: restored, or its pause resolved).
 *
 * One queued or running row per lead and target.
 */
export const outreachRemovals = pgTable(
  "outreach_removals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    target: text("target").notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("queued"),
    /** Attempts made so far (each one is a try at the API). */
    attempts: integer("attempts").notNull().default(0),
    /** When a queued row may run next (a retry waits a little). */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    /** While `running`: until when the runner that took it holds it; after that another may take it. */
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastError: text("last_error"),
    /** What was done: the JustCall contact deleted, the campaigns left, the replies read first. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    /**
     * Unit 2.17 (migration `0034`), `sales_dialer` only: Sales Dialer campaigns to take the lead's number
     * out of that the CRM never recorded it in (no `lead_dialer_campaigns` row), because the campaign
     * import found a do-not-call or paused lead's number in a campaign loaded in JustCall directly.
     * Null for every other removal. The runner takes these out as well as the open rows.
     */
    request: jsonb("request").$type<{ campaigns: DialerRemovalRequest[] }>(),
    /** The admin who asked for it (Retry, or "Queue removals for existing blocked leads"); null when automatic. */
    requestedById: uuid("requested_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("outreach_removals_lead_idx").on(table.leadId, table.target, table.createdAt),
    index("outreach_removals_created_idx").on(table.createdAt),
    index("outreach_removals_due_idx").on(table.status, table.nextAttemptAt),
    uniqueIndex("outreach_removals_active_unique")
      .on(table.leadId, table.target)
      .where(sql`${table.status} in ('queued', 'running')`),
    // Unit 2.16 (migration `0026`) adds `sales_dialer`: take it out of the Sales Dialer campaigns in its open
    // `lead_dialer_campaigns` rows.
    check("outreach_removals_target_known", sql`${table.target} IN ('justcall', 'instantly', 'sales_dialer')`),
    check(
      "outreach_removals_reason_known",
      sql`${table.reason} IN ('do_not_call', 'paused', 'trashed', 'do_not_email', 'email_not_allowed')`,
    ),
    check(
      "outreach_removals_status_known",
      sql`${table.status} IN ('queued', 'running', 'done', 'failed', 'cancelled')`,
    ),
  ],
);

/**
 * Unit 2.15 (docs/done/shared-sender.md rule 2): the CRM's one shared Gmail
 * permission, for hunza.k@properlypr.com only (`SHARED_SENDER_EMAIL`). Every
 * email the CRM sends uses it, whoever writes the email. It replaces unit
 * 2.10's per-rep `gmail_connections` (migration 0025 drops that table and
 * its rows).
 *
 * At most one row: `google_email` must be that address (a check constraint)
 * and is unique. Not tied to a user row, so it outlives any CRM account;
 * `connectedById` only says who connected it. The tokens are encrypted at
 * rest (AES-256-GCM with a key derived from `AUTH_SECRET`,
 * src/server/token-crypto.ts), bound to the shared mailbox's own context, so
 * the database alone gives no usable token. Disconnecting deletes the row
 * (and revokes the permission at Google).
 */
export const sharedMailbox = pgTable(
  "shared_mailbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The Google account that gave the permission: always hunza.k@properlypr.com. */
    googleEmail: text("google_email").notNull(),
    /** Google's stable id for that account (the ID token's `sub`). */
    googleSub: text("google_sub").notNull(),
    /** The scopes Google granted, space-separated, as it returned them. */
    scope: text("scope").notNull(),
    /** The refresh token, encrypted (`v1.<iv>.<ciphertext>.<tag>`). */
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    /** The latest access token, encrypted, and when it expires; refreshed when it has. */
    accessTokenEnc: text("access_token_enc"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    /** The CRM user who connected it (signed in as hunza.k@properlypr.com). */
    connectedById: uuid("connected_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // One shared permission: the address is fixed and unique, so there is never a second row.
    uniqueIndex("shared_mailbox_one").on(table.googleEmail),
    check("shared_mailbox_address", sql`${table.googleEmail} = ${sql.raw(`'${SHARED_SENDER_EMAIL}'`)}`),
  ],
);

/**
 * Unit 2.10: an email sent to a lead from the CRM (docs/done/email.md rule 4).
 * The timeline row (`email_sent`) says who, when and the subject; this keeps
 * Gmail's ids for replies later (unit 2.9 and after). `sentById` is the rep
 * who wrote and sent it; since unit 2.15 `fromEmail` is always the shared
 * mailbox (hunza.k@properlypr.com; rows from before keep the rep's address).
 * Until unit 3.7b-2 the body wasn't kept (the copy is in the sending
 * mailbox's Sent folder); since migration 0032 it is (`bodyText`).
 */
export const leadEmails = pgTable(
  "lead_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    /** The `email_sent` timeline row. */
    historyId: uuid("history_id").references((): AnyPgColumn => leadStatusHistory.id, { onDelete: "set null" }),
    sentById: uuid("sent_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    fromEmail: text("from_email").notNull(),
    toEmail: text("to_email").notNull(),
    subject: text("subject").notNull(),
    gmailMessageId: text("gmail_message_id").notNull(),
    gmailThreadId: text("gmail_thread_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * Unit 3.7b-2 (migration `0032`): the text as sent (at most 20,000
     * characters, the compose panel's limit), so a later AI draft for the lead
     * knows what earlier emails already said (done rule follow-up.md 9a).
     * Null for emails sent before 0032: only their subject is known.
     */
    bodyText: text("body_text"),
    /**
     * Unit 3.10 (migration `0066`; done rule several-contacts.md 3): the
     * contact the email was addressed to (picked in the composer, the
     * primary by default). Null for emails sent before 0066.
     */
    contactId: uuid("contact_id").references((): AnyPgColumn => leadContacts.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    index("lead_emails_lead_idx").on(table.leadId, table.sentAt),
    index("lead_emails_thread_idx").on(table.gmailThreadId),
    // Unit 5.4: the inbox poll asks, for every message it reads, whether the CRM sent it.
    index("lead_emails_gmail_message_idx").on(table.gmailMessageId),
  ],
);

/**
 * Unit 2.9: the emails of a lead's Instantly campaign conversations, as the
 * record's "Instantly conversation" shows them: the campaign's own emails,
 * the lead's replies and the replies sent from the CRM (docs/architecture.md,
 * "Replies from Instantly").
 *
 * - `source` `instantly`: read from Instantly's emails API (`GET /emails`)
 *   after a reply arrived, or when someone pressed "Check Instantly"; one row
 *   per lead and Instantly email id (a partial unique index), so reading the
 *   same conversation again changes nothing.
 * - `source` `webhook`: Instantly couldn't be read (or didn't have the reply
 *   yet), so the reply's text from the webhook delivery stands in for it,
 *   linked to that delivery's log row; replaced once Instantly's own copy is
 *   read.
 * - `source` `crm`: a reply sent from the CRM through Instantly's reply API,
 *   with who sent it, the timeline row, and `sendKey` (unique) so a retried
 *   request never sends twice.
 *
 * `mailbox` is Instantly's `eaccount`: the campaign's sending mailbox, which
 * received the reply and which a reply from the CRM is sent from.
 */
export const leadEmailMessages = pgTable(
  "lead_email_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    /** Instantly's campaign id; who may see the message follows the campaign's reps (unit 2.8). */
    campaignId: text("campaign_id"),
    campaignName: text("campaign_name"),
    /** Instantly's email id (`reply_to_uuid` for a reply); null only for a stand-in from a webhook without one. */
    instantlyEmailId: text("instantly_email_id"),
    threadId: text("thread_id"),
    /** Instantly's `eaccount`: the campaign mailbox that sent or received it. */
    mailbox: text("mailbox"),
    /** `in` from the lead, `out` to the lead. */
    direction: text("direction").notNull(),
    /** Instantly's `ue_type`: 1 sent from the campaign, 2 received, 3 sent (by hand or from the CRM). */
    ueType: integer("ue_type"),
    isAutoReply: boolean("is_auto_reply").notNull().default(false),
    /** The campaign step, as Instantly gives it. */
    step: text("step"),
    fromEmail: text("from_email"),
    /** As Instantly gives it: comma-separated. */
    toEmail: text("to_email"),
    subject: text("subject"),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    /** When it was sent or received (Instantly's `timestamp_email`, else when Instantly stored it). */
    messageAt: timestamp("message_at", { withTimezone: true }).notNull(),
    /** `instantly`, `webhook` or `crm` (see above). */
    source: text("source").notNull(),
    /** The webhook delivery that brought it (the reply's log row). */
    webhookEventId: uuid("webhook_event_id").references((): AnyPgColumn => instantlyWebhookEvents.id, { onDelete: "set null" }),
    /** A reply sent from the CRM: who sent it, the timeline row, the received email it answers, the request's key. */
    sentById: uuid("sent_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    historyId: uuid("history_id").references((): AnyPgColumn => leadStatusHistory.id, { onDelete: "set null" }),
    inReplyToId: uuid("in_reply_to_id").references((): AnyPgColumn => leadEmailMessages.id, { onDelete: "set null" }),
    sendKey: text("send_key").unique(),
    ...timestamps,
  },
  (table) => [
    index("lead_email_messages_lead_idx").on(table.leadId, table.messageAt),
    uniqueIndex("lead_email_messages_instantly_unique")
      .on(table.leadId, table.instantlyEmailId)
      .where(sql`${table.instantlyEmailId} is not null`),
    uniqueIndex("lead_email_messages_webhook_unique")
      .on(table.leadId, table.webhookEventId)
      .where(sql`${table.source} = 'webhook'`),
    check("lead_email_messages_direction_known", sql`${table.direction} IN ('in', 'out')`),
    check("lead_email_messages_source_known", sql`${table.source} IN ('instantly', 'webhook', 'crm')`),
  ],
);

/**
 * Unit 2.14 (docs/done/dock.md rule 4): the always-on dock's calls and emails
 * to a number or address that matched no lead. Those are not on any lead's
 * timeline, so they are kept here, in the person's own history ("My calls and
 * emails"; admins see everyone's). A call or email that matched a lead is on
 * that lead's timeline instead and is not repeated here.
 *
 * - `channel` `call`: `phone` is the ten digits handed to JustCall (the call
 *   itself comes back through the JustCall webhook and, matching no lead,
 *   goes to Review for admins as before).
 * - `channel` `email`: `email` is the address, `subject` and Gmail's ids; the
 *   body isn't kept (the copy is in the sender's Gmail Sent folder).
 * `userEmail` keeps the person's address if their account is later removed.
 */
export const outreachLog = pgTable(
  "outreach_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    userEmail: text("user_email").notNull(),
    channel: text("channel").notNull(),
    /** Ten US digits (calls). */
    phone: text("phone"),
    /** The address, lowercase (emails). */
    email: text("email"),
    subject: text("subject"),
    gmailMessageId: text("gmail_message_id"),
    gmailThreadId: text("gmail_thread_id"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [
    index("outreach_log_user_idx").on(table.userId, table.at),
    index("outreach_log_at_idx").on(table.at),
    // Unit 5.4: the inbox poll asks, for every message it reads, whether the dock sent it.
    index("outreach_log_gmail_message_idx").on(table.gmailMessageId),
    check("outreach_log_channel_known", sql`${table.channel} IN ('call', 'email')`),
    check("outreach_log_call_phone", sql`${table.channel} <> 'call' OR ${table.phone} ~ '^[0-9]{10}$'`),
    check(
      "outreach_log_email_fields",
      sql`${table.channel} <> 'email' OR (${table.email} IS NOT NULL AND ${table.subject} IS NOT NULL AND ${table.gmailMessageId} IS NOT NULL)`,
    ),
  ],
);

// --- Replies into the CRM (unit 5.4; docs/architecture.md, "Replies into the CRM (unit 5.4)") ---

/**
 * An email that arrived in the shared mailbox (hunza.k@properlypr.com) and
 * that the CRM kept (done rules `docs/done/email-replies.md` 3, 4 and 7):
 * either it matched one lead (`leadId` set, with its `email_received`
 * timeline row in `historyId`), or it went to Review for admins
 * (`reviewItemId`, `leadId` null until an admin attaches it). Mail that is
 * neither (a newsletter, a notification) is never written here.
 *
 * - `gmailMessageId` is unique: a message is processed once, however often
 *   the inbox is read again (after downtime, a fallback re-list).
 * - `gmailThreadId`: the Gmail thread. A later message in a thread whose row
 *   has a lead belongs to that lead too (an attached Review item links its
 *   thread this way, rule 3).
 * - `rfcMessageId` / `references`: the message's own `Message-ID` and
 *   `References` headers, for a reply from the CRM (`In-Reply-To`,
 *   `References`; rule 5).
 * - `bodyText`: the plain text of the message's own words, quoted earlier
 *   messages left out (rule 4), at most 100,000 characters. Cleared when an
 *   admin dismisses the Review item. Attachments are listed by name only
 *   (`attachmentNames`); their content is never read.
 * - `matchedBy`: `thread` (a thread the CRM started or one already on the
 *   lead), `address` (From or Reply-To on exactly one lead) or `attached`
 *   (an admin attached it from Review); null while on Review.
 */
export const receivedEmails = pgTable(
  "received_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    gmailMessageId: text("gmail_message_id").notNull(),
    gmailThreadId: text("gmail_thread_id").notNull(),
    leadId: uuid("lead_id").references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    historyId: uuid("history_id").references((): AnyPgColumn => leadStatusHistory.id, { onDelete: "set null" }),
    reviewItemId: uuid("review_item_id").references((): AnyPgColumn => reviewItems.id, { onDelete: "set null" }),
    rfcMessageId: text("rfc_message_id"),
    references: text("references"),
    fromName: text("from_name"),
    fromEmail: text("from_email").notNull(),
    replyToEmail: text("reply_to_email"),
    toEmails: text("to_emails").notNull().default(""),
    subject: text("subject").notNull().default(""),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    bodyText: text("body_text"),
    attachmentNames: jsonb("attachment_names").$type<string[]>().notNull().default([]),
    /** Gmail's `sizeEstimate` of the whole message, in bytes. */
    rawSize: integer("raw_size"),
    /**
     * Unit 5.5a (migration 0057; done rule cadences.md 2): why the message is
     * an automated one (an auto-reply, a bounce, bulk mail, a machine sender:
     * `pauseExemptReason` in src/lib/mailbox.ts), read from its headers and
     * subject when it arrived; null for a person's reply. Such a message never
     * pauses a follow-up, also when an admin attaches it from Review later.
     */
    automatedReason: text("automated_reason"),
    matchedBy: text("matched_by"),
    attachedById: uuid("attached_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    attachedAt: timestamp("attached_at", { withTimezone: true }),
    dismissedById: uuid("dismissed_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("received_emails_gmail_message_unique").on(table.gmailMessageId),
    index("received_emails_thread_idx").on(table.gmailThreadId),
    index("received_emails_lead_idx").on(table.leadId, table.receivedAt),
    // The timeline reads a lead's emails by their timeline rows (`loadTimelineEmails`).
    index("received_emails_history_idx").on(table.historyId),
    check("received_emails_matched_by_known", sql`${table.matchedBy} IS NULL OR ${table.matchedBy} IN ('thread', 'address', 'attached')`),
  ],
);

/**
 * Where the inbox poll is (unit 5.4): one row (`id` = 'shared'). `historyId`
 * is Gmail's history id the next read starts from (`users.history.list`);
 * null before the first read, or after Gmail said it was too old, when the
 * next read lists the last two days instead. `lastCheckedAt` / `lastError`
 * are what Settings shows ("Inbox last checked …"). `readLostMailboxId` is
 * the `shared_mailbox` row whose read permission Google refused: polling
 * stays off for that connection (sending is unaffected) until hunza.k
 * connects again, which gives the row a new id.
 */
export const mailboxSync = pgTable(
  "mailbox_sync",
  {
    id: text("id").primaryKey(),
    historyId: text("history_id"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    readLostMailboxId: uuid("read_lost_mailbox_id"),
    readLostAt: timestamp("read_lost_at", { withTimezone: true }),
    readLostReason: text("read_lost_reason"),
    ...timestamps,
  },
  (table) => [check("mailbox_sync_one", sql`${table.id} = 'shared'`)],
);

/**
 * Messages the inbox poll failed to store (unit 5.4; rule 2, "nothing
 * missed"): one row per Gmail message id, with how many runs failed on it
 * and the last error (no content of the message). A run that fails on a
 * message stops there and keeps its place, so the message is tried again
 * next minute; on the third failed run it is set aside (`setAsideAt`) with
 * an `email_set_aside` Review item naming it (`reviewItemId`), and the poll
 * reads on past it. A set-aside message is never tried again; a row whose
 * message is later stored is deleted. Failures that are about the connection
 * (permission, rate limit, timeout, network) aren't counted against a message.
 */
export const mailboxFailures = pgTable(
  "mailbox_failures",
  {
    gmailMessageId: text("gmail_message_id").primaryKey(),
    failures: integer("failures").notNull().default(0),
    lastError: text("last_error"),
    lastFailedAt: timestamp("last_failed_at", { withTimezone: true }),
    setAsideAt: timestamp("set_aside_at", { withTimezone: true }),
    reviewItemId: uuid("review_item_id").references((): AnyPgColumn => reviewItems.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [check("mailbox_failures_count", sql`${table.failures} >= 0`)],
);

/**
 * The in-app timer's jobs (unit 5.4, built for unit 3.2b to extend; docs/decisions.md,
 * "Scheduled jobs"): one row per named job in the registry (src/server/jobs.ts).
 *
 * - `nextRunAt`: when the job is due; null means now (never run).
 * - `lockedUntil` / `lockToken`: the claimed run. A run starts only by
 *   setting both with a conditional UPDATE (no unexpired lock), so two
 *   instances (a deploy's overlap, a second replica) never run a job at the
 *   same time; a lock whose instance died runs out by itself.
 * - `lastStartedAt`, `lastFinishedAt`, `lastSuccessAt`, `lastError`,
 *   `lastResult`, `lastTrigger` (`timer`, `startup` or `manual`) and
 *   `lastRunById` (who pressed "Run now"): what Settings shows.
 */
export const scheduledJobs = pgTable("scheduled_jobs", {
  name: text("name").primaryKey(),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lockToken: uuid("lock_token"),
  lastStartedAt: timestamp("last_started_at", { withTimezone: true }),
  lastFinishedAt: timestamp("last_finished_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastResult: jsonb("last_result").$type<Record<string, unknown>>(),
  lastTrigger: text("last_trigger"),
  lastRunById: uuid("last_run_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  runCount: integer("run_count").notNull().default(0),
  ...timestamps,
});

// --- Tasks (unit 3.1a; docs/architecture.md, "Tasks (unit 3.1a)") -----------

/**
 * A reminder on one lead for one person (done rules `docs/done/tasks.md`):
 * call back, send information, follow up, or a custom task, due at an
 * instant. Due times are entered and shown in US Eastern time (unit 3.15,
 * eastern-times.md; before it, Pakistan time) and stored here in UTC.
 *
 * - `ownerId`: the person it is assigned to (the creator, or a person an
 *   admin chose). Null only if that account was removed since; then only
 *   admins can act on it.
 * - `title`: the type's label ("Call back"), or the person's own words for
 *   a `custom` task.
 * - `status`: `open`, `done` (with `completedAt`/`completedById`) or
 *   `cancelled` (with `cancelledAt` and `cancelReason`, `do_not_call` when the
 *   lead became do not call; unit 3.1a cancels only call back, send info and
 *   follow up tasks, never custom ones).
 * Deleting a task removes its row; the timeline keeps a "Task deleted" entry.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    note: text("note"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    status: text("status").notNull().default("open"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedById: uuid("completed_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    /**
     * Unit 3.1b: who gave the task to its current owner, and when (set when it
     * is created and when an admin gives it to someone else). Null on tasks
     * written before migration 0023: then `createdById` and `createdAt` stand
     * in. The bell counts a task as new when this person isn't its owner and
     * it is later than the owner's `users.tasksSeenAt`.
     */
    assignedById: uuid("assigned_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }),
    /**
     * Unit 3.7a-1 (migration `0028`): a step of a follow-up track (`lead_tracks`)
     * and its place in the track (0 = the first step). Null for tasks people
     * add. A step is made by the CRM (`createdById` and `assignedById` null)
     * for the lead's rep; the bell doesn't count it as "assigned to you".
     */
    trackId: uuid("track_id").references((): AnyPgColumn => leadTracks.id, { onDelete: "set null" }),
    trackStep: integer("track_step"),
    /**
     * Unit 3.27 (migration 0048; done rules next-step-always.md 1 and 2): a
     * default next step the CRM set after an outcome that starts no track:
     * `interested` ("Interested: next step") or `not_connected` ("Try again:
     * reach the decision maker"). Null for every other task. Like a step it is
     * made by the CRM (`createdById` and `assignedById` null) for the lead's
     * rep, and the next logged outcome (or booking a meeting) completes it
     * (src/server/default-steps.ts). Not a track step: `trackId` stays null.
     */
    defaultStep: text("default_step"),
    /**
     * Unit 3.2b (migration 0035; done rule notifications.md 9(a)): when the
     * step-due job told the step's owner it was due ("Follow-up due: …").
     * Set once and never cleared, so a step is announced at most once, even
     * after its notification is read and deleted 30 days later, or its due
     * time is moved. Migration 0035 set it on the steps already due when it
     * ran, so the backlog wasn't announced on the first run. Null on tasks
     * people add (the job looks at follow-up steps only).
     */
    dueNotifiedAt: timestamp("due_notified_at", { withTimezone: true }),
    /**
     * Unit 5.5a (migration 0057; done rule cadences.md 2): set while the step's
     * track is paused because the lead replied by email (`lead_tracks.paused_at`
     * is the same instant). The step stays `open` and keeps its due time, but it
     * is not due: Today, the bell, the step-due job, the overdue digest and the
     * lead's obligation all skip a step with this set. Cleared by Resume (or by
     * completing the step by hand); a step the track's end cancels keeps it.
     */
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("tasks_owner_status_due_idx").on(table.ownerId, table.status, table.dueAt),
    index("tasks_lead_idx").on(table.leadId),
    index("tasks_track_idx").on(table.trackId),
    // Unit 3.2b: the step-due job's question ("open steps due by now, not announced yet") is one small index range.
    // Unit 3.27: default next steps are announced like steps, so they are in the range too.
    index("tasks_step_due_idx")
      .on(table.dueAt)
      .where(
        sql`${table.status} = 'open' AND (${table.trackId} IS NOT NULL OR ${table.defaultStep} IS NOT NULL) AND ${table.dueNotifiedAt} IS NULL`,
      ),
    check("tasks_type_known", sql`${table.type} IN ('call_back', 'send_info', 'follow_up', 'custom')`),
    check("tasks_default_step_known", sql`${table.defaultStep} IS NULL OR ${table.defaultStep} IN ('interested', 'not_connected')`),
    check("tasks_status_known", sql`${table.status} IN ('open', 'done', 'cancelled')`),
    check("tasks_title_present", sql`length(btrim(${table.title})) > 0`),
  ],
);

// --- Follow-up tracks (unit 3.7a-1; docs/architecture.md, "Follow-up tracks (unit 3.7a-1)") ---

/**
 * A lead's follow-up track (done rules `docs/done/follow-up.md` 1 to 4): the
 * sequence of dated steps the CRM sets after a call outcome. The steps are
 * tasks (`tasks.trackId`), one open at a time; the definitions of each track
 * are code (src/lib/follow-up.ts), not rows.
 *
 * - `kind`: `no_answer` (No answer / Voicemail), `callback` (Callback
 *   requested), `email` (Email requested), `nurture`, and (unit 3.7c,
 *   migration 0033) track 2's `meeting` (Meeting booked) and
 *   `missed_meeting` (Missed meeting); `variant`
 *   `after_not_interested` for a nurture started by Not interested (first
 *   check-in after 90 days, then every 90 days), else null.
 * - `status`: `active` (at most one per lead, a partial unique index),
 *   `finished` (its last step was done; the lead moved to Nurture or Closed
 *   for now, or, after Meeting booked, stayed where it was), `stopped` (a
 *   yes, do not call, Trash, Closed for now, Meeting booked or Missed meeting
 *   set without an outcome, or its open step deleted) or `replaced` (another
 *   outcome started another track). `endedAt` and `endReason` (in words) say when and why.
 * - `dayOne`: the US Eastern calendar day that is Day 1 (rule 2). Every
 *   calendar day counts, Sundays too.
 * - `stepIndex`: the step that is open now (0 = the first).
 * - `lastAttemptAt`: the latest call on the track (when an outcome was logged,
 *   a JustCall call's start, or a step completed by hand), so a "new time of
 *   day" step goes to the other default slot.
 * - `startedById`: who logged the outcome that started it (null for JustCall
 *   without a known agent).
 * - `shiftDays`, `shiftMinutes` (unit 3.21, migration 0041; done rule
 *   reschedule-step.md 2): how far a person has moved the track's steps by
 *   rescheduling them, added up. The steps set after a moved step are
 *   counted from it: a day step is due on Day N + `shiftDays` (at its default
 *   time), an "after N minutes" step `shiftMinutes` later. `dayOne` stays
 *   the real Day 1. Steps that go by the meeting time are not moved.
 * - Unit 5.5a (migration 0057; done rule cadences.md 2): `status` `paused`:
 *   the lead replied by email while the track had an open step. It is still
 *   the lead's running track (the "one per lead" index covers it, and the
 *   engine applies outcomes, stops and rep changes to it), but its open step
 *   (`tasks.paused_at`) is not due until someone chooses Resume or ends the
 *   track with an outcome. `pausedAt`: when; `pausedBy`: who replied, as the
 *   timeline and the panel name them ("Jane Doe replied"). Both stay on the
 *   row after it resumes or ends, as the last pause.
 */
export const LEAD_TRACK_KINDS = ["no_answer", "callback", "email", "nurture", "meeting", "missed_meeting"] as const;
export const LEAD_TRACK_STATUSES = ["active", "paused", "finished", "stopped", "replaced"] as const;

export const leadTracks = pgTable(
  "lead_tracks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    kind: text("kind").$type<(typeof LEAD_TRACK_KINDS)[number]>().notNull(),
    variant: text("variant"),
    status: text("status").$type<(typeof LEAD_TRACK_STATUSES)[number]>().notNull().default("active"),
    dayOne: date("day_one", { mode: "string" }).notNull(),
    stepIndex: integer("step_index").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    startedById: uuid("started_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason"),
    shiftDays: integer("shift_days").notNull().default(0),
    shiftMinutes: integer("shift_minutes").notNull().default(0),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    pausedBy: text("paused_by"),
    ...timestamps,
  },
  (table) => [
    // Unit 5.5a: a paused track is still the lead's one running track, so no second track can start underneath it.
    uniqueIndex("lead_tracks_one_active").on(table.leadId).where(sql`${table.status} IN ('active', 'paused')`),
    index("lead_tracks_lead_idx").on(table.leadId, table.createdAt),
    check("lead_tracks_kind_known", sql`${table.kind} IN ('no_answer', 'callback', 'email', 'nurture', 'meeting', 'missed_meeting')`),
    check("lead_tracks_status_known", sql`${table.status} IN ('active', 'paused', 'finished', 'stopped', 'replaced')`),
    check("lead_tracks_variant_known", sql`${table.variant} IS NULL OR ${table.variant} = 'after_not_interested'`),
    check("lead_tracks_step_index", sql`${table.stepIndex} >= 0`),
  ],
);

/**
 * The follow-up steps' default times of day, set by admins on Settings (done
 * rule follow-up.md 2). One row (`id` = 'default'); with no row the CRM uses
 * the defaults in src/lib/follow-up.ts. Minutes after midnight, US Eastern:
 * every step is due at `firstSlotMinutes` on its day, except that a "new time
 * of day" step goes to whichever slot is further from the call before it.
 */
export const followUpSettings = pgTable(
  "follow_up_settings",
  {
    id: text("id").primaryKey(),
    firstSlotMinutes: integer("first_slot_minutes").notNull(),
    secondSlotMinutes: integer("second_slot_minutes").notNull(),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    check("follow_up_settings_one", sql`${table.id} = 'default'`),
    check("follow_up_settings_first_slot", sql`${table.firstSlotMinutes} BETWEEN 0 AND 1439`),
    check("follow_up_settings_second_slot", sql`${table.secondSlotMinutes} BETWEEN 0 AND 1439`),
    check("follow_up_settings_slots_differ", sql`${table.firstSlotMinutes} <> ${table.secondSlotMinutes}`),
  ],
);

/**
 * Email templates (unit 3.7a-2; done rule `docs/done/follow-up.md` 7): the
 * subject and body a compose panel starts from, with placeholders it fills
 * (src/lib/email-templates.ts). One row per `key`. This unit's keys are the
 * follow-up steps that send an email (`follow_up.email_requested.first`, …,
 * `follow_up.nurture.90`), edited by admins on Settings; migration 0029
 * inserts their defaults. Unit 5.2 (done rules inbox-templates.md 6 and
 * follow-up.md 9b) adds no keys and no snippets (the user dropped them: AI
 * writes the emails); its migration 0037 signs the shipped texts "ProperlyPR"
 * with `{company_phone}` instead of `{rep_name}` and `{rep_phone}`.
 */
export const emailTemplates = pgTable(
  "email_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("email_templates_key").on(table.key),
    check("email_templates_key_present", sql`length(btrim(${table.key})) > 0`),
    check("email_templates_subject_length", sql`length(btrim(${table.subject})) BETWEEN 1 AND 200`),
    check("email_templates_body_length", sql`length(btrim(${table.body})) BETWEEN 1 AND 20000`),
  ],
);

// --- AI email drafts (unit 3.7b; docs/architecture.md, "AI email draft (unit 3.7b)") ---

/**
 * `drafting`: a run has claimed the call and is asking Claude; `ready`: the
 * draft is there; `failed`: no usable draft (`failure` says why; `retryable`
 * ones are tried again a few times while the step is open).
 */
export const AI_DRAFT_STATUSES = ["drafting", "ready", "failed"] as const;
export type AiDraftStatus = (typeof AI_DRAFT_STATUSES)[number];

/**
 * What a follow-up step's draft (unit 3.7b-2) was made from, newest first:
 * the calls whose transcripts were sent (with the `ai_report_at` and length
 * of each transcript), the emails sent from the CRM and the replies received.
 * Ids and times only; the text stays in `calls`, `lead_emails` and
 * `received_emails`.
 */
export interface AiDraftSources {
  calls: { id: string; startedAt: string | null; transcriptAt: string | null; lines: number }[];
  sent: { id: string; sentAt: string; withText: boolean }[];
  replies: { id: string; receivedAt: string }[];
  /**
   * Unit 3.13 (migration 0064), the four meeting emails only: the meeting the draft was written
   * for. `at` the meeting's start (ISO; null when the CRM had no time for it), `link` the Google
   * Meet link given to the morning-of email (null for the others, or when there was none),
   * `missed` the Missed meeting emails. A moved meeting or a new link makes the next generation.
   * Absent on the other emails' rows and on every row made before 3.13.
   */
  meeting?: { at: string | null; link: string | null; missed: boolean };
}

/**
 * The follow-up emails the CRM drafted with the Claude API, kept on the lead
 * (done rules `docs/done/follow-up.md` 9 and 9a). Two kinds of row:
 *
 * **Email requested's first email (unit 3.7b, rule 9):** `templateKey`
 * `follow_up.email_requested.first`, `callId` set. One row per call: the
 * unique `call_id` is what makes a transcript drafted at most once, whichever
 * instance or run gets there first (the row is claimed before Claude is
 * asked). `generation` is always 1 and `sources` null.
 *
 * **The other four emails (unit 3.7b-2, rule 9a):** the second Email
 * requested email and the nurture check-ins, `callId` null (a draft made from
 * several calls, emails and replies), `sources` saying what it came from.
 * One row per step and `generation` (unique where `call_id` is null): the
 * first draft is generation 1; when a new transcript or reply reaches the lead
 * while the step is open, the CRM drafts it again as the next generation (at
 * most 3), keeping the earlier rows. `sourcesCheckedAt`: up to when the job
 * has looked for new material for this row. Unit 3.13 adds four meeting
 * emails of the same kind (the day-before confirmation, the morning-of link
 * email, "new times" and Day 3 after a missed meeting), whose `sources` also
 * keep the meeting (`AiDraftSources.meeting`); never the invite.
 *
 * A check constraint ties the two: a row has a call exactly when it is the
 * first email's.
 *
 * - `leadId`: the lead it is for (cascade: only `npm run db:wipe` erases leads).
 * - `callId`: the call whose transcript it came from; `transcriptAt` the
 *   `calls.ai_report_at` of the transcript used and `transcriptLines` its
 *   length, so it says which transcript it came from even if JustCall later
 *   sends another report for the call (first email only).
 * - `taskId`: the "Send email" step it is for; set null if that task is deleted.
 * - `signedAsId`: whose name and phone the draft was signed with, on drafts
 *   made before unit 5.2. Since 5.2 (done rule follow-up.md 9b) every draft is
 *   signed "ProperlyPR" with the company phone, never a rep, so new rows leave
 *   it null; the column stays for the older rows' history. Since unit 3.23 a
 *   draft ends at its closing and Hunza Khan's signature is appended on send.
 * - `subject`/`body` (ready only), `model`, `stopReason` (Claude's), `failure`
 *   (in words, never the transcript), `retryable`, `attempts`, `claimToken` and
 *   `claimedAt` (the run asking now; a stale claim may be retaken), `draftedAt`.
 */
export const aiEmailDrafts = pgTable(
  "ai_email_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    callId: uuid("call_id").references((): AnyPgColumn => calls.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references((): AnyPgColumn => tasks.id, { onDelete: "set null" }),
    /** Unit 3.7b-2: the step's template key (which of the five emails); existing rows are the first email's. */
    templateKey: text("template_key").notNull().default("follow_up.email_requested.first"),
    generation: integer("generation").notNull().default(1),
    sources: jsonb("sources").$type<AiDraftSources>(),
    sourcesCheckedAt: timestamp("sources_checked_at", { withTimezone: true }),
    transcriptAt: timestamp("transcript_at", { withTimezone: true }),
    transcriptLines: integer("transcript_lines").notNull().default(0),
    status: text("status").$type<AiDraftStatus>().notNull().default("drafting"),
    signedAsId: uuid("signed_as_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    subject: text("subject"),
    body: text("body"),
    model: text("model"),
    stopReason: text("stop_reason"),
    failure: text("failure"),
    retryable: boolean("retryable").notNull().default(false),
    attempts: integer("attempts").notNull().default(1),
    claimToken: uuid("claim_token"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    draftedAt: timestamp("drafted_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("ai_email_drafts_call").on(table.callId),
    // Unit 3.7b-2: one row per follow-up step and generation (the claim that makes each drafted once).
    uniqueIndex("ai_email_drafts_step_generation").on(table.taskId, table.generation).where(sql`${table.callId} IS NULL`),
    index("ai_email_drafts_task_idx").on(table.taskId),
    index("ai_email_drafts_lead_idx").on(table.leadId),
    check("ai_email_drafts_status_known", sql`${table.status} IN ('drafting', 'ready', 'failed')`),
    check(
      "ai_email_drafts_template_key_known",
      // Unit 3.13 (migration 0064): and the four meeting emails. Never the invite (done by the calendar invite, R05).
      sql`${table.templateKey} IN ('follow_up.email_requested.first', 'follow_up.email_requested.again', 'follow_up.nurture.30', 'follow_up.nurture.60', 'follow_up.nurture.90', 'follow_up.meeting.confirm', 'follow_up.meeting.link', 'follow_up.missed_meeting.new_times', 'follow_up.missed_meeting.day3')`,
    ),
    check("ai_email_drafts_call_for_first", sql`(${table.templateKey} = 'follow_up.email_requested.first') = (${table.callId} IS NOT NULL)`),
    check("ai_email_drafts_generation", sql`${table.generation} BETWEEN 1 AND 3`),
    check(
      "ai_email_drafts_ready_text",
      sql`${table.status} <> 'ready' OR (${table.subject} IS NOT NULL AND ${table.body} IS NOT NULL AND length(btrim(${table.subject})) BETWEEN 1 AND 200 AND length(btrim(${table.body})) BETWEEN 1 AND 20000)`,
    ),
    check("ai_email_drafts_attempts", sql`${table.attempts} >= 1`),
  ],
);

// --- Notifications (unit 3.2a; docs/architecture.md, "Notifications (unit 3.2a)") ---

/**
 * What a notification is about (done rules `docs/done/notifications.md` 1
 * and 9). Unit 3.2b writes `lead_overdue` (rule 1(c), the Eastern-rollover
 * past-due notice) and adds `step_due` (rule 9(a)) and `overdue_digest`
 * (rule 9(b)).
 */
export const NOTIFICATION_KINDS = [
  "lead_assigned",
  "review_item",
  "lead_overdue",
  "email_reply",
  "step_due",
  "overdue_digest",
  // Unit 3.5 (docs/done/comments.md rule 3): "<author> mentioned you on <organization>"; `commentId` is the comment.
  "mention",
  // Unit 4.5b (reporting.md 16): a teammate moved a lead to Meeting booked or Won.
  "celebration",
  // Unit 6.1 (docs/done/platform.md 1): a workflow rule's bell notification, "Rule <name>: <message>", opening the lead.
  "workflow_rule",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/**
 * Unit 3.2b: what a time-based notification says, kept with it so it reads
 * the same later: `dueDate`, the lead's due date that passed (`lead_overdue`);
 * `stepName`, the follow-up step ("Day 3 call, new time of day", `step_due`);
 * `count`, the rep's overdue follow-up steps when the digest was made
 * (`overdue_digest`).
 */
export interface NotificationDetails {
  dueDate?: string;
  stepName?: string;
  count?: number;
  /** Unit 5.5a: an `email_reply` whose reply paused the lead's follow-up ("Jane Doe replied, follow-up paused"). */
  followUpPaused?: boolean;
  /** Unit 4.5b, `celebration`: the status the lead was moved to ("meeting_booked" or a Won status, "won"). */
  celebrated?: string;
  /** Unit 6.1, `workflow_rule`: the rule's name when it ran, and its message. */
  ruleName?: string;
  message?: string;
}

/**
 * One notification for one person, shown in the bell (done rules
 * `docs/done/notifications.md`). In-app only: nothing here is ever sent
 * anywhere (rule 4).
 *
 * - `userId`: who it is for. Every read filters on it (rule 5: a person sees
 *   their own only, admins included). Removing the user removes their rows.
 * - `kind`: `lead_assigned` (a lead was given to them by someone else, rule
 *   1(a)), `review_item` (a Review item was added on a lead of theirs, rule
 *   1(b)); `lead_overdue` is unit 3.2b's; `celebration` (unit 4.5b,
 *   reporting.md 16) a teammate (`actorId`) moved the lead to Meeting booked
 *   or Won.
 * - `leadId`: the lead it is about. `cascade`: leads are only ever moved to
 *   Trash in the app (soft delete), so a notification about a lead in Trash or
 *   now another rep's stays and says so (rule 2); the row only goes when the
 *   lead itself is erased from the database (`npm run db:wipe`), when there is
 *   nothing left to show.
 * - `reviewItemId`: the Review item, for `review_item` (set null if the item
 *   is ever deleted; the notification then says "a Review item").
 * - `actorId` / `actorLabel`: who did it, a person (`actorId`) or an
 *   integration ("JustCall", "Instantly", "CRM (automatic)"); both null when
 *   unknown.
 * - `readAt`: when the person opened it (or marked it read); null is unread.
 * - Unit 3.2b (migration 0035): `taskId`, the follow-up step a `step_due` is
 *   about (set null if the task is deleted; `details.stepName` still names
 *   it); `subjectUserId`, the rep an `overdue_digest` is about (removing the
 *   rep removes it); `forDay`, the US Eastern day a digest is for;
 *   `details` (`NotificationDetails`).
 *
 * Indexes: the person's list and unread count (`user_id, read_at,
 * created_at`), unit 3.2b's 30-day cleanup of read rows (`read_at`), at
 * most one `lead_overdue` row per lead (a partial unique index; the
 * once-per-lead mark that outlives the 30-day cleanup is
 * `lead_overdue_notices`), and at most one `overdue_digest` per admin, rep
 * and day.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NotificationKind>().notNull(),
    leadId: uuid("lead_id").references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    reviewItemId: uuid("review_item_id").references((): AnyPgColumn => reviewItems.id, { onDelete: "set null" }),
    actorId: uuid("actor_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    actorLabel: text("actor_label"),
    readAt: timestamp("read_at", { withTimezone: true }),
    taskId: uuid("task_id").references((): AnyPgColumn => tasks.id, { onDelete: "set null" }),
    subjectUserId: uuid("subject_user_id").references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    forDay: date("for_day", { mode: "string" }),
    details: jsonb("details").$type<NotificationDetails>(),
    /** Unit 3.5 (migration 0047): the comment a `mention` is about (set null if the row is ever erased). */
    commentId: uuid("comment_id").references((): AnyPgColumn => leadComments.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    // Unit 3.5 (comments.md rule 3): one `mention` per person per comment, whatever edits add them again.
    uniqueIndex("notifications_mention_once").on(table.userId, table.commentId).where(sql`${table.kind} = 'mention'`),
    index("notifications_user_unread_idx").on(table.userId, table.readAt, table.createdAt),
    index("notifications_read_at_idx").on(table.readAt),
    uniqueIndex("notifications_lead_overdue_once").on(table.leadId).where(sql`${table.kind} = 'lead_overdue'`),
    // Unit 3.2b: one digest line per admin, rep and Eastern day (rule 9(b)).
    uniqueIndex("notifications_overdue_digest_once")
      .on(table.userId, table.subjectUserId, table.forDay)
      .where(sql`${table.kind} = 'overdue_digest'`),
    // Unit 5.4 adds `email_reply`: an email from the lead arrived ("<name> replied"; `actorLabel` is the sender).
    // Unit 3.2b adds `step_due` and `overdue_digest`; unit 3.5 `mention`; unit 4.5b `celebration`; unit 6.1 `workflow_rule`.
    check(
      "notifications_kind_known",
      sql`${table.kind} IN ('lead_assigned', 'review_item', 'lead_overdue', 'email_reply', 'step_due', 'overdue_digest', 'mention', 'celebration', 'workflow_rule')`,
    ),
    check(
      "notifications_digest_fields",
      sql`${table.kind} <> 'overdue_digest' OR (${table.subjectUserId} IS NOT NULL AND ${table.forDay} IS NOT NULL)`,
    ),
  ],
);

/**
 * Unit 3.2b (migration 0035; done rules notifications.md 1(c) and 7): the
 * leads the past-due job has handled, one row per lead, ever. The rule is
 * "once per lead, full stop": a lead whose due date passes, is moved and
 * passes again is not announced again. The notification itself can't be the
 * mark, because the 30-day cleanup deletes it once read, and the leads table
 * isn't written by a job outside the lead write path.
 *
 * - `leadId`: the lead (cascade: only `npm run db:wipe` erases leads).
 * - `dueDate`: the due date that had passed when it was handled.
 * - `userId`: the rep who was told; null when nobody was (an unassigned lead,
 *   or one already past its date when migration 0035 ran: those were marked
 *   without a notification, so going live didn't announce the backlog).
 */
export const leadOverdueNotices = pgTable("lead_overdue_notices", {
  leadId: uuid("lead_id")
    .primaryKey()
    .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  userId: uuid("user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  ...timestamps,
});

/**
 * Unit 3.2b (migration 0035; done rule notifications.md 9(b)): the admin
 * digest's settings. One row (`id` = 'default'); with no row the CRM uses the
 * default, 9:00 AM ET.
 *
 * - `digestMinutes`: the time of day, US Eastern, minutes after midnight,
 *   that the day's digest of overdue follow-ups goes to admins (Settings).
 * - `lastDigestDay`: the Eastern day whose digest has gone. The digest job
 *   claims a day by moving this forward with one conditional UPDATE, so a
 *   day's digest goes once, whichever run gets there first.
 */
export const notificationSettings = pgTable(
  "notification_settings",
  {
    id: text("id").primaryKey(),
    digestMinutes: integer("digest_minutes").notNull().default(540),
    lastDigestDay: date("last_digest_day", { mode: "string" }),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    check("notification_settings_one", sql`${table.id} = 'default'`),
    check("notification_settings_digest_minutes", sql`${table.digestMinutes} BETWEEN 0 AND 1439`),
  ],
);

/**
 * Unit 5.2 (migration 0037; done rule follow-up.md 9b): the company's own
 * settings. One row (`id` = 'default'); with no row, nothing is set.
 *
 * - `phone`: the one shared phone number (never a rep's), 10 US digits, set
 *   by an admin on Settings → "Company phone". Since unit 3.23 it is the
 *   `{company_phone}` in Hunza Khan's signature below. Null until set: the
 *   signature then leaves its phone line out.
 * - `signature` (unit 3.23, migration 0043; done rule sender-identity.md 2):
 *   Hunza Khan's signature, appended to every email the CRM sends, edited by
 *   an admin on Settings → "Email signature". Plain text, at most 500
 *   characters; `{company_phone}` in it is the `phone` above. Null until an
 *   admin saves one: the default in src/lib/signature.ts is used. Since 3.23
 *   the phone is signed under Hunza's name, not "ProperlyPR" alone.
 *   `signatureUpdatedAt` / `signatureUpdatedById`: the signature's last save
 *   (or put-back), kept apart from the phone's `updatedAt` / `updatedById`.
 */
export const companySettings = pgTable(
  "company_settings",
  {
    id: text("id").primaryKey(),
    phone: text("phone"),
    signature: text("signature"),
    signatureUpdatedAt: timestamp("signature_updated_at", { withTimezone: true }),
    signatureUpdatedById: uuid("signature_updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    check("company_settings_one", sql`${table.id} = 'default'`),
    check("company_settings_phone_digits", sql`${table.phone} IS NULL OR ${table.phone} ~ '^[0-9]{10}$'`),
    check("company_settings_signature_length", sql`${table.signature} IS NULL OR char_length(${table.signature}) BETWEEN 1 AND 500`),
  ],
);

/**
 * Unit 3.3 (migration 0046; done rules docs/done/lead-assignment.md 1-4): the
 * lead rotation, one row per person the assignment rules have a setting or a
 * history for (src/server/lead-rotation.ts). No row: the default.
 *
 * - `inRotation`: an admin's choice on Settings → "Lead rotation"; true in,
 *   false out ("on leave"). Null (or no row): the default, reps in and admins
 *   out. Only approved people ever receive a lead, whatever this says.
 * - `lastAssignedAt`: the instant the rules last gave them a lead; null if
 *   never. The rules give the next lead to whoever received one longest ago.
 * - `changedById` / `changedAt`: the last change to `inRotation`.
 */
export const leadRotation = pgTable("lead_rotation", {
  userId: uuid("user_id")
    .primaryKey()
    .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
  inRotation: boolean("in_rotation"),
  lastAssignedAt: timestamp("last_assigned_at", { withTimezone: true }),
  changedById: uuid("changed_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  changedAt: timestamp("changed_at", { withTimezone: true }),
  ...timestamps,
});

/**
 * Unit 3.3 (migration 0046): one row per lead the assignment rules gave
 * someone (`userId`), when (`createdAt`). The rotation card's "leads in the
 * last 30 days" and the rules' tie-break count these. Deleting the person or
 * the lead deletes its rows.
 */
export const ruleAssignments = pgTable(
  "rule_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [index("rule_assignments_user_created_idx").on(table.userId, table.createdAt)],
);

/**
 * Unit 4.1 (migration `0053`; done rule reporting.md 2): the probability of
 * each status, set by an admin on Settings → "Probability by status". One row
 * per status that has been saved; a status with no row uses its default from
 * src/lib/deal.ts (`DEFAULT_STATUS_PROBABILITIES`). Whole percent, 0 to 100.
 * A lead's probability is its status's row, read at display time, so a status
 * change or a change here moves every lead's weighted value with no write to
 * the lead. `updatedById` / `updatedAt`: who changed this status's % last.
 */
export const statusProbabilities = pgTable(
  "status_probabilities",
  {
    status: leadStatus("status").primaryKey(),
    percent: integer("percent").notNull(),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [check("status_probabilities_percent", sql`${table.percent} BETWEEN 0 AND 100`)],
);

/**
 * Unit 5.1 (migration 0036; done rule inbox-templates.md 1 and 2): who has
 * read which received email in the Sales inbox. Read/unread is per person:
 * one row per person and email once that person has opened it (or no row:
 * unread for them; `createdAt` is when they read it). "Mark unread" deletes
 * the row. Deleting the person or the email deletes their marks. Nothing else
 * is stored about the inbox: whether an email was answered is worked out from
 * `lead_emails` each time (a reply sent in the same Gmail thread after the
 * email arrived), so it can't drift.
 */
export const receivedEmailReads = pgTable(
  "received_email_reads",
  {
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    receivedEmailId: uuid("received_email_id")
      .notNull()
      .references((): AnyPgColumn => receivedEmails.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.receivedEmailId] }),
    // Deleting an email (its lead erased by `npm run db:wipe`) finds its marks by this.
    index("received_email_reads_email_idx").on(table.receivedEmailId),
  ],
);

/**
 * Unit 3.19a (migration 0044; done rules docs/done/company-calendar.md 1, 3
 * and 4): the company meetings calendar, one Google Calendar (Hunza's) that
 * an admin connects on Settings. Every meeting the CRM books goes on it, with
 * its account as organizer; reps connect nothing. It replaces unit 5.6's
 * per-person `calendar_connections` (migration 0044 drops that table, so
 * every rep's stored calendar permission is gone with the release).
 *
 * At most one row: `slot` is always 'company' (a check constraint) and
 * unique. Not tied to a user row, so it outlives any CRM account;
 * `connectedById` only says which admin connected it. The tokens are
 * encrypted at rest like the shared mailbox's (src/server/token-crypto.ts),
 * bound to the company calendar's own context, so the database alone gives no
 * usable token.
 *
 * - `googleEmail`: the Google account whose primary calendar holds the
 *   meetings (a verified properlypr.com Workspace address, checked against
 *   the ID token when it is connected). Meetings record it as their
 *   `organizerEmail`, so a meeting booked on an earlier account is never read
 *   with this one's token.
 * - `needsReconnect`: Google stopped accepting it (revoked, expired, a scope
 *   removed); booking is refused and Settings asks an admin to connect again.
 *   `lastError` is the last failure, one line, never a token.
 * Disconnecting deletes the row.
 */
export const companyCalendar = pgTable(
  "company_calendar",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Always 'company': there is never a second row. */
    slot: text("slot").notNull().default("company"),
    googleEmail: text("google_email").notNull(),
    googleSub: text("google_sub").notNull(),
    /** The scopes Google granted, space-separated, as it returned them. */
    scope: text("scope").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    accessTokenEnc: text("access_token_enc"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    /** The admin who connected it. */
    connectedById: uuid("connected_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    needsReconnect: boolean("needs_reconnect").notNull().default(false),
    lastError: text("last_error"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("company_calendar_one").on(table.slot),
    check("company_calendar_slot", sql`${table.slot} = 'company'`),
  ],
);

/**
 * Unit 6.5 (migration 0068; done rules docs/done/google-sheets.md 1 and 2):
 * each person's own Google Sheets connection, for Send to Google Sheet (a new
 * spreadsheet in their Drive, `drive.file`) and the import from a Sheet link
 * (`spreadsheets.readonly`). One row per person; `googleEmail` is one of
 * their own sign-in addresses (checked against the ID token when they
 * connect). The tokens are encrypted (src/server/token-crypto.ts) with a
 * context naming the person, so one person's token never decrypts as
 * another's. Disconnecting deletes the row and never revokes at Google (a
 * revoke would end every permission that account gave the CRM, the shared
 * mailbox's and calendar's included). `needsReconnect`: Google stopped
 * accepting it; Settings asks the person to connect again.
 */
export const googleSheetsConnections = pgTable(
  "google_sheets_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    googleEmail: text("google_email").notNull(),
    googleSub: text("google_sub").notNull(),
    /** The scopes Google granted, space-separated, as it returned them. */
    scope: text("scope").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    accessTokenEnc: text("access_token_enc"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    needsReconnect: boolean("needs_reconnect").notNull().default(false),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [uniqueIndex("google_sheets_connections_user").on(table.userId)],
);

/**
 * Unit 6.5 (migration 0068; done rule docs/done/google-sheets.md 3): the live
 * reporting Sheet, in social@properlypr.com's Drive (the user's decision). At
 * most one row (`slot` is always 'live'); the address is fixed by a check.
 *
 * - The refresh token is null while nobody is connected: disconnecting
 *   forgets the tokens but keeps the Sheet's id, link and the permissions the
 *   CRM granted, so connecting again goes on writing the same Sheet. Nothing
 *   is ever revoked at Google.
 * - `permissionIds`: `{ "<email>": "<Drive permission id>" }` for the editor
 *   permissions the CRM itself granted; the job removes only these (a
 *   permission someone added by hand in Google is left alone).
 * - `lastRefreshAt`: the last run that rewrote every tab; `lastError`: the
 *   last failure, one line, never a token.
 */
export const liveSheet = pgTable(
  "live_sheet",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slot: text("slot").notNull().default("live"),
    googleEmail: text("google_email").notNull(),
    googleSub: text("google_sub"),
    scope: text("scope"),
    refreshTokenEnc: text("refresh_token_enc"),
    accessTokenEnc: text("access_token_enc"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    needsReconnect: boolean("needs_reconnect").notNull().default(false),
    lastError: text("last_error"),
    spreadsheetId: text("spreadsheet_id"),
    spreadsheetUrl: text("spreadsheet_url"),
    permissionIds: jsonb("permission_ids").$type<Record<string, string>>().notNull().default({}),
    lastRefreshAt: timestamp("last_refresh_at", { withTimezone: true }),
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    /** The CRM user who connected it (signed in as social@properlypr.com). */
    connectedById: uuid("connected_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("live_sheet_one").on(table.slot),
    check("live_sheet_slot", sql`${table.slot} = 'live'`),
    check("live_sheet_account", sql`${table.googleEmail} = 'social@properlypr.com'`),
  ],
);

export const MEETING_STATUSES = ["scheduled", "cancelled"] as const;
export const MEETING_OUTCOMES = ["held", "no_show", "rescheduled"] as const;
export const MEETING_CANCELLED_BY = ["crm", "google"] as const;
/** Unit 3.19a: which calendar holds the meeting's event: the company calendar, or (before 3.19a) the rep's own. */
export const MEETING_CALENDARS = ["company", "rep"] as const;

/**
 * Unit 5.6 (migration 0038; done rules meetings.md 2–4): a meeting booked
 * from the CRM. One row per Google event (`organizerEmail`'s primary
 * calendar, `calendarEventId`).
 *
 * - Since unit 3.19a (migration 0044; company-calendar.md 1) every new
 *   meeting is on the company calendar (`calendar` 'company'):
 *   `organizerEmail` is the company calendar's Google account (the event's
 *   organizer) and `organizerId` is the person who booked it (the booking
 *   credit: Today, Meetings and the record show it to them). Meetings booked
 *   before 3.19a on a rep's own calendar are `calendar` 'rep': kept as
 *   records, their events untouched, no longer read or changed in Google
 *   (company-calendar.md 4, a known limit).
 * - Times are UTC instants (`startsAt`, `endsAt`); the lead's agreed time is
 *   set to `startsAt` when it is booked or moved.
 * - `guests`: the extra guests, lower case; the lead's own address is
 *   `leadEmail`. `leadResponse` is the lead's answer to the invite as Google
 *   last reported it (`needsAction`, `accepted`, `declined`, `tentative`).
 * - Cancelled from the CRM (`cancelledBy` `crm`) or in Google Calendar
 *   (`google`, read back by the meetings job). A cancellation read from
 *   Google is a question for the lead's rep (`cancelAnsweredAt` null until
 *   they say what to log); one made in the CRM is answered at once.
 * - `outcome` (held, no-show, rescheduled) is logged afterwards by the rep or an admin.
 * - `googleUpdated`: Google's `updated` stamp the CRM last read, so the job
 *   acts once per change.
 */
export const meetings = pgTable(
  "meetings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    /** Who booked it (since unit 3.19a; before, also the owner of the calendar it is on). */
    organizerId: uuid("organizer_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    /** The Google account whose calendar holds the event, the event's organizer (since 3.19a the company calendar's). */
    organizerEmail: text("organizer_email").notNull(),
    /** Unit 3.19a: 'company' (synced) or 'rep' (booked before 3.19a on the rep's own calendar; no longer synced). */
    calendar: text("calendar").$type<(typeof MEETING_CALENDARS)[number]>().notNull().default("company"),
    calendarEventId: text("calendar_event_id").notNull(),
    meetLink: text("meet_link"),
    htmlLink: text("html_link"),
    title: text("title").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    leadEmail: text("lead_email").notNull(),
    guests: text("guests").array().notNull().default(sql`'{}'::text[]`),
    leadResponse: text("lead_response"),
    status: text("status").$type<(typeof MEETING_STATUSES)[number]>().notNull().default("scheduled"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: text("cancelled_by").$type<(typeof MEETING_CANCELLED_BY)[number]>(),
    cancelledById: uuid("cancelled_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    cancelAnsweredAt: timestamp("cancel_answered_at", { withTimezone: true }),
    cancelAnsweredById: uuid("cancel_answered_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    outcome: text("outcome").$type<(typeof MEETING_OUTCOMES)[number]>(),
    outcomeAt: timestamp("outcome_at", { withTimezone: true }),
    outcomeById: uuid("outcome_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    googleUpdated: text("google_updated"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meetings_event").on(table.organizerEmail, table.calendarEventId),
    index("meetings_lead_idx").on(table.leadId, table.startsAt),
    index("meetings_organizer_idx").on(table.organizerId, table.startsAt),
    index("meetings_starts_idx").on(table.startsAt),
    check("meetings_status_known", sql`${table.status} IN ('scheduled', 'cancelled')`),
    check("meetings_outcome_known", sql`${table.outcome} IS NULL OR ${table.outcome} IN ('held', 'no_show', 'rescheduled')`),
    check("meetings_cancelled_by_known", sql`${table.cancelledBy} IS NULL OR ${table.cancelledBy} IN ('crm', 'google')`),
    check("meetings_cancelled_has_time", sql`(${table.status} = 'cancelled') = (${table.cancelledAt} IS NOT NULL)`),
    check("meetings_ends_after_start", sql`${table.endsAt} > ${table.startsAt}`),
    check("meetings_calendar_known", sql`${table.calendar} IN ('company', 'rep')`),
  ],
);

/**
 * Unit 4.5a (migration 0055; done rules docs/done/reporting.md 11–13): the
 * quotas an admin sets on Settings → "Goals and quotas", per rep and for the
 * team, with their history. A row is never edited or deleted by the app: a
 * change inserts a new row with the date it applies from
 * (`effectiveFrom`, an Eastern calendar date), so a past day, week or month
 * reads with the goal that applied then (`goalAt` in src/lib/goals.ts,
 * `goalFor` in src/server/goals.ts: the row with the latest `effectiveFrom`
 * on or before the date, then the latest `createdAt`, so two changes on the
 * same day leave the second one in force).
 *
 * - `scope` 'team' has no `userId`; 'rep' names the rep.
 * - `metric`: one of `GOAL_METRICS` (src/lib/goal-values.ts).
 * - `target`: a whole number (revenue in whole US dollars). Null: the goal
 *   was removed from that date ("No goal").
 * - `setById`: the admin who set it. Deleting the rep deletes their goals; a
 *   merge of two accounts moves them like every other reference.
 */
export const goals = pgTable(
  "goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: text("scope").$type<GoalScope>().notNull(),
    userId: uuid("user_id").references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    metric: text("metric").$type<GoalMetric>().notNull(),
    target: integer("target"),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    setById: uuid("set_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("goals_lookup_idx").on(table.metric, table.scope, table.userId, table.effectiveFrom),
    check("goals_scope_known", sql`${table.scope} IN ('team', 'rep')`),
    check(
      "goals_metric_known",
      sql`${table.metric} IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')`,
    ),
    check("goals_scope_user", sql`(${table.scope} = 'team') = (${table.userId} IS NULL)`),
    check("goals_target_positive", sql`${table.target} IS NULL OR ${table.target} > 0`),
  ],
);

/**
 * Unit 4.5a (migration 0055; reporting.md 13, "admins pick the default"): the
 * leaderboard's default metric, one row (id 'default'), set on Settings →
 * "Goals and quotas". No row: calls per day. Kept apart from
 * `company_settings`, whose `updatedAt` is the company phone's "last saved".
 */
export const goalSettings = pgTable(
  "goal_settings",
  {
    id: text("id").primaryKey(),
    leaderboardMetric: text("leaderboard_metric").$type<GoalMetric>().notNull().default("calls_per_day"),
    /**
     * Unit 4.5b (migration 0056; reporting.md 16, "admins can turn it off on
     * Settings"): the team's celebration notifications. No row: on.
     */
    celebrationsEnabled: boolean("celebrations_enabled").notNull().default(true),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    check("goal_settings_one", sql`${table.id} = 'default'`),
    check(
      "goal_settings_metric_known",
      sql`${table.leaderboardMetric} IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')`,
    ),
  ],
);

/**
 * Unit 4.5b (migration 0056; reporting.md 15, "a reduced quota for a rep's
 * first N weeks, set by the admin"): ramp goals. One row per rep and metric
 * of a ramp an admin set on Settings → "Goals and quotas". While a date is
 * in [`startsOn`, `endsOn`) the row's `target` is that rep's goal for the
 * metric (`goalFor` in src/server/goals.ts), in place of the normal goal in
 * `goals`; before and after, the normal goal applies. Kept apart from
 * `goals` so the normal history stays what admins set and needs no special
 * case after a ramp ends.
 *
 * - `weeks`: the length the admin chose ("week 2 of 6"); `endsOn` starts as
 *   `startsOn` + 7 × `weeks` (exclusive) and is only ever moved earlier: an
 *   admin ending the ramp, or a new ramp for the same rep and metric
 *   replacing it, sets `endsOn` to that day (`endedAt`, `endedById`), so
 *   the days before it still read with the ramp they had. A new ramp dated
 *   in the past replaces the old one from its own start, so those past days
 *   then read with the new ramp.
 * - A row is never deleted by the app.
 */
export const goalRamps = pgTable(
  "goal_ramps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    metric: text("metric").$type<GoalMetric>().notNull(),
    target: integer("target").notNull(),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }).notNull(),
    weeks: integer("weeks").notNull(),
    setById: uuid("set_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedById: uuid("ended_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("goal_ramps_lookup_idx").on(table.userId, table.metric, table.startsOn),
    check(
      "goal_ramps_metric_known",
      sql`${table.metric} IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')`,
    ),
    check("goal_ramps_target_positive", sql`${table.target} > 0`),
    check("goal_ramps_weeks_range", sql`${table.weeks} BETWEEN 1 AND 26`),
    check("goal_ramps_dates", sql`${table.endsOn} >= ${table.startsOn} AND ${table.endsOn} <= ${table.startsOn} + 7 * ${table.weeks}`),
  ],
);

/**
 * Unit 4.5b (migration 0056; reporting.md 14): contests. An admin creates one
 * on Settings → "Contests" (name, one of the four goal metrics, start and end
 * Eastern dates, inclusive, at most 92 days, and its participants in
 * `contest_participants`). It can be edited until it starts, and cancelled
 * (kept, `cancelledAt`) before it ends. After the end date the first read
 * (US Eastern) freezes the final standings in `result` with `endedAt`, once
 * (a conditional update), so the history reads the same for ever; no job.
 */
export const contests = pgTable(
  "contests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    metric: text("metric").$type<GoalMetric>().notNull(),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }).notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledById: uuid("cancelled_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    result: jsonb("result").$type<ContestResult>(),
    ...timestamps,
  },
  (table) => [
    index("contests_ends_on_idx").on(table.endsOn),
    check(
      "contests_metric_known",
      sql`${table.metric} IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')`,
    ),
    check("contests_dates", sql`${table.endsOn} >= ${table.startsOn} AND ${table.endsOn} - ${table.startsOn} <= 91`),
    check("contests_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 80`),
  ],
);

/** Unit 4.5b: who is in a contest (approved reps when it was saved). */
export const contestParticipants = pgTable(
  "contest_participants",
  {
    contestId: uuid("contest_id")
      .notNull()
      .references((): AnyPgColumn => contests.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.contestId, table.userId] }), index("contest_participants_user_idx").on(table.userId)],
);

export type Goal = typeof goals.$inferSelect;

// --- Comments with @mentions (unit 3.5; docs/architecture.md, "Comments and mentions (unit 3.5)") ---

/**
 * Unit 3.5 (migration 0047; done rules `docs/done/comments.md`): comments on
 * a lead, shown on its timeline. A comment never changes the lead (rule 6):
 * nothing here touches `leads`, and writing one doesn't bump its `version`.
 *
 * - `body`: plain text as written, line breaks kept (`\n`), each mention a
 *   `<@user-uuid>` token (src/lib/comments.ts). CHECK 1..2000 characters
 *   (`COMMENT_MAX_LENGTH`).
 * - `mentions`: the ids in the body's tokens, once each (at most 20, CHECK).
 *   While the comment isn't removed, each of them may open the lead
 *   read-only (rule 4; `mentionAccess` in src/server/comments.ts).
 * - `authorId`: who wrote it (set null if that user is removed; shown as
 *   "Former user"). Only the author edits it (`editedAt`).
 * - `deletedAt` / `deletedById`: removed by its author or an admin (soft
 *   delete; the timeline shows "comment removed", and its mentions no longer
 *   give access).
 */
export const leadComments = pgTable(
  "lead_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    mentions: uuid("mentions").array().notNull().default(sql`'{}'::uuid[]`),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedById: uuid("deleted_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    index("lead_comments_lead_idx").on(table.leadId, table.createdAt),
    // Rule 4's question ("does a live comment on this lead mention this person?") reads the mentions array.
    index("lead_comments_mentions_idx").using("gin", table.mentions).where(sql`${table.deletedAt} IS NULL`),
    check("lead_comments_body_length", sql`char_length(${table.body}) BETWEEN 1 AND 2000`),
    check("lead_comments_mentions_max", sql`cardinality(${table.mentions}) <= 20`),
  ],
);

export type LeadComment = typeof leadComments.$inferSelect;

/**
 * Unit 3.6 (migration 0050; done rules `docs/done/files.md`): a file on a
 * lead. The bytes are in the storage driver (src/server/file-storage.ts: the
 * private S3 bucket, or `.data/files/` without the S3 variables) under
 * `storageKey` (`leads/<leadId>/<fileId>`, never any user text); this row is
 * the metadata (rule 1).
 *
 * - `originalName`: the name as the browser sent it (rule 6: stored as
 *   given); `displayName`: sanitised for display (src/lib/files.ts).
 * - `contentType`: the type sniffed from the bytes (src/server/file-sniff.ts),
 *   never the browser's claim.
 * - `organizationId`: the lead's organization, so a later organization view
 *   can list files without a join through leads.
 * - Removal is soft (rule 4): `deletedAt`/`deletedById`; the purge job
 *   (`files.purge`) deletes the object 30 days later and sets `purgedAt`.
 *   `purgeLeadFiles` does the same at once for a lead purged from Trash.
 */
export const leadFiles = pgTable(
  "lead_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => organizations.id, { onDelete: "cascade" }),
    uploadedById: uuid("uploaded_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    originalName: text("original_name").notNull(),
    displayName: text("display_name").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    contentType: text("content_type").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedById: uuid("deleted_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    purgedAt: timestamp("purged_at", { withTimezone: true }),
  },
  (table) => [
    index("lead_files_lead_idx").on(table.leadId, table.createdAt),
    uniqueIndex("lead_files_storage_key").on(table.storageKey),
    index("lead_files_purge_idx").on(table.deletedAt).where(sql`${table.deletedAt} IS NOT NULL AND ${table.purgedAt} IS NULL`),
    check("lead_files_size_range", sql`${table.sizeBytes} > 0 AND ${table.sizeBytes} <= 26214400`),
    check("lead_files_purged_after_delete", sql`${table.purgedAt} IS NULL OR ${table.deletedAt} IS NOT NULL`),
  ],
);

export type LeadFile = typeof leadFiles.$inferSelect;

/**
 * Unit 6.3 (migration 0063; done rule `docs/done/platform.md` 7): the global
 * audit log. One row per change made through the CRM, written by `audit()`
 * (src/server/audit.ts) inside the same transaction as the change, so a
 * change and its row commit or roll back together. Kept forever: nothing
 * deletes rows (a trigger from 0063 refuses DELETE, TRUNCATE and any UPDATE
 * other than `actor_id`, which a removed user's foreign key sets to null and
 * an account merge moves to the kept account).
 *
 * - `at`: when (UTC; shown in US Eastern), the statement's clock time, so
 *   the rows of one transaction keep their order. Rows are immutable, so
 *   there is no `created_at`/`updated_at` pair: `at` is both.
 * - `actorId` / `actorLabel`: who. `actorLabel` is copied at the time
 *   ("Sehar Ali (sehar@properlypr.com)", or `system:justcall`,
 *   `system:n8n (Prospect research)` for an integration), so the row still
 *   reads after the person is renamed or removed.
 * - `action`: what, a dotted name from `AUDIT_ACTIONS` (src/lib/audit.ts):
 *   `lead.status_changed`, `settings.signature_changed`, `sign_in`, ...
 * - `targetType` / `targetId` / `targetLabel`: which record. `targetId` is
 *   text (a uuid, or a settings key such as `follow_up_times`) and has no
 *   foreign key, so the row outlives the record.
 * - `before` / `after`: only the fields that changed, each value at most
 *   2,000 characters; never tokens, secrets, hashes, email bodies or file
 *   bytes (`cleanAuditValue`).
 * - `details`: anything else worth keeping (counts, the organization of a
 *   lead, the reason given).
 * - `source`: `app` (a person in the CRM), `api` (an integration's request),
 *   `job` (a scheduled job), `webhook`, `sign_in`.
 * - `requestId`: ties the rows of one bulk action to its `bulk` row.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // clock_timestamp(), not now(): rows written in one transaction keep the order they were written in.
    at: timestamp("at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    actorId: uuid("actor_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    actorLabel: text("actor_label").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    targetLabel: text("target_label").notNull().default(""),
    before: jsonb("before").$type<Record<string, unknown>>(),
    after: jsonb("after").$type<Record<string, unknown>>(),
    details: jsonb("details").$type<Record<string, unknown>>(),
    source: text("source").notNull().default("app"),
    requestId: uuid("request_id"),
  },
  (table) => [
    index("audit_log_at_idx").on(table.at.desc(), table.id.desc()),
    index("audit_log_actor_idx").on(table.actorId, table.at.desc()),
    index("audit_log_target_idx").on(table.targetType, table.targetId, table.at.desc()),
    index("audit_log_action_idx").on(table.action, table.at.desc()),
    index("audit_log_request_idx").on(table.requestId).where(sql`${table.requestId} IS NOT NULL`),
  ],
);

export type AuditLogRow = typeof auditLog.$inferSelect;

// --- Tags (unit 3.4b; done rule duplicates.md 6; docs/architecture.md, "Merge and tags (unit 3.4b)") ---

/**
 * A tag admins create on Settings: a name (unique whatever its case) and a
 * colour from the fixed palette (`TAG_COLORS`, src/lib/tags.ts; the CHECK
 * below lists the same keys). Deleting one removes it from every lead
 * (`lead_tags` cascades).
 */
export const tags = pgTable(
  "tags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("tags_name_unique").on(sql`lower(${table.name})`),
    check("tags_name_length", sql`char_length(btrim(${table.name})) between 1 and 40`),
    check(
      "tags_color_known",
      sql`${table.color} IN ('slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink')`,
    ),
  ],
);

/**
 * The tags on a lead (unit 3.4b): one row per lead and tag, who added it and
 * when. Anyone who may edit the lead adds or removes them; a merge gives the
 * survivor the union of both leads' tags (src/server/merge.ts).
 */
export const leadTags = pgTable(
  "lead_tags",
  {
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references((): AnyPgColumn => tags.id, { onDelete: "cascade" }),
    addedById: uuid("added_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.leadId, table.tagId] }), index("lead_tags_tag_idx").on(table.tagId)],
);

// --- Workflow rules (unit 6.1; docs/architecture.md, "Workflow rules (unit 6.1)") ---

/**
 * An admin-made "when … then …" rule (done rules docs/done/platform.md 1-3).
 * Shapes of the JSON columns are in src/lib/workflow-rules.ts, which checks
 * them on every save; the engine (src/server/workflow-rules.ts) reads them
 * again defensively.
 *
 * - `triggerKind`: `status_changed` (`triggerValue` a status, or null for any
 *   status), `rep_assigned` (`triggerValue` a user id, or null for anyone),
 *   `lead_reopened` (`triggerValue` null).
 * - `conditions`: `{ workTab?, industry?, state?, tagId? }`, all optional, all
 *   must match.
 * - `actions`: one to `WORKFLOW_ACTION_MAX` of notify / task / add_tag /
 *   remove_tag. Never a status, rep or do-not-call change, never email or text.
 * - `enabled`: false is "paused": the engine skips it.
 * - `position`: the order the engine runs rules in (and the Settings list).
 */
export const workflowRules = pgTable(
  "workflow_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    triggerKind: text("trigger_kind").$type<WorkflowTriggerKind>().notNull(),
    triggerValue: text("trigger_value"),
    conditions: jsonb("conditions").$type<WorkflowConditions>().notNull().default({}),
    actions: jsonb("actions").$type<WorkflowAction[]>().notNull(),
    position: integer("position").notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    index("workflow_rules_position_idx").on(table.position),
    check("workflow_rules_name_length", sql`char_length(btrim(${table.name})) between 1 and 80`),
    check("workflow_rules_trigger_known", sql`${table.triggerKind} IN ('status_changed', 'rep_assigned', 'lead_reopened')`),
    check("workflow_rules_reopened_no_value", sql`${table.triggerKind} <> 'lead_reopened' OR ${table.triggerValue} IS NULL`),
    check(
      "workflow_rules_actions_list",
      sql`jsonb_typeof(${table.actions}) = 'array' AND jsonb_array_length(${table.actions}) BETWEEN 1 AND 10`,
    ),
  ],
);

/**
 * One row per rule that ran for one change on one lead (unit 6.1, done rule
 * platform.md 3): the unique index on (rule, history row) is the guard that
 * the same change never fires the same rule twice, whatever retries or bulk
 * paths do. `historyId` is the timeline row the triggering change wrote.
 * `actionsDone`: what each action did or why it was skipped (the Settings
 * card's "Runs"). `createdAt` is when it ran. Deleting the rule, the lead or
 * the row deletes the run.
 */
export const workflowRuleRuns = pgTable(
  "workflow_rule_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ruleId: uuid("rule_id")
      .notNull()
      .references((): AnyPgColumn => workflowRules.id, { onDelete: "cascade" }),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    historyId: uuid("history_id")
      .notNull()
      .references((): AnyPgColumn => leadStatusHistory.id, { onDelete: "cascade" }),
    actionsDone: jsonb("actions_done").$type<WorkflowActionDone[]>().notNull().default([]),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("workflow_rule_runs_once").on(table.ruleId, table.historyId),
    index("workflow_rule_runs_rule_idx").on(table.ruleId, table.createdAt),
  ],
);

export type WorkflowRuleRow = typeof workflowRules.$inferSelect;
export type WorkflowRuleRunRow = typeof workflowRuleRuns.$inferSelect;

/**
 * Unit 3.11 (migration `0065_call_scripts`; docs/done/call-scripts.md): the
 * call scripts admins write on Settings. Each applies to the default for
 * first calls (`applies_to = 'first_call'`, at most one) or to one follow-up
 * step that involves a call (`applies_to = 'step'`, `track_kind` and
 * `step_key`, unique per pair). `step_key` is the 0-based step index as text,
 * or Nurture's bucket "30" / "60" / "90" (`scriptStepKey`, src/lib/call-scripts.ts).
 * `questions` keep their ids when edited, so a sheet's ticks keep pointing at them.
 */
export const callScripts = pgTable(
  "call_scripts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    appliesTo: text("applies_to").$type<"first_call" | "step">().notNull(),
    trackKind: text("track_kind").$type<(typeof LEAD_TRACK_KINDS)[number]>(),
    stepKey: text("step_key"),
    opener: text("opener").notNull().default(""),
    questions: jsonb("questions").$type<{ id: string; text: string }[]>().notNull().default([]),
    objections: jsonb("objections").$type<{ objection: string; answer: string }[]>().notNull().default([]),
    position: integer("position").notNull().default(0),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    updatedById: uuid("updated_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("call_scripts_one_default").on(table.appliesTo).where(sql`${table.appliesTo} = 'first_call'`),
    uniqueIndex("call_scripts_step_unique").on(table.trackKind, table.stepKey).where(sql`${table.appliesTo} = 'step'`),
    index("call_scripts_position_idx").on(table.position),
    check("call_scripts_name_length", sql`char_length(btrim(${table.name})) between 1 and 80`),
    check(
      "call_scripts_applies_to_known",
      sql`(${table.appliesTo} = 'first_call' AND ${table.trackKind} IS NULL AND ${table.stepKey} IS NULL) OR (${table.appliesTo} = 'step' AND ${table.trackKind} IN ('no_answer', 'callback', 'email', 'nurture', 'meeting', 'missed_meeting') AND ${table.stepKey} IS NOT NULL)`,
    ),
  ],
);

/**
 * Unit 3.11: a rep's tick sheet for one call: which of the script's questions
 * they asked. No `calls` row exists during a call (only JustCall's webhook
 * makes one, after it), so the sheet is kept by lead, person and the
 * dialer's call id (`call_sid`; null when ticked on the record, for a call
 * the CRM can't see live) and attached to the call (`call_id`) when the
 * webhook lands or the next tick after it: by call id, else by time (the
 * 2-minute slack, src/server/call-scripts.ts). `script_snapshot` is the
 * script as it was shown (name, step, the questions' text), since admins
 * edit scripts later; `ticked` holds question ids from that snapshot.
 */
export const callScriptSheets = pgTable(
  "call_script_sheets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references((): AnyPgColumn => leads.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    callSid: text("call_sid"),
    callId: uuid("call_id").references((): AnyPgColumn => calls.id, { onDelete: "set null" }),
    scriptId: uuid("script_id").references((): AnyPgColumn => callScripts.id, { onDelete: "set null" }),
    scriptSnapshot: jsonb("script_snapshot")
      .$type<{ scriptName: string; stepLabel: string; questions: { id: string; text: string }[] }>()
      .notNull(),
    ticked: jsonb("ticked").$type<string[]>().notNull().default([]),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [
    index("call_script_sheets_lead_idx").on(table.leadId, table.startedAt),
    index("call_script_sheets_call_sid_idx").on(table.callSid),
    index("call_script_sheets_call_idx").on(table.callId),
  ],
);

export type CallScript = typeof callScripts.$inferSelect;
export type CallScriptSheet = typeof callScriptSheets.$inferSelect;

// --- Call scoring (unit 4.6; docs/done/call-scoring.md; docs/architecture.md, "Call scoring (unit 4.6)") ---

/** What `call_scores.sent` records about the request that went to Anthropic for a call (never the text itself). */
export interface CallScoreSent {
  /** `calls.ai_report_at` of the transcript sent (which JustCall report it was). */
  transcriptAt: string | null;
  /** Utterances sent, and whether the middle of a long call was left out. */
  transcriptLines: number;
  truncated: boolean;
  /** Where the questions came from: the rep's tick sheet on the call, the script that applied, or none. */
  scriptSource: "sheet" | "script" | "none";
  scriptName: string | null;
  questionIds: string[];
  /** How many of the script's objections were listed (their names only, never the script's answers). */
  objections: number;
}

/**
 * Unit 4.6 (migration `0069_call_scores`, `0061` on the unit branch; done rules docs/done/call-scoring.md
 * 1-5): Claude's coaching read of one JustCall call, made by the
 * `call_score.make` job (src/server/call-scoring.ts) once the call's
 * transcript (`calls.ai_transcript`) has arrived. One row per call
 * (`call_id` unique; inserting the row is the job's claim, so two runs never
 * both send a call). Nothing on the lead changes: this table is the only
 * thing the job writes.
 *
 * - `leadId`, `userId`: the call's lead and agent when it was scored (set
 *   null if either is deleted); Sales Analytics counts by `userId`.
 * - `status`: `pending` (claimed, or waiting to be tried again), `done`,
 *   `failed` (three attempts failed; `error` says why), `skipped` (the
 *   transcript was under 20 words; `error` "too short to score"; nothing was sent).
 * - `summary`, `objections` (`[{ objection, how_it_was_handled }]`),
 *   `questions` (`[{ id, text, asked, evidence }]`, the script's questions)
 *   with `questionsAsked` / `questionsTotal`, `scriptSource` and
 *   `scriptName`: Claude's answer, read and capped.
 * - `talkSeconds`, `listenSeconds`, `talkRatio` (the rep's share of the
 *   speaking, 0-1), `talkBasis` (`timing` from the utterances' start and end,
 *   or `words` when some have no timing), `repSpeaker`: computed in code from
 *   the transcript; Claude only says which speaker number is the rep. All
 *   null when that can't be told.
 * - `model`, `attempts`, `sent` / `sentAt` (what went to Anthropic and when),
 *   `scoredAt`, `error`, `claimToken` / `claimedAt` (the run asking now; a
 *   stale claim may be retaken).
 */
export const callScores = pgTable(
  "call_scores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    callId: uuid("call_id")
      .notNull()
      .references((): AnyPgColumn => calls.id, { onDelete: "cascade" }),
    leadId: uuid("lead_id").references((): AnyPgColumn => leads.id, { onDelete: "set null" }),
    userId: uuid("user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    status: text("status").$type<"pending" | "done" | "failed" | "skipped">().notNull().default("pending"),
    summary: text("summary"),
    objections: jsonb("objections").$type<{ objection: string; how_it_was_handled: string }[]>().notNull().default([]),
    questions: jsonb("questions").$type<{ id: string; text: string; asked: boolean; evidence?: string }[]>().notNull().default([]),
    questionsAsked: integer("questions_asked").notNull().default(0),
    questionsTotal: integer("questions_total").notNull().default(0),
    scriptSource: text("script_source").$type<"sheet" | "script" | "none">(),
    scriptName: text("script_name"),
    talkSeconds: integer("talk_seconds"),
    listenSeconds: integer("listen_seconds"),
    talkRatio: numeric("talk_ratio", { precision: 5, scale: 4, mode: "number" }),
    talkBasis: text("talk_basis").$type<"timing" | "words">(),
    repSpeaker: integer("rep_speaker"),
    model: text("model"),
    attempts: integer("attempts").notNull().default(0),
    sent: jsonb("sent").$type<CallScoreSent>(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    scoredAt: timestamp("scored_at", { withTimezone: true }),
    error: text("error"),
    claimToken: uuid("claim_token"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("call_scores_call").on(table.callId),
    index("call_scores_user_idx").on(table.userId),
    index("call_scores_lead_idx").on(table.leadId),
    check("call_scores_status_known", sql`${table.status} IN ('pending', 'done', 'failed', 'skipped')`),
    check("call_scores_attempts", sql`${table.attempts} BETWEEN 0 AND 3`),
    check("call_scores_questions_counted", sql`${table.questionsAsked} >= 0 AND ${table.questionsAsked} <= ${table.questionsTotal}`),
    check("call_scores_talk_ratio_range", sql`${table.talkRatio} IS NULL OR (${table.talkRatio} >= 0 AND ${table.talkRatio} <= 1)`),
    check("call_scores_script_source_known", sql`${table.scriptSource} IS NULL OR ${table.scriptSource} IN ('sheet', 'script', 'none')`),
    check("call_scores_talk_basis_known", sql`${table.talkBasis} IS NULL OR ${table.talkBasis} IN ('timing', 'words')`),
  ],
);

export type CallScore = typeof callScores.$inferSelect;

export type Tag = typeof tags.$inferSelect;
export type LeadTag = typeof leadTags.$inferSelect;

// --- Full export (unit 6.4; docs/architecture.md, "Full export (unit 6.4)") ---

/**
 * One full export: every table as CSV in a zip (done rule platform.md 8),
 * built by the `exports.build` job (src/server/data-export.ts).
 *
 * - `status`: `requested` (waiting for the job), `running` (the job is
 *   writing it; `lockedUntil` is its lease, renewed after every batch, so a
 *   run that died is found and failed), `done` or `failed` (`error`).
 * - Progress while it runs: `tablesDone` of `tableCount`, `currentTable`,
 *   `rowCount` and `bytes` so far.
 * - `storageKey`: `exports/<id>.zip`, on local disk under `.data/exports/` or
 *   in the 3.6 bucket (the same choice as files). `expiresAt` is 7 days after
 *   it finished; the `exports.purge` job deletes the zip then and sets
 *   `purgedAt` (the row stays as history).
 * - `publicUrl`: the CRM's address when it was asked for, so the job (which
 *   has no request) can write absolute download links into files.csv.
 * - At most one export is requested or running at a time: the partial unique
 *   index `data_exports_one_active`.
 */
export const dataExports = pgTable(
  "data_exports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestedById: uuid("requested_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    status: text("status").notNull().default("requested"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    tablesDone: integer("tables_done").notNull().default(0),
    tableCount: integer("table_count").notNull().default(0),
    currentTable: text("current_table"),
    rowCount: bigint("row_count", { mode: "number" }).notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    error: text("error"),
    storageKey: text("storage_key"),
    publicUrl: text("public_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    /**
     * Unit 6.5 (migration 0068; google-sheets.md rule 1): where the export
     * goes. `zip` (6.4's zip of CSVs, the default) or `sheet`: one Google
     * Sheet in the requesting admin's Drive, one tab per table, made with
     * their own Google Sheets connection; its link is `sheetUrl`. A Sheet
     * export has no zip, no `storageKey` and no `expiresAt` (it stays in
     * their Drive).
     */
    target: text("target").notNull().default("zip"),
    sheetUrl: text("sheet_url"),
    ...timestamps,
  },
  (table) => [
    check("data_exports_target_known", sql`${table.target} IN ('zip', 'sheet')`),
    index("data_exports_created_idx").on(table.createdAt),
    uniqueIndex("data_exports_one_active").on(sql`(true)`).where(sql`${table.status} IN ('requested', 'running')`),
    check("data_exports_status_known", sql`${table.status} IN ('requested', 'running', 'done', 'failed')`),
  ],
);

export type DataExport = typeof dataExports.$inferSelect;

// --- Public read API and webhooks (unit 6.2; docs/api.md, docs/architecture.md "Public API and webhooks (unit 6.2)") ---

/**
 * Unit 6.2 (done rule platform.md 4): keys for the read-only `/api/v1/...`
 * API, made and revoked by an admin on Settings → API keys, the same shape as
 * `n8n_keys`. Only a SHA-256 hash of the key is stored; the whole key is shown
 * once. `keyPrefix` (the first characters) tells keys apart. A revoked key is
 * kept so its requests in `api_requests` still name it. `lastUsedAt` is
 * written at most once a minute per key.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** SHA-256 of the whole key, hex. */
    keyHash: text("key_hash").notNull().unique(),
    /** The first characters of the key ("ppr_AbCdEfGh"), for display. */
    keyPrefix: text("key_prefix").notNull(),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: uuid("revoked_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("api_keys_created_idx").on(table.createdAt)],
);

/**
 * Unit 6.2 (done rule platform.md 5, "every call logged with the key"): one
 * row per request to `/api/v1/...`. `keyId` is null for a request without a
 * valid key. `path` is the path and query string as asked (at most 500
 * characters). Kept 30 days (the `api.purge` job).
 */
export const apiRequests = pgTable(
  "api_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    keyId: uuid("key_id").references((): AnyPgColumn => apiKeys.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status").notNull(),
    /** How long the answer took, in milliseconds. */
    ms: integer("ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("api_requests_key_idx").on(table.keyId, table.createdAt),
    index("api_requests_created_idx").on(table.createdAt),
  ],
);

/** Unit 6.2: the events a webhook can subscribe to (docs/api.md). */
export const WEBHOOK_EVENTS = [
  "lead.created",
  "lead.status_changed",
  "lead.rep_assigned",
  "call.logged",
  "email.reply_received",
] as const;

/**
 * Unit 6.2 (done rule platform.md 6): a URL an admin registered on Settings →
 * Webhooks, with the events it gets. `secretEncrypted` is the signing secret,
 * AES-256-GCM under a key derived from AUTH_SECRET (src/server/token-crypto.ts),
 * bound to the webhook's id; `secretPrefix` is its first characters, for
 * display. A paused webhook (`active` false) gets no new events, and its
 * pending deliveries wait.
 */
export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    url: text("url").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    secretPrefix: text("secret_prefix").notNull(),
    events: text("events").array().notNull(),
    active: boolean("active").notNull().default(true),
    createdById: uuid("created_by_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [check("webhooks_url_http", sql`${table.url} ~* '^https?://'`)],
);

/**
 * Unit 6.2: one event for one webhook. Written in the same transaction as the
 * change it announces (src/server/webhooks.ts, `enqueueWebhookEventInTx`), or
 * by Send test; posted by the `webhooks.deliver` job outside any transaction.
 *
 * - `eventId`: the payload's `id`, the same for every webhook that got the
 *   event (receivers can drop repeats by it).
 * - `status`: `pending` (to be tried at `nextAt`), `delivered` (a 2xx) or
 *   `failed` (no 2xx within 24 hours of `createdAt`, or a test that failed).
 * - `attempts`, `lastAttemptAt`, `responseStatus` (null when no answer:
 *   timeout, refused connection), `responseBody` (the first 500 characters),
 *   `lastError` (why, in words, when there was no 2xx).
 * - `lockedUntil`: a sender holds it while posting, so two senders (the
 *   timer and Retry now) never post it at once.
 * Kept 30 days (the `api.purge` job).
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references((): AnyPgColumn => webhooks.id, { onDelete: "cascade" }),
    eventId: uuid("event_id").notNull(),
    event: text("event").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    test: boolean("test").notNull().default(false),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAt: timestamp("next_at", { withTimezone: true }),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("webhook_deliveries_webhook_idx").on(table.webhookId, table.createdAt),
    index("webhook_deliveries_due_idx").on(table.nextAt).where(sql`${table.status} = 'pending'`),
    index("webhook_deliveries_created_idx").on(table.createdAt),
    check("webhook_deliveries_status_known", sql`${table.status} IN ('pending', 'delivered', 'failed')`),
  ],
);

export type ApiKey = typeof apiKeys.$inferSelect;
export type ApiRequest = typeof apiRequests.$inferSelect;
export type Webhook = typeof webhooks.$inferSelect;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type CompanyCalendar = typeof companyCalendar.$inferSelect;
export type Meeting = typeof meetings.$inferSelect;
export type ReceivedEmailRead = typeof receivedEmailReads.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type ReceivedEmail = typeof receivedEmails.$inferSelect;
export type ScheduledJob = typeof scheduledJobs.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type LeadTrack = typeof leadTracks.$inferSelect;
export type FollowUpSettingsRow = typeof followUpSettings.$inferSelect;
export type OutreachLogRow = typeof outreachLog.$inferSelect;
export type LeadEmailMessage = typeof leadEmailMessages.$inferSelect;
export type SharedMailbox = typeof sharedMailbox.$inferSelect;
export type LeadEmail = typeof leadEmails.$inferSelect;
export type InstantlyCampaignRep = typeof instantlyCampaignReps.$inferSelect;
export type LeadCampaign = typeof leadCampaigns.$inferSelect;
export type OutreachRemoval = typeof outreachRemovals.$inferSelect;
export type InstantlyWebhook = typeof instantlyWebhooks.$inferSelect;
export type InstantlyWebhookEvent = typeof instantlyWebhookEvents.$inferSelect;
export type N8nKey = typeof n8nKeys.$inferSelect;
export type N8nPushLogRow = typeof n8nPushLog.$inferSelect;
export type Call = typeof calls.$inferSelect;
export type JustCallWebhookEvent = typeof justcallWebhookEvents.$inferSelect;

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
export type Lead = typeof leads.$inferSelect;
export type NewLead = typeof leads.$inferInsert;
export type LeadStatusHistoryRow = typeof leadStatusHistory.$inferSelect;
export type ImportBatch = typeof importBatches.$inferSelect;
export type ReviewItem = typeof reviewItems.$inferSelect;
