ALTER TABLE "calls" ADD COLUMN "call_type" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "missed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "missed_reason" text;--> statement-breakpoint
CREATE INDEX "calls_missed_idx" ON "calls" USING btree ("started_at") WHERE "calls"."missed";