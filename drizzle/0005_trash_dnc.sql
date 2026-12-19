ALTER TYPE "public"."history_kind" ADD VALUE 'trashed';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'restored';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'dnc_cleared';--> statement-breakpoint
ALTER TABLE "lead_status_history" ADD COLUMN "marks_do_not_call" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "deleted_by_id" uuid;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "deleted_by_id" uuid;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_deleted_by_id_users_id_fk" FOREIGN KEY ("deleted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_deleted_by_id_users_id_fk" FOREIGN KEY ("deleted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Hand-written backfill (unit 1.7): the entries that marked existing do-not-call
-- leads before this column existed: a change to the status Do not call, or the
-- CSV import's "Marked do not call ..." note.
UPDATE "lead_status_history" SET "marks_do_not_call" = true
WHERE "lead_id" IN (SELECT "id" FROM "leads" WHERE "do_not_call" = true)
  AND (("kind" = 'status_change' AND "to_status" = 'do_not_call') OR "note" ILIKE '%marked do not call%');