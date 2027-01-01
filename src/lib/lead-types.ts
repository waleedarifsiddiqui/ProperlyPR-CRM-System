import type { ScriptSheetSummary } from "./call-scripts";
import type { TimelineCoaching } from "./call-scoring";
import type { CommentView, MentionChoice } from "./comments";
import type { ContactView } from "./contacts";
import type { StatusProbabilities } from "./deal";
import type { FollowUpView } from "./follow-up-view";
import type { LeadMeetingsView } from "./meetings";
import type { LeadSource } from "./lead-source";
import type { LeadObligation } from "./obligation";
import type { SlotCalendar } from "./meeting-state";
import type { ContactStop, OutreachBlock } from "./outreach";
import type { OutreachRemovals } from "./outreach-removals";
import type { DialerCampaignView } from "./sales-dialer";
import type { LeadStatus } from "./status-values";
import type { NotificationSummary } from "./task-summary";
import type { TagChip } from "./tags";
import type { TaskOwnerChoice, TaskView } from "./tasks";

/**
 * Shapes the server sends to the browser. Types only, so client components
 * can import them without pulling in server code. Every field is plain JSON
 * (dates as strings) so the same shape travels through Server Components,
 * Server Actions, route handlers and server-sent events.
 */

export type EmailAllowed = "yes" | "no" | "unknown";

/** One row on the board, in the table, on Today. */
export interface LeadSummary {
  id: string;
  organizationId: string;
  organizationName: string;
  industry: string | null;
  mailingAddress: string | null;
  website: string | null;
  personName: string | null;
  contactRole: string | null;
  /** Ten digits or null. */
  phone: string | null;
  workingEmail: string | null;
  publishedEmailCandidate: string | null;
  emailAllowed: EmailAllowed;
  workTab: string | null;
  status: LeadStatus;
  nextStep: string | null;
  /** YYYY-MM-DD. */
  dueDate: string | null;
  /** ISO instant. */
  agreedTime: string | null;
  doNotCall: boolean;
  /**
   * Why the CRM won't contact this lead, or null (unit 2.3c): do not call, or
   * an open Review item saying its phone is a do-not-call lead's number.
   * Screens show no Call or Email links when it is set; the server refuses
   * outreach on its own (src/server/outreach.ts).
   */
  outreachBlock: OutreachBlock | null;
  /**
   * When the lead was last sent to JustCall as a contact (unit 2.4), ISO
   * instant, or null if never. Screens show "In JustCall since …".
   */
  justcallExportedAt: string | null;
  /**
   * Do not email (unit 2.7): the lead unsubscribed or replied "stop" through
   * Instantly. Screens show "Do not email · unsubscribed on …" and no Email
   * link; the server refuses every email channel (`assertEmailAllowed`).
   * Calls are not affected. Only an admin clears it.
   */
  doNotEmail: boolean;
  /** Why, as shown ("unsubscribed", "replied “stop”"); null when not marked. */
  doNotEmailReason: string | null;
  /** When it was marked, ISO instant; null when not marked. */
  doNotEmailAt: string | null;
  assignedRepId: string | null;
  assignedRepName: string | null;
  /** The CSV import that created the organization, if any (the batch filter). */
  importBatchId: string | null;
  version: number;
  /** ISO instant. */
  updatedAt: string;
  /**
   * Unit 3.4b: the lead's tags, in name order (chips on the Organizations list,
   * the record and the slide-over). Absent on summaries built outside the
   * server's lead queries.
   */
  tags?: TagChip[];
  /**
   * Run 2, the shared rule: what the lead owes next (type, task, due time,
   * owner) and its one state, derived by src/server/obligation.ts. Every
   * screen reads next step, due time, owner and list membership from it,
   * not from `nextStep` / `dueDate` / `workTab` (stored history). Read it
   * through `obligationOf` (src/lib/obligation.ts): summaries built outside
   * the server's lead queries have none.
   */
  obligation?: LeadObligation;
  /**
   * Unit 8.4 (rep-workflow-fixes.md 4): what the company calendar says about the
   * agreed meeting slot (`slotCalendarSql`, src/server/meeting-state.ts), for the
   * meeting's state beside Meeting booked (`meetingStateOf`, src/lib/meeting-state.ts).
   * Null when the lead isn't Meeting booked with a time; absent outside the server's lead queries.
   */
  meetingSlot?: SlotCalendar | null;
  /**
   * Unit 4.1 (done rule reporting.md 1): the deal's value in US cents and its
   * expected close date (YYYY-MM-DD), or null when not entered. Optional only
   * so summaries built outside the server's lead queries still fit; every
   * server query fills them (src/server/lead-summary.ts).
   */
  dealValueCents?: number | null;
  expectedCloseDate?: string | null;
  /**
   * Unit 4.3b (done rule lead-source.md 3): where the lead came from (the
   * Source filter reads it for live changes). Optional only so summaries
   * built outside the server's lead queries still fit; every server query
   * fills it. The detail is on `LeadDetail`, shaped for the viewer.
   */
  source?: LeadSource;
}

/**
 * "edit": someone changed the organization's or contact's details (unit 1.5).
 * "trashed" / "restored": moved to Trash and back; "dnc_cleared": an admin
 * cleared the do-not-call flag, with their reason as the note (unit 1.7).
 * "justcall_export": someone sent the lead to JustCall as a contact (unit 2.4).
 * "justcall_call": someone started a call to the lead from the CRM through
 * JustCall (unit 2.6); its outcome comes back through the webhook.
 * "instantly_event": an Instantly.ai email event that didn't move the status
 * (unit 2.7); the note is its line ("Email opened: …"). "dne_cleared": an
 * admin cleared do not email, with the reason as the note.
 * "instantly_campaign_add": someone added the lead to an Instantly campaign
 * from the CRM (unit 2.8); the note's first line names the campaign.
 * "email_sent": someone sent the lead an email from the CRM through their own
 * Google Workspace mailbox (unit 2.10); the note's first line is the subject,
 * the second says from and to which address.
 * "instantly_reply_sent": someone answered a reply to an Instantly campaign
 * from the CRM, through Instantly and the campaign's mailbox (unit 2.9); the
 * note's first line is the subject, the second "From <mailbox> to <address>".
 * "outreach_removed": the CRM took the lead out of JustCall or an Instantly
 * campaign on its own, or couldn't (unit 2.12); by "CRM (automatic)".
 */
export type TimelineKind =
  | "status_change"
  | "note"
  | "assignment"
  | "edit"
  | "trashed"
  | "restored"
  | "dnc_cleared"
  | "justcall_export"
  | "justcall_call"
  | "instantly_event"
  | "dne_cleared"
  | "instantly_campaign_add"
  | "email_sent"
  | "instantly_reply_sent"
  | "outreach_removed"
  | "task_created"
  | "task_completed"
  | "task_edited"
  | "task_deleted"
  | "task_cancelled"
  // Unit 2.16: added to a JustCall Sales Dialer campaign by a person; taken out by the CRM.
  | "dialer_campaign_added"
  | "dialer_campaign_removed"
  // Unit 5.4: an email from the lead arrived in the shared mailbox ("Reply from <name> <address>: '<subject>'").
  | "email_received"
  // Unit 3.7a-1: the follow-up system's rows, by "CRM (automatic)": a track started, a step done and the
  // next one set, a track finished (moving the lead to Nurture or Closed for now), stopped or replaced.
  | "track_started"
  | "track_step"
  | "track_ended"
  // Unit 5.6: a meeting moved or cancelled (in Google Calendar or the CRM), an outcome logged, a cancellation answered.
  | "meeting"
  // Unit 3.5: a comment written, edited or removed. Never a `lead_status_history` row: only a live `lead.changed`'s
  // change carries it (comments live in `lead_comments` and reach the timeline as `LeadDetail.comments`).
  | "comment"
  // Unit 3.6: a person added a file to the lead or removed one; the note is the file's display name.
  | "file_added"
  | "file_removed"
  // Unit 6.1: a workflow rule acted on the lead (notified someone, created a task, added or removed a tag); by
  // "Workflow rules", the note names the rule and the action ("Rule “Hot leads” added tag Hot").
  | "workflow_rule";

/**
 * Where a timeline entry came from. `instantly` (unit 2.7): Instantly.ai's
 * webhook. `mailbox` (unit 5.4): an email read from the shared mailbox.
 * `calendar` (unit 5.6): a change made in the rep's Google Calendar.
 * `rules` (unit 3.3): the lead assignment rules gave the lead a rep.
 */
export type TimelineSource = "manual" | "justcall" | "import" | "n8n" | "instantly" | "crm" | "mailbox" | "calendar" | "rules";

/** Unit 5.4: the email behind an `email_received` timeline row. */
export interface TimelineEmail {
  /** The `received_emails` row (what "Reply" answers). */
  id: string;
  fromName: string | null;
  fromEmail: string;
  subject: string;
  /** The message's own words, quoted earlier messages left out. */
  text: string;
  attachmentNames: string[];
  /** ISO instant it arrived. */
  receivedAt: string;
}

export interface TimelineEntry {
  id: string;
  kind: TimelineKind;
  fromStatus: LeadStatus | null;
  toStatus: LeadStatus;
  note: string | null;
  source: TimelineSource;
  /**
   * A person's name, "N8N (workflow name)" for an N8N push (unit 2.5),
   * "Instantly" for Instantly's events (unit 2.7); null for JustCall and imports.
   */
  actorName: string | null;
  /** ISO instant. */
  at: string;
  /** Unit 5.4: the email an `email_received` row is about (its text is shown folded). */
  email?: TimelineEmail | null;
  /**
   * Unit 3.11: on a `justcall_call` ("Call started") row, the person's call-script tick sheets for that call
   * that JustCall hasn't (yet) put on a call; once it reports the call, the sheet shows on the call instead.
   */
  scriptSheets?: ScriptSheetSummary[];
  /**
   * Unit 4.6: on a `justcall_call` row, the coaching score in short of the call it started, once scored; only for
   * the call's rep and admins (the full notes are on the call in the Calls panel).
   */
  coaching?: TimelineCoaching;
}

export interface LeadDetail extends LeadSummary {
  /** Unit 4.3b: where the lead came from (always filled on the record and the slide-over). */
  source: LeadSource;
  /**
   * Unit 4.3b: the file, campaign or workflow name, "referred by" or "from
   * call", as this viewer may see it: a file, campaign or workflow name only
   * for admins and the person who imported it (the Came-from rule,
   * `visibleSourceDetail`); null otherwise or when there is none.
   */
  sourceDetail: string | null;
  /**
   * Unit 4.3b: the source `sourceDetail` belongs to. A live update carries the
   * new `source` but not the detail (the summary is the same for every
   * viewer), so the detail is shown only while the two still match.
   */
  sourceDetailOf: LeadSource;
  /** Unit 4.3b (rule 4): whether the viewer may correct the source (admins only). */
  canEditSource: boolean;
  ein: string | null;
  domain: string | null;
  focusArea: string | null;
  mission: string | null;
  reportedRevenueUsd: number | null;
  taxPeriod: string | null;
  researchNotes: string | null;
  researchSource: string | null;
  permissionEvidence: string | null;
  /** The Status column of the CSV row it was imported from, for reference. */
  importedStatus: string | null;
  timeline: TimelineEntry[];
  /** Whether the viewer may change status and add notes. */
  canEdit: boolean;
  /**
   * Whether the viewer may edit the working fields (next step, due date,
   * agreed time, work tab) and mark the lead do not call: admins, and reps on
   * their own and unassigned leads (unit 1.6).
   */
  canEditWork: boolean;
  /** Whether the viewer may take this lead for themselves: it has no rep ("Assign to me", unit 1.6). */
  canClaim: boolean;
  /** Whether the viewer may change the rep (admins, and reps allowed to assign reps). */
  canAssign: boolean;
  /** Whether the viewer may unassign the lead from the record and the slide-over (admins only, unit 2.11). */
  canUnassign: boolean;
  /** Whether the viewer may clear do not email (admins only, unit 2.7). */
  canClearDoNotEmail: boolean;
  /** The Instantly campaigns the CRM put the lead in and it hasn't left (unit 2.8), oldest first. */
  instantlyCampaigns: LeadCampaignView[];
  /** Unit 2.16: the JustCall Sales Dialer campaigns the CRM put the lead in and it hasn't left, oldest first. */
  dialerCampaigns: DialerCampaignView[];
  /**
   * Unit 2.12: the latest removal from JustCall and from Instantly ("Being
   * removed…", failed, or done), shown on the JustCall and Instantly rows.
   */
  outreachRemovals: OutreachRemovals;
  /** Whether the viewer may retry a failed removal (admins only, unit 2.12). */
  canRetryRemovals: boolean;
  /** Unit 3.1a: the lead's tasks, open ones soonest first, then done and cancelled ones. */
  tasks: TaskView[];
  /** Unit 3.1a: whether the viewer may add a task to it (the same people who may change the lead). */
  canAddTask: boolean;
  /** Unit 3.1a: who an admin may give a task to (approved people who can see the lead); empty for reps. */
  taskOwnerChoices: TaskOwnerChoice[];
  /** Unit 3.7a-2: the lead's follow-up track for the Follow-up panel (running, ended, or none). */
  followUp: FollowUpView;
  /** Unit 5.6: the lead's meetings and whether the viewer can book one (the record's Meetings section). */
  meetings: LeadMeetingsView;
  /**
   * R06: the lead's contact stop (do not call, a paused phone, or do not
   * email) with who set it, when and why, for the one "Contact stopped" state
   * on the record and the slide-over; null when nothing stops contacting it.
   */
  contactStop: ContactStop | null;
  /** R06: whether the viewer may clear a do-not-call stop (admins, on the Do Not Call page). */
  canClearDoNotCall: boolean;
  /** Unit 3.5 (comments.md rule 1): the lead's comments, oldest first; the timeline shows them in order with its entries. */
  comments: CommentView[];
  /** Unit 3.5 (rule 2): approved users the "@" picker offers. */
  mentionChoices: MentionChoice[];
  /**
   * Unit 3.5 (rule 4): set when the viewer can see this lead only because a
   * comment mentions them: the record is read-only for them (every `can…`
   * above is false; they may still comment) and says who mentioned them.
   */
  mentionAccess: { authorName: string } | null;
  /**
   * Unit 4.1 (done rule reporting.md 2): every status's probability as set on
   * Settings, read when the record loads. The Deal block derives the lead's
   * probability and weighted value from its current status with these
   * (`forecastValue`, src/lib/deal.ts), so a status change shows at once.
   */
  statusProbabilities: StatusProbabilities;
  /**
   * Unit 3.10 (done rules several-contacts.md 1 and 2): the lead's contacts,
   * the primary first (whose name, phone and email the lead's own fields
   * mirror), for the Contacts list and the Call and Email pickers.
   */
  contacts: ContactView[];
}

/** "In Instantly campaign X since …" on the record and the slide-over (unit 2.8). */
export interface LeadCampaignView {
  campaignId: string;
  campaignName: string;
  /** ISO instant. */
  addedAt: string;
  addedByName: string | null;
}

/** A change on the team feed ("Changed today"). */
export interface ChangeEntry {
  id: string;
  leadId: string;
  organizationName: string;
  kind: TimelineKind;
  fromStatus: LeadStatus | null;
  toStatus: LeadStatus;
  note: string | null;
  actorName: string | null;
  /** Where the change came from (unit 2.1): `justcall` for the JustCall webhook, whose changes have no author. */
  source?: TimelineSource;
  at: string;
}

export interface TodayData {
  /** Eastern date, YYYY-MM-DD. */
  today: string;
  /** Leads with an agreed call-back or meeting time today, earliest first. */
  agreed: LeadSummary[];
  /** Open leads due today without a time agreed today. */
  dueToday: LeadSummary[];
  /** Open leads whose due date has passed, oldest first. */
  overdue: LeadSummary[];
  /** Status changes and notes made today across the team (that the viewer can see). */
  changes: ChangeEntry[];
}

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: "admin" | "rep";
  status: "pending" | "approved" | "disabled";
}

export interface LeadPage {
  rows: LeadSummary[];
  total: number;
  page: number;
  pageSize: number;
  /**
   * How many of the `total` matching leads Download CSV would write: every one
   * that isn't do-not-call, before the row cap (EXPORT_LIMIT in lead-query.ts).
   */
  downloadable: number;
}

/** What a mutation sends back to the browser. */
export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** A change pushed to open screens over server-sent events. */
export type ClientEvent =
  | { type: "lead.changed"; id: string; lead: LeadSummary; change: ChangeEntry }
  | {
      type: "lead.hidden";
      id: string;
      leadId: string;
      /** "trashed": it was moved to Trash (unit 1.7); otherwise it was given to another rep. */
      reason?: "trashed";
    }
  | {
      /**
       * A CSV import added or updated organizations (unit 1.4). One event per
       * import instead of one per lead; open screens re-run their server
       * query, which applies each person's own visibility.
       */
      type: "leads.imported";
      id: string;
      batchId: string;
      /**
       * Leads the import gave to another rep that this person could see
       * before and can't any more. Their screens drop them at once, the same
       * way as for `lead.hidden` (unit 1.5).
       */
      hiddenLeadIds: string[];
    }
  | {
      /**
       * User management changed (unit 1.3). `pendingCount` is the number of
       * people waiting for approval, for admins only (null for everyone else).
       * `you` means this person's own account changed. `snapshot` marks the
       * count sent when the stream opens, which is not a change.
       */
      type: "users.changed";
      id: string;
      pendingCount: number | null;
      /** The account that changed (admins only; null for everyone else). */
      subjectId: string | null;
      you: boolean;
      snapshot?: boolean;
    }
  | {
      /**
       * JustCall stored a call or its AI report without changing a lead
       * (unit 2.3). Open Calls lists and the lead's Calls panel re-read it.
       * `leadId` only when this person may see the lead.
       */
      type: "call.changed";
      id: string;
      callId: string;
      leadId: string | null;
    }
  | {
      /**
       * The lead's Instantly conversation changed without a timeline entry
       * (unit 2.9: emails read from Instantly). Its open record re-reads it.
       */
      type: "conversation.changed";
      id: string;
      leadId: string;
    }
  | {
      /**
       * Tasks on the lead changed (unit 3.1a): added, completed, edited,
       * reopened, deleted, or cancelled because the lead became do not call.
       * Open records re-read the lead; `mine` says the change touched a task
       * of this person's (unit 3.1b's Today list and bell listen for it).
       */
      type: "task.changed";
      id: string;
      leadId: string;
      mine: boolean;
    }
  | {
      /**
       * This person's notification bell (unit 3.1b): their overdue, due-today
       * and new tasks, counted by the server. Sent when the stream opens
       * (`snapshot`) and again after every change that may move it.
       */
      type: "tasks.summary";
      id: string;
      summary: NotificationSummary;
      snapshot?: boolean;
    }
  | {
      /**
       * The shared mailbox (hunza.k@properlypr.com, unit 2.15) was connected,
       * disconnected or forgotten. Open compose panels say at once whether
       * anyone can send; Settings re-reads its state.
       */
      type: "mailbox.changed";
      id: string;
      connected: boolean;
    };
