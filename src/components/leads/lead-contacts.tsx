"use client";

import { startTransition, useId, useState } from "react";
import { addContactAction, makePrimaryContactAction, removeContactAction, updateContactAction } from "@/app/actions/contacts";
import {
  CONTACT_ROLE_LABELS,
  CONTACT_ROLES,
  contactLabel,
  parseContactInput,
  type ContactRole,
  type ContactView,
} from "@/lib/contacts";
import type { LeadDetail } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { CallButton } from "@/components/leads/click-to-call";
import { EmailButton } from "@/components/email/email-button";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * The lead's contacts (unit 3.10; done rules several-contacts.md 1-3): on the
 * organization record ("Contacts", the whole list) and in the slide-over
 * (`collapsed`: the primary, with "+2 contacts" opening the same list).
 *
 * Each contact shows its name, role, a "Primary" marker, phone, email and
 * notes, with its own Call and Email (the same server paths as the lead's,
 * to that contact; none for a lead that may not be contacted). People who
 * may change the lead (admins, and reps on their own and unassigned leads)
 * get Add contact, Edit, Make primary and Remove: never the last contact,
 * and removing the primary asks who becomes the primary. The primary's
 * phone and email are the lead's working phone and email; the server keeps
 * them in step and writes a timeline row for every change. Phone first:
 * every row wraps, nothing scrolls sideways.
 */

type ContactsLead = Pick<
  LeadDetail,
  "id" | "organizationName" | "personName" | "phone" | "workingEmail" | "outreachBlock" | "emailAllowed" | "doNotEmail" | "canEdit" | "mentionAccess" | "contacts"
>;

const SMALL_BUTTON =
  "inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-60";

type Editing = { kind: "add" } | { kind: "edit"; id: string } | { kind: "remove"; id: string } | null;

export function LeadContacts({
  lead,
  heading,
  collapsed = false,
  expanded,
  onExpandedChange,
  onChanged,
}: {
  lead: ContactsLead;
  heading: React.ReactNode;
  /** The slide-over: the primary only, with "+N contacts" to open the list. */
  collapsed?: boolean;
  /** With `collapsed`: whether the whole list is open, when the caller keeps it (the slide-over's header opens it too). */
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
  onChanged?: () => void;
}) {
  const toast = useToast();
  const local = useLocalChanges();
  // The list as the last action returned it, until the lead's own copy catches up.
  const [shown, setShown] = useState<ContactView[] | null>(null);
  const [synced, setSynced] = useState(lead.contacts);
  if (lead.contacts !== synced) {
    setSynced(lead.contacts);
    setShown(null);
  }
  const contacts = shown ?? lead.contacts ?? [];
  const [ownOpen, setOwnOpen] = useState(!collapsed);
  const open = expanded ?? ownOpen;
  const setOpen = (next: boolean | ((o: boolean) => boolean)) => {
    const value = typeof next === "function" ? next(open) : next;
    setOwnOpen(value);
    onExpandedChange?.(value);
  };
  const [editing, setEditing] = useState<Editing>(null);
  const [busy, setBusy] = useState(false);
  const canEdit = lead.canEdit && !lead.mentionAccess;
  const primary = contacts.find((c) => c.isPrimary) ?? contacts[0] ?? null;
  const others = contacts.length - (primary ? 1 : 0);
  const listed = open ? contacts : primary ? [primary] : [];

  type Result = Awaited<ReturnType<typeof addContactAction>>;
  const run = (work: () => Promise<Result>, done: string) => {
    setBusy(true);
    startTransition(async () => {
      local.begin(lead.id);
      let result: Result;
      try {
        result = await work();
      } catch {
        result = { ok: false, error: "That change wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      local.apply(result.data.lead);
      setShown(result.data.contacts);
      setEditing(null);
      toast({ message: done });
      onChanged?.();
    });
  };

  return (
    <div data-lead-contacts={lead.id}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        {canEdit && editing?.kind !== "add" ? (
          <button
            type="button"
            onClick={() => {
              setOpen(true);
              setEditing({ kind: "add" });
            }}
            className={SMALL_BUTTON}
            data-contact-add-open
          >
            Add contact
          </button>
        ) : null}
      </div>

      {editing?.kind === "add" ? (
        <ContactForm
          title="New contact"
          busy={busy}
          offerPrimary={contacts.length > 0}
          onCancel={() => setEditing(null)}
          onSave={(input, makePrimary) =>
            run(() => addContactAction(lead.id, input, makePrimary), `Added ${input.name?.trim() || "a contact"} to ${lead.organizationName}.`)
          }
        />
      ) : null}

      {contacts.length === 0 && editing?.kind !== "add" ? (
        <p className="mt-2 text-[0.9375rem] text-copy">No contact yet.{canEdit ? " Add the person you talk to." : ""}</p>
      ) : null}

      <ul className="mt-2 divide-y divide-ruling border-y border-ruling empty:hidden" aria-label={`Contacts at ${lead.organizationName}`}>
        {listed.map((c) =>
          editing?.kind === "edit" && editing.id === c.id ? (
            <li key={c.id} className="py-3">
              <ContactForm
                title={`Edit ${contactLabel(c)}`}
                initial={c}
                busy={busy}
                onCancel={() => setEditing(null)}
                onSave={(input) => run(() => updateContactAction(lead.id, c.id, input), `Saved ${input.name?.trim() || contactLabel(c)}.`)}
              />
            </li>
          ) : (
            <ContactRow
              key={c.id}
              contact={c}
              lead={lead}
              contacts={contacts}
              canEdit={canEdit}
              busy={busy}
              removing={editing?.kind === "remove" && editing.id === c.id}
              onEdit={() => setEditing({ kind: "edit", id: c.id })}
              onMakePrimary={() => run(() => makePrimaryContactAction(lead.id, c.id), `${contactLabel(c)} is now the primary contact.`)}
              onRemoveStart={() => setEditing({ kind: "remove", id: c.id })}
              onRemoveCancel={() => setEditing(null)}
              onRemove={(newPrimaryId) =>
                run(() => removeContactAction(lead.id, c.id, newPrimaryId), `Removed ${contactLabel(c)} from ${lead.organizationName}.`)
              }
            />
          ),
        )}
      </ul>

      {collapsed && others > 0 ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="mt-2 inline-flex min-h-10 items-center text-sm font-semibold underline underline-offset-2"
          data-contacts-toggle
        >
          {open ? "Show only the primary" : `+${others} contact${others === 1 ? "" : "s"}`}
        </button>
      ) : null}
    </div>
  );
}

function ContactRow({
  contact: c,
  lead,
  contacts,
  canEdit,
  busy,
  removing,
  onEdit,
  onMakePrimary,
  onRemoveStart,
  onRemoveCancel,
  onRemove,
}: {
  contact: ContactView;
  lead: ContactsLead;
  contacts: ContactView[];
  canEdit: boolean;
  busy: boolean;
  removing: boolean;
  onEdit: () => void;
  onMakePrimary: () => void;
  onRemoveStart: () => void;
  onRemoveCancel: () => void;
  onRemove: (newPrimaryId: string | null) => void;
}) {
  const id = useId();
  const others = contacts.filter((o) => o.id !== c.id);
  const [next, setNext] = useState(others[0]?.id ?? "");
  const reachable = !lead.mentionAccess;
  return (
    <li className="min-w-0 py-3" data-contact={c.id} data-contact-primary={c.isPrimary ? "" : undefined}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-semibold wrap-break-word" data-contact-name>
          {contactLabel(c)}
        </span>
        <span className="rounded-chip bg-wash px-2 py-0.5 text-xs font-semibold text-carbon" data-contact-role={c.role}>
          {CONTACT_ROLE_LABELS[c.role]}
        </span>
        {c.isPrimary ? (
          <span className="rounded-chip bg-carbon px-2 py-0.5 text-xs font-semibold text-sheet" data-contact-primary-marker>
            Primary
          </span>
        ) : null}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-[0.9375rem]">
        {c.phone ? (
          <span className="font-semibold tracking-wide tabular-nums" data-contact-phone>
            {formatPhone(c.phone)}
          </span>
        ) : (
          <span className="text-copy">No phone</span>
        )}
        {c.phone && reachable ? <CallButton lead={lead} contact={c} className="min-h-10" /> : null}
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-[0.9375rem]">
        {c.email ? (
          <span className="min-w-0 break-all" data-contact-email>
            {c.email}
          </span>
        ) : (
          <span className="text-copy">No email</span>
        )}
        {c.email && reachable ? <EmailButton lead={lead} contact={c} /> : null}
      </div>
      {c.notes ? <p className="mt-1.5 text-sm whitespace-pre-line text-copy wrap-break-word">{c.notes}</p> : null}

      {canEdit && !removing ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" onClick={onEdit} disabled={busy} className={SMALL_BUTTON} data-contact-edit>
            Edit
          </button>
          {!c.isPrimary ? (
            <button type="button" onClick={onMakePrimary} disabled={busy} className={SMALL_BUTTON} data-contact-make-primary>
              Make primary
            </button>
          ) : null}
          {contacts.length > 1 ? (
            <button type="button" onClick={onRemoveStart} disabled={busy} className={`${SMALL_BUTTON} text-stop`} data-contact-remove>
              Remove
            </button>
          ) : null}
        </div>
      ) : null}

      {removing ? (
        <div role="group" aria-label={`Remove ${contactLabel(c)}`} className="mt-2 space-y-2 rounded-chip border border-stop p-3" data-contact-remove-confirm>
          <p className="text-sm font-semibold wrap-break-word">Remove {contactLabel(c)} from this lead?</p>
          {c.isPrimary ? (
            <label htmlFor={`${id}-next`} className="block text-sm">
              <span className="block text-copy">Who becomes the primary contact? The lead&apos;s working phone and email become theirs.</span>
              <select
                id={`${id}-next`}
                value={next}
                onChange={(e) => setNext(e.target.value)}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-base"
                data-contact-next-primary
              >
                {others.map((o) => (
                  <option key={o.id} value={o.id}>
                    {contactLabel(o)} ({CONTACT_ROLE_LABELS[o.role]})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || (c.isPrimary && !next)}
              onClick={() => onRemove(c.isPrimary ? next : null)}
              className="min-h-11 rounded-chip bg-stop px-4 text-sm font-semibold text-sheet disabled:opacity-60"
              data-contact-remove-yes
            >
              {busy ? "Removing…" : "Remove"}
            </button>
            <button type="button" disabled={busy} onClick={onRemoveCancel} className={SMALL_BUTTON}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function ContactForm({
  title,
  initial,
  busy,
  offerPrimary = false,
  onCancel,
  onSave,
}: {
  title: string;
  initial?: ContactView;
  busy: boolean;
  /** Add contact: "Make this the primary contact". */
  offerPrimary?: boolean;
  onCancel: () => void;
  onSave: (input: { name: string; role: ContactRole; phone: string; email: string; notes: string }, makePrimary: boolean) => void;
}) {
  const id = useId();
  const [name, setName] = useState(initial?.name ?? "");
  const [role, setRole] = useState<ContactRole>(initial?.role ?? "other");
  const [phone, setPhone] = useState(initial?.phone ? formatPhone(initial.phone) : "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [makePrimary, setMakePrimary] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const input = "mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base";

  return (
    <form
      aria-label={title}
      noValidate
      className="mt-2 space-y-3 rounded-chip border border-ruling bg-sheet p-3"
      data-contact-form
      onSubmit={(event) => {
        event.preventDefault();
        const values = { name, role, phone, email, notes };
        // The server's rules, first here so the message shows at once; the server checks again.
        const checked = parseContactInput(values);
        if (!checked.ok) {
          setProblem(checked.error);
          return;
        }
        setProblem(null);
        onSave(values, makePrimary);
      }}
    >
      <p className="text-sm font-bold">{title}</p>
      {problem ? (
        <p role="alert" className="text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-name`} className="block min-w-0 text-sm">
          <span className="block text-copy">Name</span>
          <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={300} autoComplete="off" className={input} data-contact-field="name" />
        </label>
        <label htmlFor={`${id}-role`} className="block min-w-0 text-sm">
          <span className="block text-copy">Role</span>
          <select id={`${id}-role`} value={role} onChange={(e) => setRole(e.target.value as ContactRole)} className={input} data-contact-field="role">
            {CONTACT_ROLES.map((r) => (
              <option key={r} value={r}>
                {CONTACT_ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor={`${id}-phone`} className="block min-w-0 text-sm">
          <span className="block text-copy">Phone</span>
          <input
            id={`${id}-phone`}
            type="tel"
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="(609) 555-0100"
            autoComplete="off"
            className={`${input} placeholder:text-copy`}
            data-contact-field="phone"
          />
        </label>
        <label htmlFor={`${id}-email`} className="block min-w-0 text-sm">
          <span className="block text-copy">Email</span>
          <input
            id={`${id}-email`}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@example.org"
            autoComplete="off"
            className={`${input} placeholder:text-copy`}
            data-contact-field="email"
          />
        </label>
      </div>
      <label htmlFor={`${id}-notes`} className="block text-sm">
        <span className="block text-copy">Notes</span>
        <textarea
          id={`${id}-notes`}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={2000}
          rows={2}
          className="mt-1 block w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 py-2 text-base"
          data-contact-field="notes"
        />
      </label>
      {offerPrimary ? (
        <label className="flex min-h-10 items-center gap-2 text-sm">
          <input type="checkbox" checked={makePrimary} onChange={(e) => setMakePrimary(e.target.checked)} className="size-5" data-contact-field="primary" />
          Make this the primary contact (the lead&apos;s working phone and email become theirs)
        </label>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60" data-contact-save>
          {busy ? "Saving…" : "Save contact"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className={SMALL_BUTTON}>
          Cancel
        </button>
      </div>
    </form>
  );
}
