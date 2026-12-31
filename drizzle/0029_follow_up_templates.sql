CREATE TABLE "email_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_templates_key_present" CHECK (length(btrim("email_templates"."key")) > 0),
	CONSTRAINT "email_templates_subject_length" CHECK (length(btrim("email_templates"."subject")) BETWEEN 1 AND 200),
	CONSTRAINT "email_templates_body_length" CHECK (length(btrim("email_templates"."body")) BETWEEN 1 AND 20000)
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "email_templates" ADD CONSTRAINT "email_templates_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_templates_key" ON "email_templates" USING btree ("key");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_phone_digits" CHECK ("users"."phone" IS NULL OR "users"."phone" ~ '^[0-9]{10}$');--> statement-breakpoint
INSERT INTO "email_templates" ("key", "subject", "body") VALUES
	(E'follow_up.email_requested.first', E'ProperlyPR: the information you asked for', E'Hi {first_name},\n\nThank you for your interest in ProperlyPR. As promised, here is a short overview: we help organizations like {organization} get their story in front of the right press, from finding the angle to placing it with reporters who cover your field.\n\nIf there is anything specific you''d like to see, such as examples of our work or pricing, just reply and I''ll send it over.\n\nI''ll give you a call in a couple of days to answer any questions. If it''s easier, reply here or call me on {rep_phone}.\n\nBest,\n{rep_name}\nProperlyPR'),
	(E'follow_up.email_requested.again', E'Following up on my email to {organization}', E'Hi {first_name},\n\nI tried calling just now to follow up on the information I sent over and missed you.\n\nDid you have a chance to look at it? I''m happy to walk you through it on a short call; just reply with a time that suits you, or call me on {rep_phone}.\n\nBest,\n{rep_name}\nProperlyPR'),
	(E'follow_up.nurture.30', E'Checking in from ProperlyPR', E'Hi {first_name},\n\nIt''s been about a month since we spoke, so I wanted to check in and see how things are going at {organization}.\n\nIf press coverage is on your list for the coming months, I''d be glad to share a few ideas. You can reach me on {rep_phone}.\n\nBest,\n{rep_name}\nProperlyPR'),
	(E'follow_up.nurture.60', E'A quick hello from ProperlyPR', E'Hi {first_name},\n\nI hope all is well at {organization}. I''m checking in once more in case your plans have changed since we last spoke.\n\nIf you''d like to talk about getting {organization} in the news, reply here or call me on {rep_phone}.\n\nBest,\n{rep_name}\nProperlyPR'),
	(E'follow_up.nurture.90', E'Checking in from ProperlyPR', E'Hi {first_name},\n\nIt''s been a little while, so I wanted to check in and see what''s coming up at {organization}.\n\nWhenever press coverage is a priority, I''m happy to help. Reply here or call me on {rep_phone}.\n\nBest,\n{rep_name}\nProperlyPR')
ON CONFLICT ("key") DO NOTHING;