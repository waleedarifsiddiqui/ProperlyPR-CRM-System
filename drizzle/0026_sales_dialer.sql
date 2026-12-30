ALTER TYPE "public"."history_kind" ADD VALUE 'dialer_campaign_added';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'dialer_campaign_removed';--> statement-breakpoint
CREATE TABLE "lead_dialer_campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"campaign_id" text NOT NULL,
	"campaign_name" text NOT NULL,
	"phone" text NOT NULL,
	"dialer_contact_id" text,
	"added_by_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outreach_removals" DROP CONSTRAINT "outreach_removals_target_known";--> statement-breakpoint
ALTER TABLE "lead_dialer_campaigns" ADD CONSTRAINT "lead_dialer_campaigns_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_dialer_campaigns" ADD CONSTRAINT "lead_dialer_campaigns_added_by_id_users_id_fk" FOREIGN KEY ("added_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_dialer_campaigns_lead_idx" ON "lead_dialer_campaigns" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "lead_dialer_campaigns_campaign_idx" ON "lead_dialer_campaigns" USING btree ("campaign_id","phone");--> statement-breakpoint
CREATE UNIQUE INDEX "lead_dialer_campaigns_open_unique" ON "lead_dialer_campaigns" USING btree ("lead_id","campaign_id","phone") WHERE "lead_dialer_campaigns"."removed_at" is null;--> statement-breakpoint
ALTER TABLE "outreach_removals" ADD CONSTRAINT "outreach_removals_target_known" CHECK ("outreach_removals"."target" IN ('justcall', 'instantly', 'sales_dialer'));