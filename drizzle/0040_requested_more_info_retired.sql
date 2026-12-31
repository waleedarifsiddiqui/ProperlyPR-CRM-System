ALTER TABLE "lead_status_history" ADD COLUMN "request_key" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "lead_status_history_request_key" ON "lead_status_history" USING btree ("lead_id","request_key") WHERE "lead_status_history"."request_key" IS NOT NULL;--> statement-breakpoint
-- Unit 3.18 with Run 4's R08 (done rules requested-more-info.md 1-3, second-walkthrough-runs.md R08):
-- Requested more info is retired. Every lead on it (Trash included, so a restore never brings it back)
-- moves to Email requested with one timeline row by the CRM saying so. The row logs no outcome
-- (logs_outcome stays false), so no follow-up starts: nobody logged a call. The enum value stays for
-- the history rows that name it.
WITH "moved" AS (
	UPDATE "leads"
	SET "status" = 'email_requested', "version" = "version" + 1, "updated_at" = now()
	WHERE "status" = 'requested_more_info'
	RETURNING "id"
)
INSERT INTO "lead_status_history" ("lead_id", "kind", "from_status", "to_status", "source", "note")
SELECT "id", 'status_change', 'requested_more_info', 'email_requested', 'crm',
	'Requested more info was retired: moved to Email requested. No follow-up was started (nobody logged a call).'
FROM "moved";
