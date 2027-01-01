ALTER TABLE "users" ADD COLUMN "tours_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "tours_seen" jsonb DEFAULT '{}'::jsonb NOT NULL;