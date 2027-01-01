ALTER TYPE "public"."user_event_action" ADD VALUE 'email_added';--> statement-breakpoint
ALTER TYPE "public"."user_event_action" ADD VALUE 'email_removed';--> statement-breakpoint
ALTER TYPE "public"."user_event_action" ADD VALUE 'merged';--> statement-breakpoint
CREATE TABLE "user_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"email" text NOT NULL,
	"added_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_emails_email_unique" UNIQUE("email"),
	CONSTRAINT "user_emails_email_properlypr" CHECK ("user_emails"."email" = lower("user_emails"."email") AND "user_emails"."email" LIKE '%@properlypr.com')
);
--> statement-breakpoint
ALTER TABLE "user_emails" ADD CONSTRAINT "user_emails_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_emails" ADD CONSTRAINT "user_emails_added_by_id_users_id_fk" FOREIGN KEY ("added_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_emails_user_idx" ON "user_emails" USING btree ("user_id");--> statement-breakpoint
-- Unit 3.31: an address belongs to one person across the whole CRM. The
-- unique constraint above covers user_emails itself; these two triggers cover
-- the other direction (an extra email that is some user's primary address,
-- a user whose primary address is someone's extra email) and raise 23505,
-- the code a unique index raises.
CREATE FUNCTION "user_emails_not_a_primary"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "users" WHERE "email" = NEW."email") THEN
    RAISE EXCEPTION '% is already a user''s sign-in email', NEW."email" USING ERRCODE = '23505', CONSTRAINT = 'user_emails_not_a_primary';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "user_emails_not_a_primary" BEFORE INSERT OR UPDATE OF "email" ON "user_emails" FOR EACH ROW EXECUTE FUNCTION "user_emails_not_a_primary"();--> statement-breakpoint
CREATE FUNCTION "users_email_not_an_extra"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "user_emails" WHERE "email" = NEW."email") THEN
    RAISE EXCEPTION '% is already another user''s sign-in email', NEW."email" USING ERRCODE = '23505', CONSTRAINT = 'users_email_not_an_extra';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "users_email_not_an_extra" BEFORE INSERT OR UPDATE OF "email" ON "users" FOR EACH ROW EXECUTE FUNCTION "users_email_not_an_extra"();
