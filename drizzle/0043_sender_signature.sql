ALTER TABLE "company_settings" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "company_settings" ADD COLUMN "signature_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "company_settings" ADD COLUMN "signature_updated_by_id" uuid;--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_signature_updated_by_id_users_id_fk" FOREIGN KEY ("signature_updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_signature_length" CHECK ("company_settings"."signature" IS NULL OR char_length("company_settings"."signature") BETWEEN 1 AND 500);--> statement-breakpoint
-- Unit 3.23 (done rule sender-identity.md 2): every email now ends with Hunza Khan's signature, appended on
-- sending, so the templates stop signing themselves. A template ending with unit 5.2's sign-off ("ProperlyPR"
-- then "{company_phone}", as shipped by 0037 or kept by an admin) loses those two lines and ends at its
-- closing ("Best,"); the shipped texts become exactly the new defaults in src/lib/email-templates.ts.
UPDATE "email_templates"
SET "body" = rtrim(left("body", char_length("body") - char_length(E'\nProperlyPR\n{company_phone}')), E' \n')
WHERE right("body", char_length(E'\nProperlyPR\n{company_phone}')) = E'\nProperlyPR\n{company_phone}'
	AND length(btrim(left("body", char_length("body") - char_length(E'\nProperlyPR\n{company_phone}')))) > 0;--> statement-breakpoint
-- An admin's template that ends with "ProperlyPR" alone on its last line (the phone line removed) loses it too.
UPDATE "email_templates"
SET "body" = rtrim(left("body", char_length("body") - char_length(E'\nProperlyPR')), E' \n')
WHERE right("body", char_length(E'\nProperlyPR')) = E'\nProperlyPR'
	AND length(btrim(left("body", char_length("body") - char_length(E'\nProperlyPR')))) > 0;