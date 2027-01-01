CREATE TABLE "status_probabilities" (
	"status" "lead_status" PRIMARY KEY NOT NULL,
	"percent" integer NOT NULL,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_probabilities_percent" CHECK ("status_probabilities"."percent" BETWEEN 0 AND 100)
);
--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "deal_value_cents" bigint;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "expected_close_date" date;--> statement-breakpoint
ALTER TABLE "status_probabilities" ADD CONSTRAINT "status_probabilities_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_deal_value_range" CHECK ("leads"."deal_value_cents" IS NULL OR "leads"."deal_value_cents" BETWEEN 0 AND 10000000000);