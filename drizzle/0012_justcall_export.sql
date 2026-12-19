ALTER TYPE "public"."history_kind" ADD VALUE 'justcall_export';--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "justcall_contact_id" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "justcall_exported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "justcall_exported_by_id" uuid;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_justcall_exported_by_id_users_id_fk" FOREIGN KEY ("justcall_exported_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;