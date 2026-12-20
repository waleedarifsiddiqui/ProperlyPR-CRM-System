ALTER TYPE "public"."history_source" ADD VALUE 'n8n';--> statement-breakpoint
CREATE TABLE "n8n_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workflow_name" text NOT NULL,
	"key_hash" text NOT NULL,
	"key_prefix" text NOT NULL,
	"created_by_id" uuid,
	"revoked_at" timestamp with time zone,
	"revoked_by_id" uuid,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "n8n_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "n8n_push_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key_id" uuid,
	"workflow_name" text,
	"kind" text,
	"outcome" text NOT NULL,
	"http_status" integer NOT NULL,
	"detail" text,
	"body_bytes" integer,
	"idempotency_key" text,
	"organization_id" uuid,
	"response" jsonb,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "n8n_push_log_outcome_known" CHECK ("n8n_push_log"."outcome" IN ('processed', 'refused', 'error'))
);
--> statement-breakpoint
ALTER TABLE "import_batches" ADD COLUMN "n8n_key_id" uuid;--> statement-breakpoint
ALTER TABLE "lead_status_history" ADD COLUMN "actor_label" text;--> statement-breakpoint
ALTER TABLE "n8n_keys" ADD CONSTRAINT "n8n_keys_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "n8n_keys" ADD CONSTRAINT "n8n_keys_revoked_by_id_users_id_fk" FOREIGN KEY ("revoked_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "n8n_push_log" ADD CONSTRAINT "n8n_push_log_key_id_n8n_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."n8n_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "n8n_push_log" ADD CONSTRAINT "n8n_push_log_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "n8n_keys_created_idx" ON "n8n_keys" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "n8n_push_log_created_idx" ON "n8n_push_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "n8n_push_log_idempotency_idx" ON "n8n_push_log" USING btree ("key_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_n8n_key_id_n8n_keys_id_fk" FOREIGN KEY ("n8n_key_id") REFERENCES "public"."n8n_keys"("id") ON DELETE set null ON UPDATE no action;