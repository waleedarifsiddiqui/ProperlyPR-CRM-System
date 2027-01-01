CREATE TABLE "company_calendar" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slot" text DEFAULT 'company' NOT NULL,
	"google_email" text NOT NULL,
	"google_sub" text NOT NULL,
	"scope" text NOT NULL,
	"refresh_token_enc" text NOT NULL,
	"access_token_enc" text,
	"access_token_expires_at" timestamp with time zone,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"connected_by_id" uuid,
	"needs_reconnect" boolean DEFAULT false NOT NULL,
	"last_error" text,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_calendar_slot" CHECK ("company_calendar"."slot" = 'company')
);
--> statement-breakpoint
-- Unit 3.19a (docs/done/company-calendar.md rule 4): meetings already booked are on the rep's own
-- calendar: they stay as records marked 'rep' (no longer synced, their events untouched). Every
-- meeting booked from now on is on the company calendar ('company', the column's default).
ALTER TABLE "meetings" ADD COLUMN "calendar" text DEFAULT 'rep' NOT NULL;--> statement-breakpoint
ALTER TABLE "meetings" ALTER COLUMN "calendar" SET DEFAULT 'company';--> statement-breakpoint
-- Unit 3.19a (rule 4): reps no longer connect their own Google Calendar. Every per-person calendar
-- permission of unit 5.6 goes with its table, so the release disconnects them. Their grants at Google
-- can't be revoked from here (the refresh tokens are encrypted with AUTH_SECRET); a rep may remove
-- the CRM at myaccount.google.com/permissions (docs/deployment.md).
DROP TABLE "calendar_connections" CASCADE;--> statement-breakpoint
ALTER TABLE "company_calendar" ADD CONSTRAINT "company_calendar_connected_by_id_users_id_fk" FOREIGN KEY ("connected_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "company_calendar_one" ON "company_calendar" USING btree ("slot");--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_calendar_known" CHECK ("meetings"."calendar" IN ('company', 'rep'));