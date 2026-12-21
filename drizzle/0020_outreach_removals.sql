ALTER TYPE "public"."history_kind" ADD VALUE 'outreach_removed';--> statement-breakpoint
ALTER TYPE "public"."history_source" ADD VALUE 'crm';--> statement-breakpoint
ALTER TYPE "public"."review_reason" ADD VALUE 'removal_failed';--> statement-breakpoint
CREATE TABLE "outreach_removals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"target" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"result" jsonb,
	"requested_by_id" uuid,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_removals_target_known" CHECK ("outreach_removals"."target" IN ('justcall', 'instantly')),
	CONSTRAINT "outreach_removals_reason_known" CHECK ("outreach_removals"."reason" IN ('do_not_call', 'paused', 'trashed', 'do_not_email', 'email_not_allowed')),
	CONSTRAINT "outreach_removals_status_known" CHECK ("outreach_removals"."status" IN ('queued', 'running', 'done', 'failed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "outreach_removals" ADD CONSTRAINT "outreach_removals_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_removals" ADD CONSTRAINT "outreach_removals_requested_by_id_users_id_fk" FOREIGN KEY ("requested_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outreach_removals_lead_idx" ON "outreach_removals" USING btree ("lead_id","target","created_at");--> statement-breakpoint
CREATE INDEX "outreach_removals_created_idx" ON "outreach_removals" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "outreach_removals_due_idx" ON "outreach_removals" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_removals_active_unique" ON "outreach_removals" USING btree ("lead_id","target") WHERE "outreach_removals"."status" in ('queued', 'running');