ALTER TYPE "public"."history_kind" ADD VALUE 'file_added';--> statement-breakpoint
ALTER TYPE "public"."history_kind" ADD VALUE 'file_removed';--> statement-breakpoint
CREATE TABLE "lead_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"uploaded_by_id" uuid,
	"original_name" text NOT NULL,
	"display_name" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_type" text NOT NULL,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by_id" uuid,
	"purged_at" timestamp with time zone,
	CONSTRAINT "lead_files_size_range" CHECK ("lead_files"."size_bytes" > 0 AND "lead_files"."size_bytes" <= 26214400),
	CONSTRAINT "lead_files_purged_after_delete" CHECK ("lead_files"."purged_at" IS NULL OR "lead_files"."deleted_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "lead_files" ADD CONSTRAINT "lead_files_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_files" ADD CONSTRAINT "lead_files_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_files" ADD CONSTRAINT "lead_files_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_files" ADD CONSTRAINT "lead_files_deleted_by_id_users_id_fk" FOREIGN KEY ("deleted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_files_lead_idx" ON "lead_files" USING btree ("lead_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lead_files_storage_key" ON "lead_files" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "lead_files_purge_idx" ON "lead_files" USING btree ("deleted_at") WHERE "lead_files"."deleted_at" IS NOT NULL AND "lead_files"."purged_at" IS NULL;