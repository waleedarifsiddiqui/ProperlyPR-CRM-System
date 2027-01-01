/**
 * Unit 6.1, workflow rules (done rules docs/done/platform.md 1-3): the
 * shapes stored in `workflow_rules.conditions`, `workflow_rules.actions` and
 * `workflow_rule_runs.actions_done`. Types only and free of imports, so the
 * Drizzle schema, the server and client components can all use them. The
 * checks and words are in src/lib/workflow-rules.ts.
 */

/**
 * What starts a rule (rule 1):
 * - `status_changed`: the lead's status changed (to `triggerValue`, or to any status when it is null);
 * - `rep_assigned`: the lead was given a rep (`triggerValue`, or anyone when null), by a person,
 *   a call claiming it, or the assignment rules' rotation (unit 3.3);
 * - `lead_reopened`: the lead came back from Trash, or left Closed for now or Nurture for another status.
 */
export type WorkflowTriggerKind = "status_changed" | "rep_assigned" | "lead_reopened";

/** Optional conditions; every one given must match the lead (rule 1). Text is compared ignoring case and outer spaces. */
export interface WorkflowConditions {
  /** The lead's imported work tab. */
  workTab?: string;
  /** The organization's industry. */
  industry?: string;
  /** Two-letter US state, read from the organization's mailing address. */
  state?: string;
  /** The lead carries this tag. */
  tagId?: string;
}

/** Who a notification or task is for: the lead's rep at the time, or a named person (a user id). */
export type WorkflowPerson = "rep" | string;

/** A bell notification (in-app only; nothing is sent anywhere). */
export interface WorkflowNotifyAction {
  kind: "notify";
  to: WorkflowPerson;
  message: string;
}

/** A task on the lead. Due `dueInDays` business days on, at Settings' first follow-up time unless `time` ("HH:MM", US Eastern) is given. */
export interface WorkflowTaskAction {
  kind: "task";
  title: string;
  dueInDays: number;
  owner: WorkflowPerson;
  time?: string;
}

/** Add a tag to the lead, or take it off. */
export interface WorkflowTagAction {
  kind: "add_tag" | "remove_tag";
  tagId: string;
}

export type WorkflowAction = WorkflowNotifyAction | WorkflowTaskAction | WorkflowTagAction;

/** What one action did when its rule ran, or why it was skipped (the run log). */
export interface WorkflowActionDone {
  kind: WorkflowAction["kind"];
  /** True when the action was carried out; false when it was skipped. */
  done: boolean;
  /** "Notified Eman", "Created task “Call back” for Sehar", "Skipped: the lead has no rep". */
  text: string;
}
