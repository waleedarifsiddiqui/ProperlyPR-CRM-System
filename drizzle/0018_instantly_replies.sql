ALTER TYPE "public"."history_kind" ADD VALUE 'instantly_reply_sent';--> statement-breakpoint
CREATE TABLE "lead_email_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"campaign_id" text,
	"campaign_name" text,
	"instantly_email_id" text,
	"thread_id" text,
	"mailbox" text,
	"direction" text NOT NULL,
	"ue_type" integer,
	"is_auto_reply" boolean DEFAULT false NOT NULL,
	"step" text,
	"from_email" text,
	"to_email" text,
	"subject" text,
	"body_text" text,
	"body_html" text,
	"message_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"webhook_event_id" uuid,
	"sent_by_id" uuid,
	"history_id" uuid,
	"in_reply_to_id" uuid,
	"send_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_email_messages_send_key_unique" UNIQUE("send_key"),
	CONSTRAINT "lead_email_messages_direction_known" CHECK ("lead_email_messages"."direction" IN ('in', 'out')),
	CONSTRAINT "lead_email_messages_source_known" CHECK ("lead_email_messages"."source" IN ('instantly', 'webhook', 'crm'))
);
--> statement-breakpoint
ALTER TABLE "instantly_webhook_events" ADD COLUMN "thread_fetch" jsonb;--> statement-breakpoint
ALTER TABLE "lead_email_messages" ADD CONSTRAINT "lead_email_messages_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_email_messages" ADD CONSTRAINT "lead_email_messages_webhook_event_id_instantly_webhook_events_id_fk" FOREIGN KEY ("webhook_event_id") REFERENCES "public"."instantly_webhook_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_email_messages" ADD CONSTRAINT "lead_email_messages_sent_by_id_users_id_fk" FOREIGN KEY ("sent_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_email_messages" ADD CONSTRAINT "lead_email_messages_history_id_lead_status_history_id_fk" FOREIGN KEY ("history_id") REFERENCES "public"."lead_status_history"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_email_messages" ADD CONSTRAINT "lead_email_messages_in_reply_to_id_lead_email_messages_id_fk" FOREIGN KEY ("in_reply_to_id") REFERENCES "public"."lead_email_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_email_messages_lead_idx" ON "lead_email_messages" USING btree ("lead_id","message_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lead_email_messages_instantly_unique" ON "lead_email_messages" USING btree ("lead_id","instantly_email_id") WHERE "lead_email_messages"."instantly_email_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "lead_email_messages_webhook_unique" ON "lead_email_messages" USING btree ("lead_id","webhook_event_id") WHERE "lead_email_messages"."source" = 'webhook';