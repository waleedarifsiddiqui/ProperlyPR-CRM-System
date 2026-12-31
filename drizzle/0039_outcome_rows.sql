ALTER TABLE "lead_status_history" ADD COLUMN "logs_outcome" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Unit 3.7e (done rule follow-up.md 1a): the rows already written that logged an outcome under the
-- rules before 3.7e: a person's status change with a note, and JustCall's status changes (its dispositions).
UPDATE "lead_status_history"
SET "logs_outcome" = true
WHERE "kind" = 'status_change'
	AND "from_status" IS NOT NULL
	AND (
		"source" = 'justcall'
		OR ("source" = 'manual' AND "note" IS NOT NULL AND btrim("note") <> '')
	);
