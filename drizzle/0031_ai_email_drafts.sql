CREATE TABLE "ai_email_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"task_id" uuid,
	"transcript_at" timestamp with time zone,
	"transcript_lines" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'drafting' NOT NULL,
	"signed_as_id" uuid,
	"subject" text,
	"body" text,
	"model" text,
	"stop_reason" text,
	"failure" text,
	"retryable" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"claim_token" uuid,
	"claimed_at" timestamp with time zone,
	"drafted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_email_drafts_status_known" CHECK ("ai_email_drafts"."status" IN ('drafting', 'ready', 'failed')),
	CONSTRAINT "ai_email_drafts_ready_text" CHECK ("ai_email_drafts"."status" <> 'ready' OR ("ai_email_drafts"."subject" IS NOT NULL AND "ai_email_drafts"."body" IS NOT NULL AND length(btrim("ai_email_drafts"."subject")) BETWEEN 1 AND 200 AND length(btrim("ai_email_drafts"."body")) BETWEEN 1 AND 20000)),
	CONSTRAINT "ai_email_drafts_attempts" CHECK ("ai_email_drafts"."attempts" >= 1)
);
--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_email_drafts" ADD CONSTRAINT "ai_email_drafts_signed_as_id_users_id_fk" FOREIGN KEY ("signed_as_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_email_drafts_call" ON "ai_email_drafts" USING btree ("call_id");--> statement-breakpoint
CREATE INDEX "ai_email_drafts_task_idx" ON "ai_email_drafts" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "ai_email_drafts_lead_idx" ON "ai_email_drafts" USING btree ("lead_id");