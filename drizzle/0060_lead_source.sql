ALTER TABLE "leads" ADD COLUMN "source" text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "source_detail" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "source_set_by_id" uuid;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_source_set_by_id_users_id_fk" FOREIGN KEY ("source_set_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leads_source_idx" ON "leads" USING btree ("source");--> statement-breakpoint
-- Unit 4.3b backfill (docs/done/lead-source.md rule 1): the leads that exist now, from their organization's import batch.
-- An N8N batch (it carries the key, or it was named "N8N: <workflow>" by nobody and the key was deleted since) is n8n with the
-- workflow name; a Sales Dialer campaign import's batch (named "Sales Dialer campaign “<name>”", src/server/campaign-import.ts)
-- is campaign_import with the campaign name; any other batch is a CSV file, csv with the file name.
UPDATE "leads" AS l SET
  "source" = CASE
    WHEN b."n8n_key_id" IS NOT NULL OR (b."uploaded_by_id" IS NULL AND b."file_name" LIKE 'N8N: %') THEN 'n8n'
    WHEN b."file_name" LIKE 'Sales Dialer campaign “%”' THEN 'campaign_import'
    ELSE 'csv'
  END,
  "source_detail" = CASE
    WHEN b."n8n_key_id" IS NOT NULL OR (b."uploaded_by_id" IS NULL AND b."file_name" LIKE 'N8N: %') THEN nullif(btrim(regexp_replace(b."file_name", '^N8N: ', '')), '')
    WHEN b."file_name" LIKE 'Sales Dialer campaign “%”' THEN nullif(btrim(substring(b."file_name" FROM '^Sales Dialer campaign “(.*)”$')), '')
    ELSE nullif(btrim(b."file_name"), '')
  END,
  "source_set_by_id" = CASE WHEN b."n8n_key_id" IS NOT NULL THEN NULL ELSE b."uploaded_by_id" END
FROM "organizations" AS o
JOIN "import_batches" AS b ON b."id" = o."import_batch_id"
WHERE o."id" = l."organization_id";--> statement-breakpoint
-- Organizations an N8N push created (the push log's answer says "created") whose batch link is missing: n8n, with the workflow name.
UPDATE "leads" AS l SET "source" = 'n8n', "source_detail" = nullif(btrim(p."workflow_name"), '')
FROM (
  SELECT DISTINCT ON ("organization_id") "organization_id", "workflow_name"
  FROM "n8n_push_log"
  WHERE "organization_id" IS NOT NULL AND "outcome" = 'processed' AND "kind" = 'organization'
    AND "response" -> 'result' ->> 'action' = 'created'
  ORDER BY "organization_id", "created_at"
) AS p
WHERE l."organization_id" = p."organization_id" AND l."source" = 'unknown';--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_source_known" CHECK ("leads"."source" IN ('csv', 'n8n', 'campaign_import', 'hand_add', 'referral', 'api', 'unknown'));
