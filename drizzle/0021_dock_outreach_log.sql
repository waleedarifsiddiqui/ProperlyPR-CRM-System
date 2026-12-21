CREATE TABLE "outreach_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"user_email" text NOT NULL,
	"channel" text NOT NULL,
	"phone" text,
	"email" text,
	"subject" text,
	"gmail_message_id" text,
	"gmail_thread_id" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_log_channel_known" CHECK ("outreach_log"."channel" IN ('call', 'email')),
	CONSTRAINT "outreach_log_call_phone" CHECK ("outreach_log"."channel" <> 'call' OR "outreach_log"."phone" ~ '^[0-9]{10}$'),
	CONSTRAINT "outreach_log_email_fields" CHECK ("outreach_log"."channel" <> 'email' OR ("outreach_log"."email" IS NOT NULL AND "outreach_log"."subject" IS NOT NULL AND "outreach_log"."gmail_message_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "outreach_log" ADD CONSTRAINT "outreach_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outreach_log_user_idx" ON "outreach_log" USING btree ("user_id","at");--> statement-breakpoint
CREATE INDEX "outreach_log_at_idx" ON "outreach_log" USING btree ("at");