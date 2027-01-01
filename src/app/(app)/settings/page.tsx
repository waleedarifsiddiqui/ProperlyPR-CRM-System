import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { ContestSettingsCard } from "@/components/goals/contest-settings";
import { GoalsCard } from "@/components/goals/goals-card";
import { CallScriptsCard } from "@/components/settings/call-scripts-card";
import { CompanyCalendarCard } from "@/components/settings/calendar-connection";
import { CompanyPhoneCard } from "@/components/settings/company-phone";
import { EmailSignatureCard } from "@/components/settings/email-signature";
import { FollowUpTemplatesCard } from "@/components/settings/follow-up-templates";
import { FollowUpTimesCard } from "@/components/settings/follow-up-times";
import { FullExportCard } from "@/components/settings/full-export";
import { LeadRotationCard } from "@/components/settings/lead-rotation";
import { SharedMailboxCard } from "@/components/settings/gmail-connection";
import { LiveSheetCard } from "@/components/settings/live-sheet";
import { SheetsConnectionCard } from "@/components/settings/sheets-connection";
import { NotificationDigestCard } from "@/components/settings/notification-digest";
import { PendingCount } from "@/components/settings/pending-count";
import { ProbabilityCard } from "@/components/settings/probability-card";
import { ScheduledJobsCard } from "@/components/settings/scheduled-jobs";
import { ToursCard } from "@/components/settings/tours-card";
import { YourDetailsCard } from "@/components/settings/your-details";
import { TagsCard } from "@/components/tags/tags-card";
import { WorkflowRulesCard } from "@/components/settings/workflow-rules";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { isLiveSheetPerson } from "@/lib/google-sheets";
import { ROLE_LABEL } from "@/lib/user-types";
import { requireUser } from "@/server/auth";
import { getCompanyCalendar } from "@/server/calendar-connect";
import { listCallScripts } from "@/server/call-scripts";
import { getCompanyPhone, getEmailSignature } from "@/server/company-settings";
import { listDataExports } from "@/server/data-export";
import { getProbabilityCard } from "@/server/deal";
import { getMyDetails, listFollowUpTemplates } from "@/server/email-templates";
import { getContestsSettings } from "@/server/contests";
import { getFollowUpTimes } from "@/server/follow-up";
import { describeFileStorage } from "@/server/file-storage";
import { getGoalsSettings } from "@/server/goals";
import { getSharedMailbox } from "@/server/gmail-connect";
import { listScheduledJobs } from "@/server/job-admin";
import { getLiveSheetCard, getMySheetsConnection } from "@/server/sheets-connect";
import { canAssignReps } from "@/server/lead-access";
import { getLeadRotation } from "@/server/lead-rotation";
import { getDigestMinutes } from "@/server/notification-settings";
import { getPendingUserCount } from "@/server/user-admin";
import { listTagsForAdmin } from "@/server/tags";
import { getMyTourSettings } from "@/server/tours";
import { getWorkflowOptions, listWorkflowRules } from "@/server/workflow-rules";

const section = getSection("settings");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

export default function SettingsPage() {
  return (
    <PageBody>
      <PageHeader title="Settings" description="Who can use the CRM, and what you can do in it." />
      <Suspense fallback={<ListSkeleton rows={2} />}>
        <SettingsIndex />
      </Suspense>
    </PageBody>
  );
}

async function SettingsIndex() {
  const user = await requireUser();
  const admin = user.role === "admin";
  const canConnectLiveSheet = isLiveSheetPerson(user);
  const [
    pending,
    mailbox,
    jobs,
    followUpTimes,
    templates,
    details,
    digestMinutes,
    companyPhone,
    calendar,
    signature,
    rotation,
    tagList,
    probabilities,
    goals,
    contests,
    exports,
    workflowRules,
    workflowOptions,
    callScripts,
    sheets,
    liveSheet,
    tours,
  ] = await Promise.all([
    admin ? getPendingUserCount() : Promise.resolve(null),
    getSharedMailbox(),
    admin ? listScheduledJobs() : Promise.resolve(null),
    admin ? getFollowUpTimes() : Promise.resolve(null),
    admin ? listFollowUpTemplates() : Promise.resolve(null),
    getMyDetails(),
    admin ? getDigestMinutes() : Promise.resolve(null),
    admin ? getCompanyPhone() : Promise.resolve(null),
    admin ? getCompanyCalendar() : Promise.resolve(null),
    admin ? getEmailSignature() : Promise.resolve(null),
    admin ? getLeadRotation() : Promise.resolve(null),
    // Unit 3.4b: the Tags card (admins).
    admin ? listTagsForAdmin() : Promise.resolve(null),
    admin ? getProbabilityCard() : Promise.resolve(null),
    // Unit 4.5a: goals and quotas (admins).
    admin ? getGoalsSettings() : Promise.resolve(null),
    // Unit 4.5b: contests (admins).
    admin ? getContestsSettings() : Promise.resolve(null),
    // Unit 6.4: the Full export card (admins).
    admin ? listDataExports() : Promise.resolve(null),
    // Unit 6.1: the Workflow rules card and what its editor offers (admins).
    admin ? listWorkflowRules() : Promise.resolve(null),
    admin ? getWorkflowOptions() : Promise.resolve(null),
    // Unit 3.11: call scripts (admins).
    admin ? listCallScripts() : Promise.resolve(null),
    // Unit 6.5: everyone's own Google Sheets connection (and the live Sheet's link).
    getMySheetsConnection(),
    // Unit 6.5: the live reporting Sheet's connection (admins, and the person who signs in as social@).
    admin || canConnectLiveSheet ? getLiveSheetCard() : Promise.resolve(null),
    // Unit 3.35: the person's own tours (everyone).
    getMyTourSettings(),
  ]);

  return (
    <div className="mt-6 grid gap-4 md:grid-cols-2">
      {admin ? (
        <Link
          href="/settings/users"
          data-tour="settings-users"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="flex items-center justify-between gap-3">
            <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">Users</span>
            {pending !== null ? <PendingCount initial={pending} /> : null}
          </span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            Approve sign-ups, add people ahead of time, change roles and permissions, disable or remove accounts.
          </span>
        </Link>
      ) : (
        <section aria-labelledby="users-card" className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-4" data-tour="settings-users">
          <h2 id="users-card" className="text-lg font-bold">
            Users
          </h2>
          <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
            Admins only. Ask an admin to approve someone or to change a role or permission.
          </p>
        </section>
      )}

      {admin ? (
        <Link
          href="/settings/n8n"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">N8N</span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            Keys for the N8N workflows that add research: create one per workflow, revoke it, see the latest pushes.
          </span>
        </Link>
      ) : null}

      {/* Unit 6.2: keys for the read-only API, and webhooks (admins; reps see neither card). */}
      {admin ? (
        <Link
          href="/settings/api-keys"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">API keys</span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            Keys that let other tools read the CRM through its API: create one per tool, revoke it, see its latest
            requests.
          </span>
        </Link>
      ) : null}

      {admin ? (
        <Link
          href="/settings/webhooks"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">Webhooks</span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            URLs the CRM tells when a lead is created, changes status or gets a rep, a call is logged or a lead replies:
            add one, send a test, see the latest deliveries.
          </span>
        </Link>
      ) : null}

      {admin ? (
        <Link
          href="/settings/instantly"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">Instantly</span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            Connect Instantly&apos;s email events to the CRM, see what each event does and the latest deliveries.
          </span>
        </Link>
      ) : null}

      {/* Unit 2.17: import a Sales Dialer campaign's contacts as leads (admins). */}
      {admin ? (
        <Link
          href="/settings/justcall"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">JustCall</span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            Import a Sales Dialer campaign&apos;s contacts as leads, so calls from it reach their lead instead of Review.
          </span>
        </Link>
      ) : null}

      {admin ? (
        <Link
          href="/settings/outreach-removals"
          className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
        >
          <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">Leaving outreach</span>
          <span className="text-[0.9375rem] leading-relaxed text-copy">
            Leads the CRM took out of JustCall and Instantly campaigns because they became do not call, paused or trashed:
            the latest removals, Retry for failed ones, and queueing leads blocked before this existed.
          </span>
        </Link>
      ) : null}

      <section aria-labelledby="you-card" className="rounded-panel bg-sheet px-5 py-4" data-tour="settings-your-access">
        <h2 id="you-card" className="text-lg font-bold">
          Your access
        </h2>
        <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[0.9375rem]">
          <dt className="text-copy">Account</dt>
          <dd className="break-all">{user.email}</dd>
          <dt className="text-copy">Role</dt>
          <dd>{ROLE_LABEL[user.role]}</dd>
          <dt className="text-copy">Assign reps</dt>
          <dd>{canAssignReps(user) ? "Yes" : "No, ask an admin"}</dd>
        </dl>
      </section>

      {/* Unit 4.5a: goals per rep and for the team, with history, and the leaderboard's default (admins; full width). */}
      {goals ? <GoalsCard initial={goals} /> : null}

      {/* Unit 3.6 (done rule files.md 7): where files on leads are kept. */}
      <FilesStorageCard />

      {/* Unit 4.5b: contests, create, edit before the start, cancel, and the history (admins; full width). */}
      {contests ? <ContestSettingsCard initial={contests} /> : null}

      {/* Unit 2.15: the shared mailbox every email goes from, for admins and hunza.k (Connect and
          Disconnect for hunza.k only); reps see nothing about Gmail here. */}
      {admin || mailbox.canConnect ? <SharedMailboxCard initial={mailbox} /> : null}

      {/* Unit 3.19a: the one company meetings calendar every meeting goes on (admins; reps see no calendar card). */}
      {calendar ? <CompanyCalendarCard initial={calendar} /> : null}

      {/* Unit 6.5: the person's own Google Sheets (Send to Google Sheet, import from a Sheet link; everyone). */}
      <SheetsConnectionCard initial={sheets} />

      {/* Unit 6.5: the live reporting Sheet on social@properlypr.com (admins, and social@ to connect). */}
      {liveSheet ? <LiveSheetCard initial={liveSheet} /> : null}

      {/* Unit 5.4: the in-app timer's jobs, their last run and error, and Run now (admins). */}
      {jobs ? <ScheduledJobsCard jobs={jobs} /> : null}

      {/* Unit 6.4: every table as CSV in a zip, its progress and the last 10 exports (admins). */}
      {exports ? <FullExportCard initial={exports} /> : null}

      {/* Unit 3.7a-1: the times of day follow-up steps are due at (admins). */}
      {followUpTimes ? <FollowUpTimesCard initial={followUpTimes} /> : null}

      {/* Unit 3.2b: when the admin digest of overdue follow-ups goes (admins). */}
      {digestMinutes !== null ? <NotificationDigestCard initial={digestMinutes} /> : null}

      {/* Unit 5.2: the one shared number; since unit 3.23 it is in Hunza Khan's signature (admins). */}
      {companyPhone ? <CompanyPhoneCard initial={companyPhone} /> : null}

      {/* Unit 3.23: Hunza Khan's signature under every email, beside the company phone it shows (admins). */}
      {signature && companyPhone ? <EmailSignatureCard initial={signature} companyPhone={companyPhone.phone} /> : null}

      {/* Unit 3.3: the lead rotation the assignment rules give new leads out by (admins). */}
      {rotation ? <LeadRotationCard initial={rotation} /> : null}

      {/* Unit 4.1: each status's probability, for the deal's weighted value (admins). */}
      {probabilities ? <ProbabilityCard initial={probabilities} /> : null}

      {/* Unit 3.7a-2: the person's own phone (everyone, own row); since unit 5.2 no email uses it. */}
      <YourDetailsCard initial={details} />

      {/* Unit 3.35 (first-run-tours.md 3): the person's own Tours switch and "Restart tours" (everyone, own row). */}
      <ToursCard initial={tours} />

      {/* Unit 3.4b (duplicates.md 6): create, rename, recolour and delete tags (admins). */}
      {tagList ? <TagsCard initial={tagList} /> : null}

      {/* Unit 6.1 (platform.md 1-3): "when … then …" rules on status changes, new reps and reopens (admins). */}
      {workflowRules && workflowOptions ? <WorkflowRulesCard initial={workflowRules} options={workflowOptions} /> : null}

      {/* Unit 3.7a-2: the follow-up email templates, subject and body per step (admins). */}
      {templates ? <FollowUpTemplatesCard initial={templates} /> : null}

      {/* Unit 3.11 (call-scripts.md 1 and 3): the call scripts reps see beside the dialer (admins write them). */}
      {callScripts ? <CallScriptsCard initial={callScripts} /> : null}

      {/* Unit 2.14: the dock's calls and emails that matched no lead. */}
      <Link
        href="/settings/calls-and-emails"
        data-tour="settings-calls-and-emails"
        className="group flex min-w-0 flex-col gap-1 rounded-panel border border-ruling bg-sheet px-5 py-4 hover:border-copy"
      >
        <span className="text-lg font-bold group-hover:underline group-hover:underline-offset-2">
          {admin ? "Calls and emails from the dock" : "My calls and emails"}
        </span>
        <span className="text-[0.9375rem] leading-relaxed text-copy">
          {admin
            ? "Everyone's calls and emails from the JustCall and Email pills to numbers and addresses that aren't on any lead."
            : "Your calls and emails from the JustCall and Email pills to numbers and addresses that aren't on any lead."}
        </span>
      </Link>
    </div>
  );
}

/** Unit 3.6 (done rule files.md 7): the Railway bucket, or this machine's disk without the S3 variables. */
function FilesStorageCard() {
  const storage = describeFileStorage();
  return (
    <section aria-labelledby="files-card" className="rounded-panel bg-sheet px-5 py-4" data-files-storage={storage.kind}>
      <h2 id="files-card" className="text-lg font-bold">
        Files
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed">{storage.text}</p>
      {storage.warning ? <p className="mt-1 text-[0.9375rem] leading-relaxed text-stop">{storage.warning}</p> : null}
    </section>
  );
}
