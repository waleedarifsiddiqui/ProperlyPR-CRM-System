CREATE TABLE "call_scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"call_id" uuid NOT NULL,
	"lead_id" uuid,
	"user_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"summary" text,
	"objections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"questions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"questions_asked" integer DEFAULT 0 NOT NULL,
	"questions_total" integer DEFAULT 0 NOT NULL,
	"script_source" text,
	"script_name" text,
	"talk_seconds" integer,
	"listen_seconds" integer,
	"talk_ratio" numeric(5, 4),
	"talk_basis" text,
	"rep_speaker" integer,
	"model" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"sent" jsonb,
	"sent_at" timestamp with time zone,
	"scored_at" timestamp with time zone,
	"error" text,
	"claim_token" uuid,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_scores_status_known" CHECK ("call_scores"."status" IN ('pending', 'done', 'failed', 'skipped')),
	CONSTRAINT "call_scores_attempts" CHECK ("call_scores"."attempts" BETWEEN 0 AND 3),
	CONSTRAINT "call_scores_questions_counted" CHECK ("call_scores"."questions_asked" >= 0 AND "call_scores"."questions_asked" <= "call_scores"."questions_total"),
	CONSTRAINT "call_scores_talk_ratio_range" CHECK ("call_scores"."talk_ratio" IS NULL OR ("call_scores"."talk_ratio" >= 0 AND "call_scores"."talk_ratio" <= 1)),
	CONSTRAINT "call_scores_script_source_known" CHECK ("call_scores"."script_source" IS NULL OR "call_scores"."script_source" IN ('sheet', 'script', 'none')),
	CONSTRAINT "call_scores_talk_basis_known" CHECK ("call_scores"."talk_basis" IS NULL OR "call_scores"."talk_basis" IN ('timing', 'words'))
);
--> statement-breakpoint
ALTER TABLE "call_scores" ADD CONSTRAINT "call_scores_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_scores" ADD CONSTRAINT "call_scores_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_scores" ADD CONSTRAINT "call_scores_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "call_scores_call" ON "call_scores" USING btree ("call_id");--> statement-breakpoint
CREATE INDEX "call_scores_user_idx" ON "call_scores" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "call_scores_lead_idx" ON "call_scores" USING btree ("lead_id");