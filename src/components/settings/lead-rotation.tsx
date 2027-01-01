"use client";

import { startTransition, useId, useState } from "react";
import { setRotationMembershipAction } from "@/app/actions/lead-rotation";
import { useToast } from "@/components/workspace/toasts";
import { leadsText, ROTATION_RECENT_DAYS, rotationStateText, type RotationMember, type RotationView } from "@/lib/lead-rotation";
import { formatEasternMoment } from "@/lib/time";
import { ROLE_LABEL } from "@/lib/user-types";

/**
 * Settings → "Lead rotation" (unit 3.3; done rule
 * docs/done/lead-assignment.md 2). Admins only: the page shows it to admins,
 * and the action calls `requireAdmin()` again. Who is in the round-robin and
 * who is out ("on leave"), how many leads the rules gave each in the last 30
 * days and when they last got one (US Eastern), and a button to take someone
 * out or put them in. A person taken out keeps the leads they have.
 */
export function LeadRotationCard({ initial }: { initial: RotationView }) {
  const id = useId();
  const toast = useToast();
  const [view, setView] = useState(initial);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const inList = view.members.filter((m) => m.inRotation);
  const outList = view.members.filter((m) => !m.inRotation);

  function toggle(member: RotationMember) {
    const next = !member.inRotation;
    setBusyId(member.id);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof setRotationMembershipAction>>;
      try {
        result = await setRotationMembershipAction(member.id, next);
      } catch {
        result = { ok: false, error: "The rotation wasn't changed. Check your connection and try again." };
      }
      setBusyId(null);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setView(result.data);
      toast({
        message: next
          ? `${member.name} is in the lead rotation${member.status === "approved" ? "" : ", and gets leads once approved"}.`
          : `${member.name} is out of the lead rotation (on leave). Their leads stay theirs.`,
        tone: "done",
      });
    });
  }

  return (
    <section
      id="lead-rotation"
      aria-labelledby={`${id}-title`}
      className="min-w-0 scroll-mt-20 rounded-panel bg-sheet px-5 py-4 md:col-span-2"
      data-lead-rotation
    >
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Lead rotation
      </h2>
      <p className="mt-1 max-w-[75ch] text-[0.9375rem] leading-relaxed text-copy">
        New leads with no rep (CSV rows with an empty Assigned rep, organizations added by hand, N8N, the campaign import)
        and Assign unassigned leads on Organizations go round-robin to the people in the rotation: each to whoever received
        one longest ago. Reps are in and admins out unless you change it; pending and disabled people never get leads.
        Taking someone out keeps their leads with them.
      </p>
      <p className="mt-2 text-sm font-semibold" role="status">
        {view.receiving === 0
          ? "Nobody receives leads now: new leads stay unassigned until someone is in."
          : `${view.receiving} ${view.receiving === 1 ? "person receives" : "people receive"} leads now.`}
      </p>
      {problem ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <MemberList title={`In the rotation (${inList.length})`} members={inList} busyId={busyId} onToggle={toggle} />
      <MemberList title={`Out of the rotation (${outList.length})`} members={outList} busyId={busyId} onToggle={toggle} />
    </section>
  );
}

function MemberList({
  title,
  members,
  busyId,
  onToggle,
}: {
  title: string;
  members: RotationMember[];
  busyId: string | null;
  onToggle: (member: RotationMember) => void;
}) {
  return (
    <div className="mt-4">
      <h3 className="text-sm font-semibold text-copy">{title}</h3>
      {members.length === 0 ? (
        <p className="mt-1 text-sm text-copy">Nobody.</p>
      ) : (
        <ul className="mt-1 divide-y divide-ruling rounded-panel border border-ruling">
          {members.map((m) => (
            <li
              key={m.id}
              className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
              data-rotation-member={m.email}
              data-in-rotation={m.inRotation ? "true" : "false"}
            >
              <div className="min-w-0">
                <p className="font-semibold wrap-break-word">
                  {m.name} <span className="text-sm font-normal text-copy">· {ROLE_LABEL[m.role]}</span>
                </p>
                <p className="text-sm wrap-break-word text-copy">
                  {rotationStateText(m)} · {leadsText(m.recentCount)} in the last {ROTATION_RECENT_DAYS} days ·{" "}
                  {m.lastAssignedAt ? `last got one ${formatEasternMoment(m.lastAssignedAt)}` : "never got one from the rules"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onToggle(m)}
                disabled={busyId !== null}
                className="inline-flex min-h-10 shrink-0 items-center self-start rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-60 sm:self-auto"
              >
                {busyId === m.id ? "Saving…" : m.inRotation ? "Take out (on leave)" : m.reason === "on_leave" ? "Put back in" : "Add to rotation"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
