CREATE TABLE "google_sheets_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"google_email" text NOT NULL,
	"google_sub" text NOT NULL,
	"scope" text NOT NULL,
	"refresh_token_enc" text NOT NULL,
	"access_token_enc" text,
	"access_token_expires_at" timestamp with time zone,
	"needs_reconnect" boolean DEFAULT false NOT NULL,
	"last_error" text,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_sheet" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slot" text DEFAULT 'live' NOT NULL,
	"google_email" text NOT NULL,
	"google_sub" text,
	"scope" text,
	"refresh_token_enc" text,
	"access_token_enc" text,
	"access_token_expires_at" timestamp with time zone,
	"needs_reconnect" boolean DEFAULT false NOT NULL,
	"last_error" text,
	"spreadsheet_id" text,
	"spreadsheet_url" text,
	"permission_ids" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_refresh_at" timestamp with time zone,
	"connected_at" timestamp with time zone,
	"connected_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "live_sheet_slot" CHECK ("live_sheet"."slot" = 'live'),
	CONSTRAINT "live_sheet_account" CHECK ("live_sheet"."google_email" = 'social@properlypr.com')
);
--> statement-breakpoint
ALTER TABLE "data_exports" ADD COLUMN "target" text DEFAULT 'zip' NOT NULL;--> statement-breakpoint
ALTER TABLE "data_exports" ADD COLUMN "sheet_url" text;--> statement-breakpoint
ALTER TABLE "google_sheets_connections" ADD CONSTRAINT "google_sheets_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_sheet" ADD CONSTRAINT "live_sheet_connected_by_id_users_id_fk" FOREIGN KEY ("connected_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_sheets_connections_user" ON "google_sheets_connections" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "live_sheet_one" ON "live_sheet" USING btree ("slot");--> statement-breakpoint
ALTER TABLE "data_exports" ADD CONSTRAINT "data_exports_target_known" CHECK ("data_exports"."target" IN ('zip', 'sheet'));