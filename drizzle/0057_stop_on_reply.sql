ALTER TABLE "lead_tracks" DROP CONSTRAINT "lead_tracks_status_known";--> statement-breakpoint
DROP INDEX "lead_tracks_one_active";--> statement-breakpoint
ALTER TABLE "lead_tracks" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lead_tracks" ADD COLUMN "paused_by" text;--> statement-breakpoint
ALTER TABLE "received_emails" ADD COLUMN "automated_reason" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "lead_tracks_one_active" ON "lead_tracks" USING btree ("lead_id") WHERE "lead_tracks"."status" IN ('active', 'paused');--> statement-breakpoint
ALTER TABLE "lead_tracks" ADD CONSTRAINT "lead_tracks_status_known" CHECK ("lead_tracks"."status" IN ('active', 'paused', 'finished', 'stopped', 'replaced'));