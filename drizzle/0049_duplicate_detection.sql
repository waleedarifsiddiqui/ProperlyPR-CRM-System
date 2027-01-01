CREATE TABLE "duplicate_dismissals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"low_organization_id" uuid NOT NULL,
	"high_organization_id" uuid NOT NULL,
	"signals" text[] NOT NULL,
	"dismissed_by_id" uuid,
	"review_item_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "duplicate_dismissals_pair_ordered" CHECK ("duplicate_dismissals"."low_organization_id" < "duplicate_dismissals"."high_organization_id"),
	CONSTRAINT "duplicate_dismissals_signals_known" CHECK (cardinality("duplicate_dismissals"."signals") > 0 AND "duplicate_dismissals"."signals" <@ ARRAY['email', 'domain', 'name_state', 'name_city', 'ein']::text[])
);
--> statement-breakpoint
ALTER TABLE "review_items" ADD COLUMN "pair_low_id" uuid;--> statement-breakpoint
ALTER TABLE "review_items" ADD COLUMN "pair_high_id" uuid;--> statement-breakpoint
ALTER TABLE "duplicate_dismissals" ADD CONSTRAINT "duplicate_dismissals_low_organization_id_organizations_id_fk" FOREIGN KEY ("low_organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_dismissals" ADD CONSTRAINT "duplicate_dismissals_high_organization_id_organizations_id_fk" FOREIGN KEY ("high_organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_dismissals" ADD CONSTRAINT "duplicate_dismissals_dismissed_by_id_users_id_fk" FOREIGN KEY ("dismissed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_dismissals" ADD CONSTRAINT "duplicate_dismissals_review_item_id_review_items_id_fk" FOREIGN KEY ("review_item_id") REFERENCES "public"."review_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "duplicate_dismissals_pair" ON "duplicate_dismissals" USING btree ("low_organization_id","high_organization_id");--> statement-breakpoint
CREATE INDEX "duplicate_dismissals_high_idx" ON "duplicate_dismissals" USING btree ("high_organization_id");--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_pair_low_id_organizations_id_fk" FOREIGN KEY ("pair_low_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_pair_high_id_organizations_id_fk" FOREIGN KEY ("pair_high_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organizations_name_key_idx" ON "organizations" USING btree (nullif(regexp_replace(btrim(translate(regexp_replace(regexp_replace("name", '[''’.]', '', 'g'), '[^A-Za-z0-9]+', ' ', 'g'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')), '( (llc|inc|corp|corporation|co|company|ltd|limited))+$', ''), '')) WHERE "organizations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "organizations_domain_key_idx" ON "organizations" USING btree (nullif(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(btrim("domain"), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), '^[a-z][a-z0-9+.-]*://', ''), '[/?#].*$', ''), ':[0-9]*$', ''), '^www[.]', ''), '')) WHERE "organizations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "organizations_website_key_idx" ON "organizations" USING btree (nullif(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(btrim("website"), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), '^[a-z][a-z0-9+.-]*://', ''), '[/?#].*$', ''), ':[0-9]*$', ''), '^www[.]', ''), '')) WHERE "organizations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_open_pair" ON "review_items" USING btree ("pair_low_id","pair_high_id") WHERE "review_items"."resolved_at" IS NULL AND "review_items"."pair_low_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "review_items_pair_high_idx" ON "review_items" USING btree ("pair_high_id");--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_pair_ordered" CHECK (("review_items"."pair_low_id" IS NULL AND "review_items"."pair_high_id" IS NULL) OR ("review_items"."reason" = 'possible_duplicate' AND "review_items"."pair_low_id" < "review_items"."pair_high_id"));