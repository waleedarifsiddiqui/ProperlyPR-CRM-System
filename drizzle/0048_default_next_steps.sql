-- Unit 3.27 (done rules next-step-always.md 1 and 2): a task the CRM set as a lead's default next step after
-- Interested or Not connected (no track). The step-due index covers them too, as they are announced like steps.
DROP INDEX "tasks_step_due_idx";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "default_step" text;--> statement-breakpoint
CREATE INDEX "tasks_step_due_idx" ON "tasks" USING btree ("due_at") WHERE "tasks"."status" = 'open' AND ("tasks"."track_id" IS NOT NULL OR "tasks"."default_step" IS NOT NULL) AND "tasks"."due_notified_at" IS NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_default_step_known" CHECK ("tasks"."default_step" IS NULL OR "tasks"."default_step" IN ('interested', 'not_connected'));