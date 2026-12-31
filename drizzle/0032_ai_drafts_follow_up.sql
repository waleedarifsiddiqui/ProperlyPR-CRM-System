ALTER TABLE "ai_email_drafts" ALTER COLUMN "call_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD COLUMN "template_key" text DEFAULT 'follow_up.email_requested.first' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD COLUMN "generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD COLUMN "sources" jsonb;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD COLUMN "sources_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lead_emails" ADD COLUMN "body_text" text;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_email_drafts_step_generation" ON "ai_email_drafts" USING btree ("task_id","generation") WHERE "ai_email_drafts"."call_id" IS NULL;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_template_key_known" CHECK ("ai_email_drafts"."template_key" IN ('follow_up.email_requested.first', 'follow_up.email_requested.again', 'follow_up.nurture.30', 'follow_up.nurture.60', 'follow_up.nurture.90'));--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_call_for_first" CHECK (("ai_email_drafts"."template_key" = 'follow_up.email_requested.first') = ("ai_email_drafts"."call_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_generation" CHECK ("ai_email_drafts"."generation" BETWEEN 1 AND 3);