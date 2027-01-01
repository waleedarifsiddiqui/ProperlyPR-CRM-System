CREATE TABLE "inbound_call_picks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone" text NOT NULL,
	"lead_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"picked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"call_sid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_call_picks_phone_ten_digits" CHECK ("inbound_call_picks"."phone" ~ '^[0-9]{10}$')
);
--> statement-breakpoint
ALTER TABLE "inbound_call_picks" ADD CONSTRAINT "inbound_call_picks_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_call_picks" ADD CONSTRAINT "inbound_call_picks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_call_picks_user_phone_unique" ON "inbound_call_picks" USING btree ("user_id","phone");--> statement-breakpoint
CREATE INDEX "inbound_call_picks_lead_idx" ON "inbound_call_picks" USING btree ("lead_id");