"use client";

import { startTransition, useId, useState } from "react";
import { promoteEmailCandidateAction } from "@/app/actions/organizations";
import type { LeadSummary } from "@/lib/lead-types";
import { canOfferPromote, promoteEmailQuestion } from "@/lib/promote-email";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * The "Published email" row's value on the record and the slide-over, with
 * "Use as working email" (unit 2.13; done rule phase2-followups.md 8) when
 * the lead has no working email, has a candidate, and the person may edit
 * it. One click asks first ("Use info@… as the working email? The CRM will
 * send to it."); confirming copies the candidate into the working email on
 * the server, through the same path and checks as Edit details
 * (`promoteEmailCandidate`), which refuses an address that unsubscribed and
 * says why. The candidate stays as it is. The new working email, and with it
 * the Email and Add-to-campaign buttons, show at once.
 */

type PromoteLead = Pick<LeadSummary, "id" | "workingEmail" | "publishedEmailCandidate" | "version"> & { canEdit: boolean };

export function PublishedEmailValue({ lead, onChanged }: { lead: PromoteLead; onChanged?: () => void }) {
  const [confirming, setConfirming] = useState(false);
  // The lead's version once this tab promoted it: the button stays away until
  // a copy at least that new arrives (the slide-over reloads after the change).
  const [promotedAt, setPromotedAt] = useState(0);
  const candidate = lead.publishedEmailCandidate?.trim();
  if (!candidate) return <span className="text-copy">None</span>;
  const offer = lead.version >= promotedAt && canOfferPromote(lead);
  return (
    <span className="block">
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-all" data-contact="published-email">
          {candidate}
        </span>
        {offer && !confirming ? (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            data-promote-email
            className="inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50"
          >
            Use as working email
          </button>
        ) : null}
      </span>
      {offer && confirming ? (
        <PromoteConfirm
          leadId={lead.id}
          email={candidate}
          onCancel={() => setConfirming(false)}
          onDone={(version) => {
            setConfirming(false);
            setPromotedAt(version);
            onChanged?.();
          }}
        />
      ) : null}
    </span>
  );
}

function PromoteConfirm({
  leadId,
  email,
  onCancel,
  onDone,
}: {
  leadId: string;
  email: string;
  onCancel: () => void;
  onDone: (version: number) => void;
}) {
  const id = useId();
  const toast = useToast();
  const local = useLocalChanges();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const confirm = () => {
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      local.begin(leadId);
      let result: Awaited<ReturnType<typeof promoteEmailCandidateAction>>;
      try {
        result = await promoteEmailCandidateAction(leadId, email);
      } catch {
        result = { ok: false, error: "The working email wasn't set. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      local.apply(result.data.lead);
      toast({ message: `${result.data.email} is now the working email.`, tone: "done" });
      onDone(result.data.lead.version);
    });
  };

  return (
    <span
      role="group"
      aria-labelledby={`${id}-title`}
      data-promote-confirm
      className="mt-3 block rounded-panel border border-ruling bg-sheet p-3"
    >
      <span id={`${id}-title`} className="block font-bold wrap-break-word">
        {promoteEmailQuestion(email)}
      </span>
      <span className="mt-1 block text-sm leading-relaxed">
        It becomes the lead&apos;s working email. The published email stays as it is.
      </span>
      {problem ? (
        <span role="alert" className="mt-2 block text-sm font-semibold wrap-break-word text-stop">
          {problem}
        </span>
      ) : null}
      <span className="mt-3 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={confirm}
          className="inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
        >
          {busy ? "Setting…" : "Use as working email"}
        </button>
      </span>
    </span>
  );
}
