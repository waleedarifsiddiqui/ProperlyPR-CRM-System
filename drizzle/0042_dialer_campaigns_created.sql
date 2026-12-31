CREATE TABLE "dialer_campaigns_created" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" text NOT NULL,
	"name" text NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dialer_campaigns_created" ADD CONSTRAINT "dialer_campaigns_created_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dialer_campaigns_created_campaign_unique" ON "dialer_campaigns_created" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "dialer_campaigns_created_by_idx" ON "dialer_campaigns_created" USING btree ("created_by_id");