CREATE TABLE "lead_overdue_notices" (
	"lead_id" uuid PRIMARY KEY NOT NULL,
	"due_date" date NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"digest_minutes" integer DEFAULT 540 NOT NULL,
	"last_digest_day" date,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_settings_one" CHECK ("notification_settings"."id" = 'default'),
	CONSTRAINT "notification_settings_digest_minutes" CHECK ("notification_settings"."digest_minutes" BETWEEN 0 AND 1439)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_known";--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "task_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "subject_user_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "for_day" date;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "details" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "due_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lead_overdue_notices" ADD CONSTRAINT "lead_overdue_notices_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_overdue_notices" ADD CONSTRAINT "lead_overdue_notices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_subject_user_id_users_id_fk" FOREIGN KEY ("subject_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_overdue_digest_once" ON "notifications" USING btree ("user_id","subject_user_id","for_day") WHERE "notifications"."kind" = 'overdue_digest';--> statement-breakpoint
CREATE INDEX "tasks_step_due_idx" ON "tasks" USING btree ("due_at") WHERE "tasks"."status" = 'open' AND "tasks"."track_id" IS NOT NULL AND "tasks"."due_notified_at" IS NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_digest_fields" CHECK ("notifications"."kind" <> 'overdue_digest' OR ("notifications"."subject_user_id" IS NOT NULL AND "notifications"."for_day" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_known" CHECK ("notifications"."kind" IN ('lead_assigned', 'review_item', 'lead_overdue', 'email_reply', 'step_due', 'overdue_digest'));--> statement-breakpoint
-- Unit 3.2b, written by hand: going live doesn't announce the backlog. Leads already past their due date
-- (US Eastern) are marked as handled without a notification, and follow-up steps already due are marked as
-- announced, so the first runs of the past-due and step-due jobs only tell people about what happens from now on.
INSERT INTO "lead_overdue_notices" ("lead_id", "due_date", "user_id")
SELECT "id", "due_date", NULL FROM "leads"
WHERE "due_date" IS NOT NULL AND "due_date" < (now() AT TIME ZONE 'America/New_York')::date
ON CONFLICT ("lead_id") DO NOTHING;--> statement-breakpoint
UPDATE "tasks" SET "due_notified_at" = now()
WHERE "status" = 'open' AND "track_id" IS NOT NULL AND "due_at" <= now() AND "due_notified_at" IS NULL;