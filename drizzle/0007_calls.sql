CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"justcall_call_id" text NOT NULL,
	"call_sid" text,
	"direction" text,
	"contact_number_raw" text,
	"contact_phone" text,
	"justcall_number" text,
	"agent_email" text,
	"agent_name" text,
	"agent_user_id" uuid,
	"match_status" text DEFAULT 'pending' NOT NULL,
	"lead_id" uuid,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"duration_seconds" integer,
	"disposition" text,
	"notes" text,
	"recording_url" text,
	"disposition_event_at" timestamp with time zone,
	"handled_disposition" text,
	"timeline_notes" text,
	"raw_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calls_source_known" CHECK ("calls"."source" IN ('justcall', 'sales_dialer')),
	CONSTRAINT "calls_match_status_known" CHECK ("calls"."match_status" IN ('pending', 'matched', 'unmatched', 'multiple')),
	CONSTRAINT "calls_contact_phone_ten_digits" CHECK ("calls"."contact_phone" IS NULL OR "calls"."contact_phone" ~ '^[0-9]{10}$')
);
--> statement-breakpoint
CREATE TABLE "justcall_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" text NOT NULL,
	"event_type" text NOT NULL,
	"justcall_call_id" text,
	"call_id" uuid,
	"outcome" text NOT NULL,
	"detail" text,
	"event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "justcall_webhook_events_request_id_unique" UNIQUE("request_id")
);
--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "justcall_webhook_events" ADD CONSTRAINT "justcall_webhook_events_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "calls_source_call_id_idx" ON "calls" USING btree ("source","justcall_call_id");--> statement-breakpoint
CREATE INDEX "calls_lead_idx" ON "calls" USING btree ("lead_id","started_at");--> statement-breakpoint
CREATE INDEX "calls_contact_phone_idx" ON "calls" USING btree ("contact_phone");--> statement-breakpoint
CREATE INDEX "calls_agent_user_idx" ON "calls" USING btree ("agent_user_id");--> statement-breakpoint
CREATE INDEX "justcall_webhook_events_created_idx" ON "justcall_webhook_events" USING btree ("created_at");