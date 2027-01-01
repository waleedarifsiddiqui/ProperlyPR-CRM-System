CREATE TABLE "call_script_sheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"call_sid" text,
	"call_id" uuid,
	"script_id" uuid,
	"script_snapshot" jsonb NOT NULL,
	"ticked" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "call_scripts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"applies_to" text NOT NULL,
	"track_kind" text,
	"step_key" text,
	"opener" text DEFAULT '' NOT NULL,
	"questions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"objections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_scripts_name_length" CHECK (char_length(btrim("call_scripts"."name")) between 1 and 80),
	CONSTRAINT "call_scripts_applies_to_known" CHECK (("call_scripts"."applies_to" = 'first_call' AND "call_scripts"."track_kind" IS NULL AND "call_scripts"."step_key" IS NULL) OR ("call_scripts"."applies_to" = 'step' AND "call_scripts"."track_kind" IN ('no_answer', 'callback', 'email', 'nurture', 'meeting', 'missed_meeting') AND "call_scripts"."step_key" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "call_script_sheets" ADD CONSTRAINT "call_script_sheets_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_script_sheets" ADD CONSTRAINT "call_script_sheets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_script_sheets" ADD CONSTRAINT "call_script_sheets_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_script_sheets" ADD CONSTRAINT "call_script_sheets_script_id_call_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."call_scripts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_scripts" ADD CONSTRAINT "call_scripts_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_scripts" ADD CONSTRAINT "call_scripts_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_script_sheets_lead_idx" ON "call_script_sheets" USING btree ("lead_id","started_at");--> statement-breakpoint
CREATE INDEX "call_script_sheets_call_sid_idx" ON "call_script_sheets" USING btree ("call_sid");--> statement-breakpoint
CREATE INDEX "call_script_sheets_call_idx" ON "call_script_sheets" USING btree ("call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "call_scripts_one_default" ON "call_scripts" USING btree ("applies_to") WHERE "call_scripts"."applies_to" = 'first_call';--> statement-breakpoint
CREATE UNIQUE INDEX "call_scripts_step_unique" ON "call_scripts" USING btree ("track_kind","step_key") WHERE "call_scripts"."applies_to" = 'step';--> statement-breakpoint
CREATE INDEX "call_scripts_position_idx" ON "call_scripts" USING btree ("position");