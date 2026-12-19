ALTER TABLE "calls" ADD COLUMN "ai_summary" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ai_transcript" jsonb;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ai_sentiment" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ai_score" integer;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ai_insights" jsonb;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ai_report_at" timestamp with time zone;