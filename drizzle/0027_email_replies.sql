ALTER TYPE "public"."history_kind" ADD VALUE 'email_received';--> statement-breakpoint
ALTER TYPE "public"."history_source" ADD VALUE 'mailbox';--> statement-breakpoint
ALTER TYPE "public"."review_reason" ADD VALUE 'email_unmatched';--> statement-breakpoint
ALTER TYPE "public"."review_reason" ADD VALUE 'email_set_aside';--> statement-breakpoint
CREATE TABLE "mailbox_failures" (
	"gmail_message_id" text PRIMARY KEY NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_failed_at" timestamp with time zone,
	"set_aside_at" timestamp with time zone,
	"review_item_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_failures_count" CHECK ("mailbox_failures"."failures" >= 0)
);
--> statement-breakpoint
CREATE TABLE "mailbox_sync" (
	"id" text PRIMARY KEY NOT NULL,
	"history_id" text,
	"last_checked_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"read_lost_mailbox_id" uuid,
	"read_lost_at" timestamp with time zone,
	"read_lost_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailbox_sync_one" CHECK ("mailbox_sync"."id" = 'shared')
);
--> statement-breakpoint
CREATE TABLE "received_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"gmail_message_id" text NOT NULL,
	"gmail_thread_id" text NOT NULL,
	"lead_id" uuid,
	"history_id" uuid,
	"review_item_id" uuid,
	"rfc_message_id" text,
	"references" text,
	"from_name" text,
	"from_email" text NOT NULL,
	"reply_to_email" text,
	"to_emails" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"body_text" text,
	"attachment_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"raw_size" integer,
	"matched_by" text,
	"attached_by_id" uuid,
	"attached_at" timestamp with time zone,
	"dismissed_by_id" uuid,
	"dismissed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "received_emails_matched_by_known" CHECK ("received_emails"."matched_by" IS NULL OR "received_emails"."matched_by" IN ('thread', 'address', 'attached'))
);
--> statement-breakpoint
CREATE TABLE "scheduled_jobs" (
	"name" text PRIMARY KEY NOT NULL,
	"next_run_at" timestamp with time zone,
	"locked_until" timestamp with time zone,
	"lock_token" uuid,
	"last_started_at" timestamp with time zone,
	"last_finished_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"last_result" jsonb,
	"last_trigger" text,
	"last_run_by_id" uuid,
	"run_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_known";--> statement-breakpoint
ALTER TABLE "mailbox_failures" ADD CONSTRAINT "mailbox_failures_review_item_id_review_items_id_fk" FOREIGN KEY ("review_item_id") REFERENCES "public"."review_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "received_emails" ADD CONSTRAINT "received_emails_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "received_emails" ADD CONSTRAINT "received_emails_history_id_lead_status_history_id_fk" FOREIGN KEY ("history_id") REFERENCES "public"."lead_status_history"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "received_emails" ADD CONSTRAINT "received_emails_review_item_id_review_items_id_fk" FOREIGN KEY ("review_item_id") REFERENCES "public"."review_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "received_emails" ADD CONSTRAINT "received_emails_attached_by_id_users_id_fk" FOREIGN KEY ("attached_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "received_emails" ADD CONSTRAINT "received_emails_dismissed_by_id_users_id_fk" FOREIGN KEY ("dismissed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD CONSTRAINT "scheduled_jobs_last_run_by_id_users_id_fk" FOREIGN KEY ("last_run_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "received_emails_gmail_message_unique" ON "received_emails" USING btree ("gmail_message_id");--> statement-breakpoint
CREATE INDEX "received_emails_thread_idx" ON "received_emails" USING btree ("gmail_thread_id");--> statement-breakpoint
CREATE INDEX "received_emails_lead_idx" ON "received_emails" USING btree ("lead_id","received_at");--> statement-breakpoint
CREATE INDEX "received_emails_history_idx" ON "received_emails" USING btree ("history_id");--> statement-breakpoint
CREATE INDEX "lead_emails_gmail_message_idx" ON "lead_emails" USING btree ("gmail_message_id");--> statement-breakpoint
CREATE INDEX "outreach_log_gmail_message_idx" ON "outreach_log" USING btree ("gmail_message_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_known" CHECK ("notifications"."kind" IN ('lead_assigned', 'review_item', 'lead_overdue', 'email_reply'));