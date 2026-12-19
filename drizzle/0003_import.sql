ALTER TABLE "leads" ADD COLUMN "imported_status" text;--> statement-breakpoint
CREATE INDEX "leads_phone_idx" ON "leads" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "organizations_import_batch_idx" ON "organizations" USING btree ("import_batch_id");--> statement-breakpoint
CREATE INDEX "organizations_ein_idx" ON "organizations" USING btree ("ein");--> statement-breakpoint
CREATE INDEX "review_items_lead_idx" ON "review_items" USING btree ("lead_id");