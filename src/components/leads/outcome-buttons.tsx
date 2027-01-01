"use client";

import { startTransition, useId, useRef, useState } from "react";
import { REPEATABLE_OUTCOMES } from "@/lib/follow-up";
import type { LeadSummary } from "@/lib/lead-types";
import { EMAIL_REQUESTED_NEEDS_ADDRESS, MORE_STATUSES, OUTCOME_BUTTONS, STATUS_META, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
import { AgreedPreview } from "@/components/time/agreed-preview";
import { useLeadZone } from "@/components/time/two-zone";
import { StatusLamp } from "./status";
import { useLeadActions } from "./use-lead-actions";
import { CONTACT_ROLE_LABELS, contactLabel, parseContactInput, type ContactView, type DecisionMakerInput } from "@/lib/contacts";
import { leadContactsAction } from "@/app/actions/contacts";

/**
 * Run 4, R08 (done rules second-walkthrough-runs.md R08, follow-up.md 1a):
 * one row of outcome buttons on a lead, replacing the status dropdown and
 * "Change status with a note". No answer, Voicemail, Email requested,
 * Callback requested, Meeting booked, Not interested, Do not call; the other
 * statuses under "More". One click logs the outcome through the same server
 * path as every person's status change (`changeStatusAction`, so the timeline
 * row and the follow-up engine are rule 1a's), with the optional note typed
 * in the same control.
 *
 * Three outcomes ask for details first, in the same control:
 *  - Callback requested: the date and time agreed (US Eastern, eastern-times.md 2).
 *  - Meeting booked: the meeting's date and time, and the email for the invite
 *    when the lead has no working email.
 *  - Email requested: the email, only when the lead has no working email.
 * Run 3 (R05-E, sales-small-fixes.md 2): with no working email, both ask for
 * the email before saving, pre-filled with the published address when there
 * is one (the rep checks it with them: saving it is the confirmation), so the
 * promise starts unblocked. Email requested requires it (sales-small-fixes.md
 * 2: "required to save"); Meeting booked asks for it but saves without it as a
 * pending slot whose invite waits for "Add email" (R04-A agrees a meeting with
 * no working email). Meeting booked with its time then sends the calendar
 * invite (company-calendar.md 2, the server's `changeStatusWithMeeting`); the
 * toast says whether it went.
 * Do not call asks to confirm (it is sticky: nothing clears it but an admin).
 * R06: a lead already do not call (whatever its status) gets no "Do not call"
 * button, and a line saying an outcome starts no follow-up on it.
 *
 * R08-C: every click carries an id (`requestKey`) that the server saves with
 * the change; the same id again for the same lead writes nothing. A double
 * click reuses the id, so it is logged once even if both requests arrive.
 * The buttons are also disabled while a click is being saved.
 *
 * Phone first: the buttons wrap onto as many lines as they need; nothing
 * scrolls sideways.
 *
 * Unit 3.25: the dock's call outcome prompt and a call's "Log outcome" on the
 * Calls panel use this same control (`buttons`: the prompt's list, Nurture
 * included), so an outcome logged there is exactly the status box's.
 */

export type OutcomeLead = Pick<LeadSummary, "id" | "organizationName" | "status" | "version"> &
  Partial<Pick<LeadSummary, "doNotCall" | "workingEmail" | "publishedEmailCandidate" | "phone" | "mailingAddress">> & {
    canEdit: boolean;
    /**
     * Unit 3.10: the lead's contacts, when the screen has them (the record and the slide-over): Do not call
     * asks who asked, and Not connected's "Who decides?" offers them. Without them only a new contact can
     * be named.
     */
    contacts?: ContactView[];
  };

/** Outcomes that open a small form before saving. Unit 3.10: Not connected asks "Who decides?" (optional). */
type Details = "callback_requested" | "meeting_booked" | "email_requested" | "do_not_call" | "not_connected" | "more";

/** How long a click's id is kept for the same outcome: a second click within it is the same click (R08-C). */
export const SAME_CLICK_MS = 2500;

const BUTTON =
  "inline-flex min-h-10 items-center gap-1.5 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-60";

type ClickKeys = Map<LeadStatus, { key: string; version: number; at: number }>;

/**
 * R08-C: the id for a click on `to`. A second click on the same outcome reuses the first one's id while the
 * lead is at the same version, or within SAME_CLICK_MS (a double click that raced the first save's reply).
 */
function clickKey(keys: ClickKeys, to: LeadStatus, version: number): string {
  const now = Date.now();
  const kept = keys.get(to);
  if (kept && (kept.version === version || now - kept.at < SAME_CLICK_MS)) return kept.key;
  const key = newKey();
  keys.set(to, { key, version, at: now });
  return key;
}

/** A new click id (R08-C); unit 3.26's call-step "No answer" uses one per step row. */
export function newKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Pages served over plain http (a phone on the office network) have no randomUUID: a v4 UUID by hand.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function OutcomeButtons({
  lead,
  onLogged,
  noteField = "inline",
  label = "Log the outcome",
  startWith,
  buttons: main = OUTCOME_BUTTONS,
}: {
  lead: OutcomeLead;
  /**
   * After an outcome is saved. Also after a repeated click the server had already saved (R08-C): the
   * outcome is logged either way, and `saved` is the lead as it is.
   */
  onLogged?: (status: LeadStatus, saved: LeadSummary) => void;
  /** `inline`: the note box is always shown; `toggle`: behind "Add a note" (Today's rows). */
  noteField?: "inline" | "toggle";
  /** The group's accessible name. */
  label?: string;
  /** Run 3 (R04): open with Meeting booked's details (Reschedule a meeting whose invite was missed). */
  startWith?: "meeting_booked";
  /** Unit 3.25: the outcomes in the main row, in order (default OUTCOME_BUTTONS); every other status stays under "More". */
  buttons?: readonly LeadStatus[];
}) {
  const id = useId();
  const { changeStatus } = useLeadActions();
  const [open, setOpen] = useState<Details | null>(startWith ?? null);
  const [busy, setBusy] = useState<LeadStatus | null>(null);
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(noteField === "inline");
  const [problem, setProblem] = useState<string | null>(null);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [email, setEmail] = useState(() => (startWith && !lead.workingEmail?.trim() ? lead.publishedEmailCandidate?.trim() || "" : ""));
  // Unit 3.10: Do not call's "Who asked?" and Not connected's "Who decides?" (both optional).
  const [askedBy, setAskedBy] = useState("");
  const [decider, setDecider] = useState<string>("");
  const [newDecider, setNewDecider] = useState({ name: "", phone: "", email: "" });
  // Unit 3.10: the lead's contacts. Screens that don't carry them (Today, the dock's prompt, a call's "Log
  // outcome", a call step, a pending meeting) read them when "Who decides?" or "Do not call" opens.
  const [fetched, setFetched] = useState<{ leadId: string; contacts: ContactView[] | null; error: string | null } | null>(null);
  const contacts: ContactView[] = lead.contacts ?? (fetched?.leadId === lead.id ? (fetched.contacts ?? []) : []);
  const contactsLoading = !lead.contacts && (fetched?.leadId !== lead.id || (fetched.contacts === null && fetched.error === null));
  function loadContacts() {
    // Read once per lead (in flight, read, or failed: skip and "Someone new" still work).
    if (lead.contacts || fetched?.leadId === lead.id) return;
    const leadId = lead.id;
    setFetched({ leadId, contacts: null, error: null });
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof leadContactsAction>>;
      try {
        result = await leadContactsAction(leadId);
      } catch {
        result = { ok: false, error: "The lead's contacts couldn't be read. You can still skip, or type someone new." };
      }
      setFetched(result.ok ? { leadId, contacts: result.data, error: null } : { leadId, contacts: [], error: result.error });
    });
  }
  const zone = useLeadZone({ mailingAddress: lead.mailingAddress ?? null, phone: lead.phone ?? null });
  // R08-C: one id per click, reused by a second click on the same outcome while the lead hasn't changed or
  // within SAME_CLICK_MS (a double click); the server saves each id once.
  const keys = useRef<ClickKeys>(new Map());

  if (!lead.canEdit) {
    return <p className="text-sm text-copy">This lead belongs to another rep. Only they or an admin can log an outcome on it.</p>;
  }

  const hasEmail = Boolean(lead.workingEmail?.trim());

  function save(
    to: LeadStatus,
    extra: { agreedTime?: string; email?: string; decisionMaker?: DecisionMakerInput | null; doNotCallContactId?: string | null } = {},
  ) {
    if (busy) return;
    const requestKey = clickKey(keys.current, to, lead.version);
    setProblem(null);
    setBusy(to);
    startTransition(async () => {
      const saved = await changeStatus(lead, to, { note, requestKey, ...extra });
      setBusy(null);
      if (!saved) return;
      setNote("");
      setOpen(null);
      setDate("");
      setTime("");
      setEmail("");
      setAskedBy("");
      setDecider("");
      setNewDecider({ name: "", phone: "", email: "" });
      if (noteField === "toggle") setNoteOpen(false);
      onLogged?.(to, saved);
    });
  }

  function choose(to: LeadStatus) {
    setProblem(null);
    if (to === "callback_requested" || to === "meeting_booked") {
      setDate((d) => d || easternDate(new Date()));
      // R05-E: the invite's address, pre-filled with the published one when the lead has no working email.
      if (to === "meeting_booked" && !hasEmail) setEmail((e) => e || lead.publishedEmailCandidate?.trim() || "");
      setOpen(open === to ? null : to);
      return;
    }
    if (to === "email_requested" && !hasEmail) {
      setEmail((e) => e || lead.publishedEmailCandidate?.trim() || "");
      setOpen(open === to ? null : to);
      return;
    }
    if (to === "do_not_call" || to === "not_connected") {
      if (open !== to) loadContacts();
      setOpen(open === to ? null : to);
      return;
    }
    save(to);
  }

  /** Unit 3.10 (several-contacts.md 4): Not connected with the decision maker named, or without (skip). */
  function saveNotConnected(skip: boolean) {
    if (skip) {
      save("not_connected");
      return;
    }
    if (decider && decider !== "new") {
      save("not_connected", { decisionMaker: { contactId: decider } });
      return;
    }
    const typed = { name: newDecider.name.trim(), phone: newDecider.phone.trim(), email: newDecider.email.trim() };
    if (!typed.name && !typed.phone && !typed.email) {
      setProblem("Pick who decides, add their name, phone or email, or choose Skip.");
      return;
    }
    const checked = parseContactInput({ ...typed, role: "decision_maker" });
    if (!checked.ok) {
      setProblem(checked.error);
      return;
    }
    save("not_connected", { decisionMaker: typed });
  }

  function saveWithTime(to: "callback_requested" | "meeting_booked") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      setProblem(to === "meeting_booked" ? "Enter the meeting's date and time (US Eastern)." : "Enter the date and time agreed for the callback (US Eastern).");
      return;
    }
    // R05-E: the invite's address is asked for (pre-filled with the published one), so the invitation starts
    // unblocked. Left empty, the meeting is saved as a pending slot whose invite waits for "Add email" (R04-A).
    if (to === "meeting_booked" && !hasEmail && email.trim() && !looksLikeEmail(email)) {
      setProblem(`${email.trim()} isn't an email address. Check it, or leave it empty to add it later.`);
      return;
    }
    save(to, { agreedTime: `${date}T${time}`, ...(to === "meeting_booked" && !hasEmail && email.trim() ? { email: email.trim() } : {}) });
  }

  /** R05-E: Email requested needs the address when the lead has none, so the request doesn't start blocked. */
  function saveEmailRequested() {
    if (!looksLikeEmail(email)) {
      setProblem(EMAIL_REQUESTED_NEEDS_ADDRESS);
      return;
    }
    save("email_requested", { email: email.trim() });
  }

  // R06: a lead that is already do not call gets no second "Do not call" (whatever its status now): the
  // Contact stopped state above says so, and nothing a status edit does clears the stop.
  // The flag decides when the lead carries it; the status only stands in for a caller that doesn't pass it.
  const stopped = lead.doNotCall ?? lead.status === "do_not_call";
  const buttons = main.filter((s) => !(s === "do_not_call" && stopped));
  // The lead's own status only when logging it again means something to the follow-up (Nurture, Missed meeting).
  const more = MORE_STATUSES.filter((s) => !main.includes(s) && (s !== lead.status || REPEATABLE_OUTCOMES.has(s)));

  return (
    <div role="group" aria-label={label} data-outcome-buttons={lead.id}>
      {problem ? (
        <p role="alert" className="mb-2 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {buttons.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => choose(s)}
            disabled={busy !== null}
            aria-expanded={s === "callback_requested" || s === "meeting_booked" || s === "do_not_call" || s === "not_connected" || (s === "email_requested" && !hasEmail) ? open === s : undefined}
            data-outcome={s}
            className={`${BUTTON} ${s === "do_not_call" ? "border-stop text-stop hover:bg-stop-wash" : ""} ${open === s ? "border-carbon" : ""}`}
          >
            <StatusLamp status={s} />
            {busy === s ? "Saving…" : STATUS_META[s].label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setOpen(open === "more" ? null : "more")}
          disabled={busy !== null}
          aria-expanded={open === "more"}
          data-outcome="more"
          className={`${BUTTON} ${open === "more" ? "border-carbon" : ""}`}
        >
          More
        </button>
        {noteField === "toggle" && !noteOpen ? (
          <button
            type="button"
            onClick={() => setNoteOpen(true)}
            disabled={busy !== null}
            className="inline-flex min-h-10 items-center px-1 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon disabled:opacity-60"
          >
            Add a note
          </button>
        ) : null}
      </div>

      {stopped ? (
        <p className="mt-2 text-sm text-copy" data-outcome-stopped>
          Contact stopped: an outcome is kept on the timeline, but it starts no follow-up and the lead stays do not call.
        </p>
      ) : null}

      {open === "more" ? (
        <div className="mt-2 rounded-chip border border-ruling bg-sheet p-2" data-outcome-more>
          <p className="px-1 text-xs text-copy">Other statuses</p>
          <div className="mt-1 flex flex-wrap gap-2">
            {more.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => (s === "not_connected" ? choose(s) : save(s))}
                disabled={busy !== null}
                data-outcome={s}
                className={BUTTON}
              >
                <StatusLamp status={s} />
                {busy === s ? "Saving…" : STATUS_META[s].label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {open === "callback_requested" || open === "meeting_booked" ? (
        <div className="mt-2 space-y-2 rounded-chip border border-ruling bg-sheet p-3" data-outcome-details={open}>
          <p className="text-sm font-semibold">{open === "meeting_booked" ? "When is the meeting? (ET)" : "When should we call back? (ET)"}</p>
          <div className="flex flex-wrap gap-2">
            <label className="min-w-0 flex-1 basis-36 text-sm">
              <span className="block text-copy">Date (ET)</span>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
              />
            </label>
            <label className="min-w-0 flex-1 basis-28 text-sm">
              <span className="block text-copy">Time (ET)</span>
              <input
                type="time"
                step={60}
                value={time}
                onChange={(e) => setTime(e.target.value)}
                aria-describedby={`${id}-preview`}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
              />
            </label>
          </div>
          <p className="text-xs text-copy">US Eastern time, wherever you are.</p>
          <AgreedPreview id={`${id}-preview`} value={date && time ? `${date}T${time}` : ""} zone={zone} />
          {open === "meeting_booked" ? (
            hasEmail ? (
              <p className="text-sm wrap-break-word">
                <span className="text-copy">Invite goes to </span>
                <span className="font-semibold">{lead.workingEmail}</span>
              </p>
            ) : (
              <label className="block text-sm">
                <span className="block text-copy">Email for the invite</span>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.org"
                  autoComplete="off"
                  data-outcome-email
                  className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy"
                />
                <span className="mt-1 block text-xs text-copy">
                  {lead.publishedEmailCandidate && email.trim() === lead.publishedEmailCandidate.trim()
                    ? "Filled in from the published email. Check it with them: saving confirms it as the working email."
                    : "It becomes the lead's working email, and the calendar invite goes there. Without it the meeting is saved as pending until an address is added."}
                </span>
              </label>
            )
          ) : null}
          <DetailButtons
            busy={busy !== null}
            label={`Save ${statusLabel(open)}`}
            onSave={() => saveWithTime(open)}
            onCancel={() => setOpen(null)}
          />
        </div>
      ) : null}

      {open === "email_requested" ? (
        <div className="mt-2 space-y-2 rounded-chip border border-ruling bg-sheet p-3" data-outcome-details="email_requested">
          <label className="block text-sm">
            <span className="block font-semibold">Which email should we send it to? (required)</span>
            <input
              type="email"
              required
              data-outcome-email
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.org"
              autoComplete="off"
              className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy"
            />
          </label>
          <p className="text-xs text-copy">
            {lead.publishedEmailCandidate && email.trim() === lead.publishedEmailCandidate.trim()
              ? "Filled in from the published email. Check it with them: saving confirms it as the working email."
              : "It becomes the lead's working email, so the email can go as soon as it is written."}
          </p>
          <DetailButtons
            busy={busy !== null}
            label="Save Email requested"
            onSave={saveEmailRequested}
            onCancel={() => setOpen(null)}
          />
        </div>
      ) : null}

      {open === "not_connected" ? (
        // Unit 3.10 (several-contacts.md 4): the gatekeeper's question, optional (Not connected is also busy,
        // failed and wrong numbers). The contact named is saved as a decision maker and named on the timeline.
        <div role="group" aria-label="Who decides?" className="mt-2 space-y-2 rounded-chip border border-ruling bg-sheet p-3" data-outcome-details="not_connected">
          <p className="text-sm font-semibold">Who decides? (optional)</p>
          <p className="text-xs text-copy">If a gatekeeper answered, name the decision maker. Busy, failed or a wrong number: skip.</p>
          {contactsLoading ? <p className="text-xs text-copy">Loading the lead&apos;s contacts…</p> : null}
          {fetched?.leadId === lead.id && fetched.error ? <p className="text-xs text-stop">{fetched.error}</p> : null}
          <div className="flex flex-col gap-1" role="radiogroup" aria-label="Decision maker">
            {contacts.map((c) => (
              <label key={c.id} className="flex min-h-10 min-w-0 items-center gap-2 text-sm">
                <input type="radio" name={`${id}-decider`} value={c.id} checked={decider === c.id} onChange={() => setDecider(c.id)} className="size-5 shrink-0" data-decider={c.id} />
                <span className="min-w-0 wrap-break-word">
                  {contactLabel(c)} <span className="text-copy">({CONTACT_ROLE_LABELS[c.role]})</span>
                </span>
              </label>
            ))}
            <label className="flex min-h-10 items-center gap-2 text-sm">
              <input
                type="radio"
                name={`${id}-decider`}
                value="new"
                checked={decider === "new" || (!contacts.length && decider === "")}
                onChange={() => setDecider("new")}
                className="size-5 shrink-0"
                data-decider="new"
              />
              Someone new
            </label>
          </div>
          {decider === "new" || !contacts.length ? (
            <div className="grid gap-2 sm:grid-cols-3">
              {(["name", "phone", "email"] as const).map((f) => (
                <label key={f} className="block min-w-0 text-sm">
                  <span className="block text-copy">{f === "name" ? "Name" : f === "phone" ? "Phone (optional)" : "Email (optional)"}</span>
                  <input
                    type={f === "email" ? "email" : f === "phone" ? "tel" : "text"}
                    value={newDecider[f]}
                    onChange={(e) => {
                      setNewDecider((d) => ({ ...d, [f]: e.target.value }));
                      if (decider !== "new") setDecider("new");
                    }}
                    autoComplete="off"
                    data-decider-field={f}
                    className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
                  />
                </label>
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => saveNotConnected(false)}
              className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
              data-outcome-save="not_connected"
            >
              {busy === "not_connected" ? "Saving…" : "Save Not connected"}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => saveNotConnected(true)}
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
              data-outcome-skip="not_connected"
            >
              Skip: save without
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setOpen(null)}
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {open === "do_not_call" ? (
        <div role="group" aria-label="Mark do not call" className="mt-2 rounded-chip border border-stop bg-sheet p-3" data-outcome-details="do_not_call">
          <p className="font-bold wrap-break-word text-stop">Mark {lead.organizationName} do not call?</p>
          <p className="mt-1 text-sm leading-relaxed">
            The CRM won&apos;t call, text, email or export it to JustCall again, even if its status changes later. Only an admin
            can clear it.{contacts.length > 1 ? " It stops every contact of this lead." : ""}
          </p>
          {contacts.length ? (
            // Unit 3.10 (several-contacts.md 6): who asked, recorded with the mark (optional).
            <label className="mt-2 block text-sm">
              <span className="block text-copy">Who asked? (optional)</span>
              <select
                value={askedBy}
                onChange={(e) => setAskedBy(e.target.value)}
                data-dnc-asked-by
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-base"
              >
                <option value="">Not recorded</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {contactLabel(c)} ({CONTACT_ROLE_LABELS[c.role]})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => save("do_not_call", askedBy ? { doNotCallContactId: askedBy } : {})}
              className="min-h-11 rounded-chip bg-stop px-4 text-sm font-semibold text-sheet disabled:opacity-60"
            >
              {busy === "do_not_call" ? "Marking…" : "Mark do not call"}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setOpen(null)}
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {noteOpen ? (
        <div className="mt-2">
          <label htmlFor={`${id}-note`} className="sr-only">
            Note with the outcome (optional)
          </label>
          <input
            id={`${id}-note`}
            type="text"
            maxLength={2000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note with the outcome (optional)"
            className="block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy"
          />
        </div>
      ) : null}
    </div>
  );
}

/** A quick shape check before saving (the server reads the address with Edit's rules). */
function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function DetailButtons({ busy, label, onSave, onCancel }: { busy: boolean; label: string; onSave: () => void; onCancel: () => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={onSave}
        className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
      >
        {busy ? "Saving…" : label}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onCancel}
        className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
      >
        Cancel
      </button>
    </div>
  );
}
