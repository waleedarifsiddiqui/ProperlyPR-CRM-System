ALTER TYPE "public"."history_kind" ADD VALUE 'instantly_event';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'dne_cleared';--> statement-breakpoint
ALTER TYPE "public"."history_source" ADD VALUE 'instantly';--> statement-breakpoint
ALTER TYPE "public"."review_reason" ADD VALUE 'instantly_unmatched';--> statement-breakpoint
ALTER TYPE "public"."review_reason" ADD VALUE 'email_bounced';--> statement-breakpoint
CREATE TABLE "instantly_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dedupe_key" text,
	"event_type" text,
	"lead_email" text,
	"campaign_id" text,
	"campaign_name" text,
	"event_at" timestamp with time zone,
	"outcome" text NOT NULL,
	"http_status" integer NOT NULL,
	"detail" text,
	"lead_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"review_item_id" uuid,
	"campaign_removal" jsonb,
	"payload" jsonb,
	"body_bytes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instantly_webhook_events_dedupe_key_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "instantly_webhook_events_outcome_known" CHECK ("instantly_webhook_events"."outcome" IN ('processed', 'ignored', 'refused', 'error'))
);
--> statement-breakpoint
CREATE TABLE "instantly_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instantly_id" text NOT NULL,
	"event_type" text NOT NULL,
	"target_url" text NOT NULL,
	"secret_hash" text NOT NULL,
	"created_by_id" uuid,
	"removed_at" timestamp with time zone,
	"removed_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instantly_webhooks_instantly_id_unique" UNIQUE("instantly_id")
);
--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "do_not_email" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "do_not_email_reason" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "do_not_email_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "do_not_email_by_id" uuid;--> statement-breakpoint
ALTER TABLE "instantly_webhook_events" ADD CONSTRAINT "instantly_webhook_events_review_item_id_review_items_id_fk" FOREIGN KEY ("review_item_id") REFERENCES "public"."review_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instantly_webhooks" ADD CONSTRAINT "instantly_webhooks_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instantly_webhooks" ADD CONSTRAINT "instantly_webhooks_removed_by_id_users_id_fk" FOREIGN KEY ("removed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instantly_webhook_events_created_idx" ON "instantly_webhook_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "instantly_webhook_events_email_idx" ON "instantly_webhook_events" USING btree ("lead_email");--> statement-breakpoint
CREATE INDEX "instantly_webhooks_secret_idx" ON "instantly_webhooks" USING btree ("secret_hash");--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_do_not_email_by_id_users_id_fk" FOREIGN KEY ("do_not_email_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leads_working_email_match_idx" ON "leads" USING btree (lower(btrim("working_email")));--> statement-breakpoint
CREATE INDEX "leads_published_email_match_idx" ON "leads" USING btree (lower(btrim("published_email_candidate")));