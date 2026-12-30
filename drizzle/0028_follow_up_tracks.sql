ALTER TYPE "public"."history_kind" ADD VALUE 'track_started';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'track_step';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'track_ended';--> statement-breakpoint
ALTER TYPE "public"."lead_status" ADD VALUE 'callback_requested';--> statement-breakpoint
ALTER TYPE "public"."lead_status" ADD VALUE 'missed_meeting';--> statement-breakpoint
ALTER TYPE "public"."lead_status" ADD VALUE 'nurture';--> statement-breakpoint
ALTER TYPE "public"."lead_status" ADD VALUE 'closed_for_now';--> statement-breakpoint
CREATE TABLE "follow_up_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"first_slot_minutes" integer NOT NULL,
	"second_slot_minutes" integer NOT NULL,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "follow_up_settings_one" CHECK ("follow_up_settings"."id" = 'default'),
	CONSTRAINT "follow_up_settings_first_slot" CHECK ("follow_up_settings"."first_slot_minutes" BETWEEN 0 AND 1439),
	CONSTRAINT "follow_up_settings_second_slot" CHECK ("follow_up_settings"."second_slot_minutes" BETWEEN 0 AND 1439),
	CONSTRAINT "follow_up_settings_slots_differ" CHECK ("follow_up_settings"."first_slot_minutes" <> "follow_up_settings"."second_slot_minutes")
);
--> statement-breakpoint
CREATE TABLE "lead_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"variant" text,
	"status" text DEFAULT 'active' NOT NULL,
	"day_one" date NOT NULL,
	"step_index" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"started_by_id" uuid,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_tracks_kind_known" CHECK ("lead_tracks"."kind" IN ('no_answer', 'callback', 'email', 'nurture')),
	CONSTRAINT "lead_tracks_status_known" CHECK ("lead_tracks"."status" IN ('active', 'finished', 'stopped', 'replaced')),
	CONSTRAINT "lead_tracks_variant_known" CHECK ("lead_tracks"."variant" IS NULL OR "lead_tracks"."variant" = 'after_not_interested'),
	CONSTRAINT "lead_tracks_step_index" CHECK ("lead_tracks"."step_index" >= 0)
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "track_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "track_step" integer;--> statement-breakpoint
ALTER TABLE "follow_up_settings" ADD CONSTRAINT "follow_up_settings_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_tracks" ADD CONSTRAINT "lead_tracks_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_tracks" ADD CONSTRAINT "lead_tracks_started_by_id_users_id_fk" FOREIGN KEY ("started_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lead_tracks_one_active" ON "lead_tracks" USING btree ("lead_id") WHERE "lead_tracks"."status" = 'active';--> statement-breakpoint
CREATE INDEX "lead_tracks_lead_idx" ON "lead_tracks" USING btree ("lead_id","created_at");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_track_id_lead_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."lead_tracks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_track_idx" ON "tasks" USING btree ("track_id");