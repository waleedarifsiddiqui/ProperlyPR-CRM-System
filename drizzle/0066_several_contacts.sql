CREATE TABLE "lead_contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"name" text,
	"role" text DEFAULT 'other' NOT NULL,
	"phone" text,
	"email" text,
	"notes" text,
	"is_primary" boolean DEFAULT false NOT NULL,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_contacts_phone_ten_digits" CHECK ("lead_contacts"."phone" IS NULL OR "lead_contacts"."phone" ~ '^[0-9]{10}$'),
	CONSTRAINT "lead_contacts_role_known" CHECK ("lead_contacts"."role" IN ('owner', 'office_manager', 'decision_maker', 'other'))
);
--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "contact_id" uuid;--> statement-breakpoint
ALTER TABLE "lead_emails" ADD COLUMN "contact_id" uuid;--> statement-breakpoint
ALTER TABLE "lead_status_history" ADD COLUMN "contact_id" uuid;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "do_not_call_contact_id" uuid;--> statement-breakpoint
ALTER TABLE "lead_contacts" ADD CONSTRAINT "lead_contacts_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_contacts" ADD CONSTRAINT "lead_contacts_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_contacts" ADD CONSTRAINT "lead_contacts_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_contacts_lead_idx" ON "lead_contacts" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "lead_contacts_phone_idx" ON "lead_contacts" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "lead_contacts_email_idx" ON "lead_contacts" USING btree (lower(btrim("email")));--> statement-breakpoint
CREATE UNIQUE INDEX "lead_contacts_one_primary" ON "lead_contacts" USING btree ("lead_id") WHERE "lead_contacts"."is_primary";--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_contact_id_lead_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."lead_contacts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_emails" ADD CONSTRAINT "lead_emails_contact_id_lead_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."lead_contacts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_status_history" ADD CONSTRAINT "lead_status_history_contact_id_lead_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."lead_contacts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_do_not_call_contact_id_lead_contacts_id_fk" FOREIGN KEY ("do_not_call_contact_id") REFERENCES "public"."lead_contacts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Unit 3.10 backfill (done rule several-contacts.md 1): the person already on each lead becomes its first
-- contact, the primary. A free-text role that obviously names one of the four roles is mapped to it; any other
-- role text is kept in the contact's notes ("Role: Executive Director"). A lead with no name, phone or working
-- email gets no contact until one is added. The lead's own columns are left exactly as they are (they mirror
-- the primary from here on, src/server/lead-contacts.ts).
INSERT INTO "lead_contacts" ("lead_id", "name", "role", "phone", "email", "notes", "is_primary", "created_at", "updated_at")
SELECT
	l."id",
	CASE WHEN btrim(coalesce(l."person_name", '')) = '' THEN NULL ELSE l."person_name" END,
	CASE
		WHEN lower(coalesce(l."contact_role", '')) ~ 'decision[[:space:]-]*maker' THEN 'decision_maker'
		WHEN lower(coalesce(l."contact_role", '')) ~ 'office[[:space:]-]*manager' THEN 'office_manager'
		WHEN lower(coalesce(l."contact_role", '')) ~ '(^|[^a-z])owner([^a-z]|$)' THEN 'owner'
		ELSE 'other'
	END,
	l."phone",
	CASE WHEN btrim(coalesce(l."working_email", '')) = '' THEN NULL ELSE l."working_email" END,
	CASE
		WHEN btrim(coalesce(l."contact_role", '')) = '' THEN NULL
		WHEN lower(btrim(l."contact_role")) IN ('owner', 'office manager', 'decision maker') THEN NULL
		ELSE 'Role: ' || btrim(l."contact_role")
	END,
	true,
	l."created_at",
	now()
FROM "leads" l
WHERE btrim(coalesce(l."person_name", '')) <> ''
	OR l."phone" IS NOT NULL
	OR btrim(coalesce(l."working_email", '')) <> '';
