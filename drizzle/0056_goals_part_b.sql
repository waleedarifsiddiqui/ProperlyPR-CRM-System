CREATE TABLE "contest_participants" (
	"contest_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "contest_participants_contest_id_user_id_pk" PRIMARY KEY("contest_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "contests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"metric" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by_id" uuid,
	"ended_at" timestamp with time zone,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contests_metric_known" CHECK ("contests"."metric" IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')),
	CONSTRAINT "contests_dates" CHECK ("contests"."ends_on" >= "contests"."starts_on" AND "contests"."ends_on" - "contests"."starts_on" <= 91),
	CONSTRAINT "contests_name_length" CHECK (char_length("contests"."name") BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE TABLE "goal_ramps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"metric" text NOT NULL,
	"target" integer NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"weeks" integer NOT NULL,
	"set_by_id" uuid,
	"ended_at" timestamp with time zone,
	"ended_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_ramps_metric_known" CHECK ("goal_ramps"."metric" IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')),
	CONSTRAINT "goal_ramps_target_positive" CHECK ("goal_ramps"."target" > 0),
	CONSTRAINT "goal_ramps_weeks_range" CHECK ("goal_ramps"."weeks" BETWEEN 1 AND 26),
	CONSTRAINT "goal_ramps_dates" CHECK ("goal_ramps"."ends_on" >= "goal_ramps"."starts_on" AND "goal_ramps"."ends_on" <= "goal_ramps"."starts_on" + 7 * "goal_ramps"."weeks")
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_known";--> statement-breakpoint
ALTER TABLE "goal_settings" ADD COLUMN "celebrations_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "contest_participants" ADD CONSTRAINT "contest_participants_contest_id_contests_id_fk" FOREIGN KEY ("contest_id") REFERENCES "public"."contests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contest_participants" ADD CONSTRAINT "contest_participants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contests" ADD CONSTRAINT "contests_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contests" ADD CONSTRAINT "contests_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contests" ADD CONSTRAINT "contests_cancelled_by_id_users_id_fk" FOREIGN KEY ("cancelled_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_ramps" ADD CONSTRAINT "goal_ramps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_ramps" ADD CONSTRAINT "goal_ramps_set_by_id_users_id_fk" FOREIGN KEY ("set_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_ramps" ADD CONSTRAINT "goal_ramps_ended_by_id_users_id_fk" FOREIGN KEY ("ended_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "contest_participants_user_idx" ON "contest_participants" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "contests_ends_on_idx" ON "contests" USING btree ("ends_on");--> statement-breakpoint
CREATE INDEX "goal_ramps_lookup_idx" ON "goal_ramps" USING btree ("user_id","metric","starts_on");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_known" CHECK ("notifications"."kind" IN ('lead_assigned', 'review_item', 'lead_overdue', 'email_reply', 'step_due', 'overdue_digest', 'mention', 'celebration'));