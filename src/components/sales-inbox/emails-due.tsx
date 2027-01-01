"use client";

import { useRouter } from "next/navigation";
import { useMemo, useSyncExternalStore, useTransition } from "react";
import type { TeamMember } from "@/lib/lead-types";
import { inboxHref, type DueItem, type EmailsDue } from "@/lib/sales-inbox";
import { overdueFor } from "@/lib/task-summary";
import { EmailButton } from "@/components/email/email-button";
import { FollowUpChip } from "@/components/leads/follow-up-chip";
import { FilterMenu } from "@/components/leads/filter-bar";
import { OverdueChip } from "@/components/leads/lead-tasks";
import { EasternDueTime, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * "Emails due" (unit 5.1; done rule inbox-templates.md 3): the follow-up
 * steps that send an email, due today (US Eastern day) or overdue, most overdue
 * first. Reps see their own; admins everyone's, with a rep filter. Each row
 * opens the compose panel from the step (`EmailButton` with the step: its
 * template, or the AI draft when one is ready), and sending from there
 * completes the step, as from the record and Today. A step whose lead may not
 * be emailed says why instead (the server refuses those anyway).
 *
 * Only email steps exist so far; a "Send text" step (unit 5.5, after SMS)
 * will list here with its own action (`DueItem.channel`).
 *
 * "Overdue" is worked out against the server's time while hydrating, then the
 * browser's 15-second clock, as on Today.
 */
export function EmailsDueList({ data, team }: { data: EmailsDue; team: TeamMember[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const hydrated = useHydrated();
  const clock = useNow();
  const now = useMemo(() => new Date(clock ?? data.now), [clock, data.now]);
  const everyone = data.scope === "everyone";
  const overdue = data.items.filter((i) => new Date(i.dueAt).getTime() < now.getTime());
  const today = data.items.filter((i) => new Date(i.dueAt).getTime() >= now.getTime());
  // Run 4, R10: the steps' leads in the order shown (each once), for the slide-over's Previous and Next.
  useRegisterLeadSequence([...new Set([...overdue, ...today].filter((i) => i.lead.canEdit).map((i) => i.lead.id))]);

  return (
    <section aria-labelledby="emails-due-title" className="mt-4 rounded-panel bg-sheet p-4 sm:p-5" data-emails-due={data.scope}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id="emails-due-title" className="text-lg font-bold wrap-break-word">
            {data.owner ? `${data.owner.name}'s emails due` : everyone ? "Everyone's emails due" : "Your emails due"}
          </h2>
          <p className="text-sm text-copy" data-emails-due-summary>
            {data.items.length === 0
              ? "Nothing due today."
              : `${[overdue.length ? `${overdue.length} overdue` : null, today.length ? `${today.length} due later today` : null].filter(Boolean).join(", ")}. Due times in US Eastern time (ET), with the lead's time under each.`}
          </p>
        </div>
        {everyone ? (
          <FilterMenu
            label="Rep"
            summary={data.owner?.name ?? null}
            options={team.map((t) => ({ value: t.id, label: t.name }))}
            selected={data.owner ? [data.owner.id] : []}
            onChange={(values) => startTransition(() => router.replace(inboxHref({ tab: "due", rep: values[0] ?? null }), { scroll: false }))}
            single
          />
        ) : null}
      </div>

      <div className={pending ? "opacity-70" : ""} aria-busy={pending}>
        {data.items.length === 0 ? (
          <p className="mt-3 text-[0.9375rem]" data-no-emails-due>
            <span className="font-semibold">No follow-up emails due.</span>{" "}
            <span className="text-copy">
              An email step of a follow-up track shows here on the day it is due, and stays until it is sent or completed.
            </span>
          </p>
        ) : (
          <>
            <DueGroup label="Overdue" kind="overdue" items={overdue} now={now} everyone={everyone} hydrated={hydrated} />
            <DueGroup label="Due today" kind="today" items={today} now={now} everyone={everyone} hydrated={hydrated} />
          </>
        )}
        {data.truncated ? <p className="mt-2 text-sm text-copy">Showing the first {data.items.length}, most overdue first.</p> : null}
      </div>
    </section>
  );
}

function DueGroup({
  label,
  kind,
  items,
  now,
  everyone,
  hydrated,
}: {
  label: string;
  kind: "overdue" | "today";
  items: DueItem[];
  now: Date;
  everyone: boolean;
  hydrated: boolean;
}) {
  if (!items.length) return null;
  return (
    <div className="mt-3" data-due-group={kind}>
      <h3 className={`text-sm font-bold ${kind === "overdue" ? "text-stop" : "text-copy"}`}>
        {label} ({items.length})
      </h3>
      <ul aria-label={`${label} emails`} className="mt-1 divide-y divide-ruling border-y border-ruling">
        {items.map((item) => (
          <DueRow key={item.taskId} item={item} now={now} everyone={everyone} hydrated={hydrated} />
        ))}
      </ul>
    </div>
  );
}

function DueRow({ item, now, everyone, hydrated }: { item: DueItem; now: Date; everyone: boolean; hydrated: boolean }) {
  const { openLead } = useWorkspace();
  const zone = useLeadZone(item.lead);
  const overdue = new Date(item.dueAt).getTime() < now.getTime();
  const lead = item.lead;
  return (
    <li
      className="py-3"
      data-due-step={item.taskId}
      data-due-channel={item.channel}
      data-lead-row={lead.id}
      data-overdue={overdue ? "true" : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {lead.canEdit ? (
          <button
            type="button"
            onClick={() => openLead(lead.id)}
            disabled={!hydrated}
            className="min-w-0 text-left font-semibold wrap-break-word underline-offset-2 hover:underline disabled:opacity-60"
            data-due-lead
          >
            {lead.organizationName}
          </button>
        ) : (
          <span className="min-w-0 font-semibold wrap-break-word" data-due-lead>
            {lead.organizationName}
          </span>
        )}
        {everyone ? <span className="text-sm text-copy">For {item.ownerName ?? "nobody (account removed)"}</span> : null}
      </div>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.9375rem]">
        <span className="wrap-break-word" data-due-title>
          {item.title}
        </span>
        <FollowUpChip />
        {overdue ? <OverdueChip>{` · ${overdueFor(item.dueAt, now)}`}</OverdueChip> : null}
      </p>
      <EasternDueTime instant={item.dueAt} zone={zone} className="mt-1 text-[0.9375rem]" timeClassName={overdue ? "font-semibold text-stop" : ""} />
      {item.blocked ? (
        <p className="mt-2 text-sm font-semibold text-stop" data-due-blocked>
          {item.blocked}
        </p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2" inert={!hydrated}>
          <EmailButton
            lead={{
              id: lead.id,
              organizationName: lead.organizationName,
              personName: lead.personName,
              workingEmail: lead.workingEmail,
              outreachBlock: lead.outreachBlock,
              emailAllowed: lead.emailAllowed,
              doNotEmail: lead.doNotEmail,
              canEdit: lead.canEdit,
            }}
            step={{ taskId: item.taskId, title: item.title }}
            aiDraftReady={item.aiDraftReady}
          />
        </div>
      )}
    </li>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
