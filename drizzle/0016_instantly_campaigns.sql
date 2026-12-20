ALTER TYPE "public"."history_kind" ADD VALUE 'instantly_campaign_add';--> statement-breakpoint
CREATE TABLE "instantly_campaign_reps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" text NOT NULL,
	"campaign_name" text NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_by_id" uuid,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lead_campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"campaign_id" text NOT NULL,
	"campaign_name" text NOT NULL,
	"email" text NOT NULL,
	"instantly_lead_id" text,
	"added_by_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instantly_campaign_reps" ADD CONSTRAINT "instantly_campaign_reps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instantly_campaign_reps" ADD CONSTRAINT "instantly_campaign_reps_assigned_by_id_users_id_fk" FOREIGN KEY ("assigned_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_campaigns" ADD CONSTRAINT "lead_campaigns_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_campaigns" ADD CONSTRAINT "lead_campaigns_added_by_id_users_id_fk" FOREIGN KEY ("added_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "instantly_campaign_reps_campaign_user_unique" ON "instantly_campaign_reps" USING btree ("campaign_id","user_id");--> statement-breakpoint
CREATE INDEX "instantly_campaign_reps_user_idx" ON "instantly_campaign_reps" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "lead_campaigns_lead_idx" ON "lead_campaigns" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "lead_campaigns_email_idx" ON "lead_campaigns" USING btree (lower(btrim("email")));--> statement-breakpoint
CREATE UNIQUE INDEX "lead_campaigns_open_unique" ON "lead_campaigns" USING btree ("lead_id","campaign_id") WHERE "lead_campaigns"."removed_at" is null;