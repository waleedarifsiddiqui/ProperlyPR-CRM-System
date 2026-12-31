CREATE TABLE "received_email_reads" (
	"user_id" uuid NOT NULL,
	"received_email_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "received_email_reads_user_id_received_email_id_pk" PRIMARY KEY("user_id","received_email_id")
);
--> statement-breakpoint
ALTER TABLE "received_email_reads" ADD CONSTRAINT "received_email_reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "received_email_reads" ADD CONSTRAINT "received_email_reads_received_email_id_received_emails_id_fk" FOREIGN KEY ("received_email_id") REFERENCES "public"."received_emails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "received_email_reads_email_idx" ON "received_email_reads" USING btree ("received_email_id");