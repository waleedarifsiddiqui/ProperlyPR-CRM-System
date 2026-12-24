CREATE TABLE "shared_mailbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"google_email" text NOT NULL,
	"google_sub" text NOT NULL,
	"scope" text NOT NULL,
	"refresh_token_enc" text NOT NULL,
	"access_token_enc" text,
	"access_token_expires_at" timestamp with time zone,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"connected_by_id" uuid,
	"last_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shared_mailbox_address" CHECK ("shared_mailbox"."google_email" = 'hunza.k@properlypr.com')
);
--> statement-breakpoint
ALTER TABLE "shared_mailbox" ADD CONSTRAINT "shared_mailbox_connected_by_id_users_id_fk" FOREIGN KEY ("connected_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shared_mailbox_one" ON "shared_mailbox" USING btree ("google_email");--> statement-breakpoint
-- Unit 2.15 (docs/done/shared-sender.md rule 2): reps no longer connect their own Gmail. Every
-- per-rep permission of unit 2.10 goes with its table. Their grants at Google can't be revoked from
-- here (the refresh tokens are encrypted with AUTH_SECRET); a rep may remove the CRM at
-- myaccount.google.com/permissions (docs/deployment.md).
DROP TABLE "gmail_connections" CASCADE;
