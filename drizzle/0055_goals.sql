CREATE TABLE "goal_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"leaderboard_metric" text DEFAULT 'calls_per_day' NOT NULL,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_settings_one" CHECK ("goal_settings"."id" = 'default'),
	CONSTRAINT "goal_settings_metric_known" CHECK ("goal_settings"."leaderboard_metric" IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month'))
);
--> statement-breakpoint
CREATE TABLE "goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"user_id" uuid,
	"metric" text NOT NULL,
	"target" integer,
	"effective_from" date NOT NULL,
	"set_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goals_scope_known" CHECK ("goals"."scope" IN ('team', 'rep')),
	CONSTRAINT "goals_metric_known" CHECK ("goals"."metric" IN ('calls_per_day', 'meetings_per_week', 'deals_won_per_month', 'revenue_per_month')),
	CONSTRAINT "goals_scope_user" CHECK (("goals"."scope" = 'team') = ("goals"."user_id" IS NULL)),
	CONSTRAINT "goals_target_positive" CHECK ("goals"."target" IS NULL OR "goals"."target" > 0)
);
--> statement-breakpoint
ALTER TABLE "goal_settings" ADD CONSTRAINT "goal_settings_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_set_by_id_users_id_fk" FOREIGN KEY ("set_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "goals_lookup_idx" ON "goals" USING btree ("metric","scope","user_id","effective_from");