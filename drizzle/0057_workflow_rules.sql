ALTER TYPE "public"."history_kind" ADD VALUE 'workflow_rule';--> statement-breakpoint
CREATE TABLE "workflow_rule_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"history_id" uuid NOT NULL,
	"actions_done" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"trigger_kind" text NOT NULL,
	"trigger_value" text,
	"conditions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actions" jsonb NOT NULL,
	"position" integer NOT NULL,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_rules_name_length" CHECK (char_length(btrim("workflow_rules"."name")) between 1 and 80),
	CONSTRAINT "workflow_rules_trigger_known" CHECK ("workflow_rules"."trigger_kind" IN ('status_changed', 'rep_assigned', 'lead_reopened')),
	CONSTRAINT "workflow_rules_reopened_no_value" CHECK ("workflow_rules"."trigger_kind" <> 'lead_reopened' OR "workflow_rules"."trigger_value" IS NULL),
	CONSTRAINT "workflow_rules_actions_list" CHECK (jsonb_typeof("workflow_rules"."actions") = 'array' AND jsonb_array_length("workflow_rules"."actions") BETWEEN 1 AND 10)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_known";--> statement-breakpoint
ALTER TABLE "workflow_rule_runs" ADD CONSTRAINT "workflow_rule_runs_rule_id_workflow_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."workflow_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_rule_runs" ADD CONSTRAINT "workflow_rule_runs_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_rule_runs" ADD CONSTRAINT "workflow_rule_runs_history_id_lead_status_history_id_fk" FOREIGN KEY ("history_id") REFERENCES "public"."lead_status_history"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_rules" ADD CONSTRAINT "workflow_rules_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_rules" ADD CONSTRAINT "workflow_rules_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_rule_runs_once" ON "workflow_rule_runs" USING btree ("rule_id","history_id");--> statement-breakpoint
CREATE INDEX "workflow_rule_runs_rule_idx" ON "workflow_rule_runs" USING btree ("rule_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_rules_position_idx" ON "workflow_rules" USING btree ("position");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_known" CHECK ("notifications"."kind" IN ('lead_assigned', 'review_item', 'lead_overdue', 'email_reply', 'step_due', 'overdue_digest', 'mention', 'celebration', 'workflow_rule'));