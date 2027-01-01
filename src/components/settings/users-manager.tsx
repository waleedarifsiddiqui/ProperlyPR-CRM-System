"use client";

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addUserAction,
  addUserEmailAction,
  approveUserAction,
  changeRoleAction,
  disableUserAction,
  enableUserAction,
  mergeUserIntoAction,
  rejectUserAction,
  removeUserAction,
  removeUserEmailAction,
  setCanAssignRepsAction,
} from "@/app/actions/users";
import type { ActionResult } from "@/lib/lead-types";
import { formatEasternMoment } from "@/lib/time";
import {
  describeUserEvent,
  ROLE_LABEL,
  type AdminUserRow,
  type MergeCandidate,
  type UserRole,
  type UsersOverview,
} from "@/lib/user-types";
import { Avatar } from "@/components/auth/avatar";
import { ActionMenu, type MenuItem } from "@/components/workspace/action-menu";
import { useUsersChanges } from "@/components/workspace/live";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast, type ToastInput } from "@/components/workspace/toasts";

/**
 * Settings → Users for admins: people waiting for approval at the top, the
 * team with per-person actions, and the recent history. Every action is a
 * Server Action that re-checks admin rights and the safety rails on the
 * server; this screen only offers them. Changes other admins make arrive over
 * the live stream: the page refreshes itself and the changed row flashes.
 *
 * On phones the team table becomes cards; the actions are in each card's
 * menu, which opens under its button and never scrolls the page sideways.
 */

type Dialog =
  | { kind: "add" }
  | { kind: "reject"; user: AdminUserRow }
  | { kind: "disable"; user: AdminUserRow }
  | { kind: "remove"; user: AdminUserRow }
  | { kind: "emails"; user: AdminUserRow };

const PRIMARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const DANGER =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50";

export function UsersManager({ overview }: { overview: UsersOverview }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [flashes, setFlashes] = useState<ReadonlyMap<string, string>>(new Map());
  // Rows this screen is changing: their own live echo shouldn't flash.
  const mine = useLocalMarks();

  useUsersChanges(
    useCallback(
      (event) => {
        const subject = event.subjectId;
        if (!subject || mine.isMarked(subject)) return;
        setFlashes((current) => new Map(current).set(subject, event.id));
      },
      [mine],
    ),
  );

  /** Runs one action for one person, with a busy state and a toast. */
  const act = useCallback(
    <T,>(userId: string, work: () => Promise<ActionResult<T>>, done: (data: T) => ToastInput) => {
      mine.mark(userId);
      setBusy((current) => new Set(current).add(userId));
      startTransition(async () => {
        const result = await work();
        setBusy((current) => {
          const next = new Set(current);
          next.delete(userId);
          return next;
        });
        toast(result.ok ? done(result.data) : { message: result.error, tone: "error" });
      });
    },
    [toast, mine],
  );

  function changeRole(user: AdminUserRow, role: UserRole) {
    act(user.id, () => changeRoleAction(user.id, role), () => ({
      message: `${user.name} is now ${role === "admin" ? "an admin" : "a rep"}.`,
      action: { label: "Undo", run: () => changeRole(user, user.role) },
    }));
  }

  function setAssign(user: AdminUserRow, allowed: boolean) {
    act(user.id, () => setCanAssignRepsAction(user.id, allowed), () => ({
      message: allowed ? `${user.name} can now assign reps.` : `${user.name} can no longer assign reps.`,
      action: { label: "Undo", run: () => setAssign(user, !allowed) },
    }));
  }

  function enable(user: AdminUserRow) {
    act(user.id, () => enableUserAction(user.id), () => ({ message: `${user.name} can use the CRM again.` }));
  }

  const approve = (user: AdminUserRow, role: UserRole) =>
    act(user.id, () => approveUserAction(user.id, role), () => ({
      message: `Approved ${user.name} as ${role === "admin" ? "an admin" : "a rep"}. They can sign in now.`,
    }));

  const term = query.trim().toLowerCase();
  const team = useMemo(
    () =>
      term
        ? overview.team.filter(
            (u) =>
              u.name.toLowerCase().includes(term) || u.email.includes(term) || u.extraEmails.some((e) => e.includes(term)),
          )
        : overview.team,
    [overview.team, term],
  );

  const menuFor = (user: AdminUserRow): MenuItem[] => {
    const items: MenuItem[] = [];
    if (user.status === "disabled") {
      items.push({ label: "Re-enable", onSelect: () => enable(user) });
    }
    items.push(
      user.role === "admin"
        ? { label: "Make rep", onSelect: () => changeRole(user, "rep") }
        : { label: "Make admin", onSelect: () => changeRole(user, "admin") },
    );
    if (user.role === "rep") {
      items.push(
        user.canAssignReps
          ? { label: "Stop assigning reps", onSelect: () => setAssign(user, false) }
          : { label: "Allow assigning reps", onSelect: () => setAssign(user, true) },
      );
    }
    // Unit 3.31: the person's sign-in emails (add, remove, merge another account in).
    items.push({ label: "Sign-in emails…", onSelect: () => setDialog({ kind: "emails", user }) });
    if (user.status === "approved") {
      items.push({ label: "Disable…", tone: "danger", onSelect: () => setDialog({ kind: "disable", user }) });
    }
    items.push({ label: "Remove…", tone: "danger", onSelect: () => setDialog({ kind: "remove", user }) });
    return items;
  };

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setDialog({ kind: "add" })} className={PRIMARY}>
          Add user
        </button>
        <p className="text-sm text-copy">Add someone ahead of time so they get straight in on their first sign-in.</p>
      </div>

      <section aria-labelledby="pending-title">
        <h2 id="pending-title" className="text-lg font-bold">
          Waiting for approval{" "}
          <span className="font-normal text-copy" data-pending-total={overview.pending.length}>
            ({overview.pending.length})
          </span>
        </h2>
        <p className="text-sm text-copy">
          People who signed in with their properlypr.com Google account and need an admin to let them in. Longest
          waiting first.
        </p>
        {overview.pending.length === 0 ? (
          <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
            Nobody is waiting. New sign-ups appear here as they happen.
          </p>
        ) : (
          <ul aria-label="Waiting for approval" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
            {overview.pending.map((user) => (
              <li
                key={`${user.id}:${flashes.get(user.id) ?? ""}`}
                data-pending-user={user.email}
                className={[
                  "flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center",
                  flashes.has(user.id) ? "animate-flash" : "",
                ].join(" ")}
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Avatar name={user.name} email={user.email} image={user.image} />
                  <div className="min-w-0">
                    <p className="font-semibold wrap-break-word">{user.name}</p>
                    <p className="text-sm break-all text-copy">{user.email}</p>
                    <p className="text-sm text-copy">First signed in {formatEasternMoment(user.createdAt)}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2" role="group" aria-label={`Decide on ${user.name}`}>
                  <button
                    type="button"
                    disabled={busy.has(user.id)}
                    onClick={() => approve(user, "rep")}
                    className={PRIMARY}
                  >
                    Approve as rep
                  </button>
                  <button
                    type="button"
                    disabled={busy.has(user.id)}
                    onClick={() => approve(user, "admin")}
                    className={SECONDARY}
                  >
                    Approve as admin
                  </button>
                  <button
                    type="button"
                    disabled={busy.has(user.id)}
                    onClick={() => setDialog({ kind: "reject", user })}
                    className={DANGER}
                  >
                    Reject
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="team-title">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 id="team-title" className="text-lg font-bold">
              Team <span className="font-normal text-copy">({overview.team.length})</span>
            </h2>
            <p className="text-sm text-copy">
              Roles, access and permissions. Admins manage users and assign reps; reps work their own and unassigned
              leads.
            </p>
          </div>
          <label className="flex min-w-0 flex-col text-sm text-copy sm:w-64">
            Find a person
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Name or email"
              className="mt-1 min-h-10 w-full rounded-chip border border-ruling bg-sheet px-3 text-base text-carbon"
            />
          </label>
        </div>

        {team.length === 0 ? (
          <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
            {term ? "Nobody matches that search." : "No one has been approved yet."}
          </p>
        ) : (
          <table className="mt-3 w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block">
            <caption className="sr-only">Team members</caption>
            <thead className="max-md:hidden">
              <tr className="text-left text-sm text-copy">
                <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                  Person
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-2 font-normal">
                  Role
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-2 font-normal">
                  Access
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-2 font-normal md:max-lg:hidden">
                  Last sign-in
                </th>
                <th scope="col" className="border-b border-ruling px-3 py-2 text-right font-normal">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="max-md:flex max-md:flex-col max-md:gap-2">
              {team.map((user) => (
                <TeamRow
                  key={user.id}
                  user={user}
                  flashKey={flashes.get(user.id)}
                  busy={busy.has(user.id)}
                  items={menuFor(user)}
                />
              ))}
            </tbody>
          </table>
        )}
      </section>

      <History entries={overview.history} />

      {dialog?.kind === "add" ? (
        <AddUserDialog
          onClose={() => setDialog(null)}
          onAdded={(user) => toast({ message: `Added ${user.email} as ${user.role === "admin" ? "an admin" : "a rep"}.` })}
        />
      ) : null}
      {dialog?.kind === "reject" ? (
        <ReasonDialog
          title={`Reject ${dialog.user.name}?`}
          body="They won't be able to use the CRM, and signing in again shows them that their account is disabled. You can re-enable them later from the team list."
          confirm="Reject"
          onClose={() => setDialog(null)}
          run={(reason) => rejectUserAction(dialog.user.id, reason)}
          done={() => toast({ message: `Rejected ${dialog.user.name}.` })}
        />
      ) : null}
      {dialog?.kind === "disable" ? (
        <ReasonDialog
          title={`Disable ${dialog.user.name}?`}
          body="They are signed out on their next click and can't sign in again until an admin re-enables them. Their leads and history stay as they are."
          confirm="Disable"
          onClose={() => setDialog(null)}
          run={(reason) => disableUserAction(dialog.user.id, reason)}
          done={() =>
            toast({
              message: `Disabled ${dialog.user.name}.`,
              action: { label: "Undo", run: () => enable(dialog.user) },
            })
          }
        />
      ) : null}
      {dialog?.kind === "emails" ? (
        <EmailsDialog
          // The latest row from the page (it refreshes after each change), not the one the menu was opened on.
          user={overview.team.find((u) => u.id === dialog.user.id) ?? dialog.user}
          onClose={() => setDialog(null)}
          mark={mine.mark}
        />
      ) : null}
      {dialog?.kind === "remove" ? (
        <RemoveDialog user={dialog.user} onClose={() => setDialog(null)} done={() => toast({ message: `Removed ${dialog.user.email}.` })} />
      ) : null}
    </div>
  );
}

/** Remembers, for a few seconds, which people this screen just changed. */
function useLocalMarks(): { mark: (id: string) => void; isMarked: (id: string) => boolean } {
  const marks = useRef(new Map<string, number>());
  return useMemo(
    () => ({
      mark: (id: string) => {
        marks.current.set(id, Date.now() + 8000);
      },
      isMarked: (id: string) => (marks.current.get(id) ?? 0) > Date.now(),
    }),
    [],
  );
}

function TeamRow({
  user,
  flashKey,
  busy,
  items,
}: {
  user: AdminUserRow;
  /** Id of the latest change another admin made to this person; replays the flash. */
  flashKey: string | undefined;
  busy: boolean;
  items: MenuItem[];
}) {
  const rowRef = useRef<HTMLTableRowElement>(null);
  // Replay the flash for each new change without remounting the row, so an
  // Actions menu open on it stays open.
  useEffect(() => {
    if (!flashKey) return;
    for (const animation of rowRef.current?.getAnimations() ?? []) {
      animation.cancel();
      animation.play();
    }
  }, [flashKey]);
  const cell = "border-b border-ruling px-2 py-2.5 align-middle max-md:border-0 max-md:p-0";
  return (
    <tr
      ref={rowRef}
      data-user-row={user.email}
      aria-busy={busy}
      className={[
        "bg-sheet max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1.5 max-md:rounded-panel max-md:p-3",
        flashKey ? "animate-flash" : "",
        busy ? "opacity-60" : "",
      ].join(" ")}
    >
      <td className={`${cell} pl-3 max-md:col-start-1 max-md:row-start-1 max-md:pl-0`}>
        <div className="flex min-w-0 items-center gap-3">
          <Avatar name={user.name} email={user.email} image={user.image} size={36} />
          <div className="min-w-0">
            <p className="font-semibold wrap-break-word">
              {user.name}
              {user.isYou ? <span className="ml-2 text-sm font-normal text-copy">(you)</span> : null}
            </p>
            <p className="text-sm break-all text-copy">{user.email}</p>
            {user.extraEmails.length > 0 ? (
              <p className="text-sm break-all text-copy" data-extra-emails={user.extraEmails.join(" ")}>
                Also signs in as {user.extraEmails.join(", ")}
              </p>
            ) : null}
          </div>
        </div>
      </td>
      <td className={`${cell} max-md:col-start-1 max-md:text-sm`} data-cell="role">
        <span className="font-semibold">{ROLE_LABEL[user.role]}</span>
        {user.role === "rep" && user.canAssignReps ? (
          <span className="block text-sm text-copy">Can assign reps</span>
        ) : null}
      </td>
      <td className={`${cell} max-md:col-start-1 max-md:text-sm`} data-cell="access">
        {user.status === "disabled" ? (
          <>
            <span className="font-semibold text-stop">Disabled</span>
            {user.disabledReason ? <span className="block text-sm wrap-break-word text-copy">{user.disabledReason}</span> : null}
          </>
        ) : (
          <span>Active</span>
        )}
      </td>
      <td className={`${cell} text-sm text-copy md:max-lg:hidden max-md:col-start-1`}>
        {user.lastSignInAt ? (
          <>
            <span className="md:hidden">Last signed in </span>
            {formatEasternMoment(user.lastSignInAt)}
          </>
        ) : (
          "Not signed in yet"
        )}
      </td>
      <td className={`${cell} pr-3 text-right max-md:col-start-2 max-md:row-start-1 max-md:pr-0`}>
        {user.isYou ? (
          <span className="inline-block max-w-36 text-sm text-copy">Another admin can change your account</span>
        ) : (
          <ActionMenu label={`Actions for ${user.name}`} items={items} />
        )}
      </td>
    </tr>
  );
}

function History({ entries }: { entries: UsersOverview["history"] }) {
  return (
    <section aria-labelledby="history-title">
      <h2 id="history-title" className="text-lg font-bold">
        History
      </h2>
      <p className="text-sm text-copy">The latest approvals and changes to people&apos;s access, newest first.</p>
      {entries.length === 0 ? (
        <p className="mt-3 text-[0.9375rem] text-copy">Nothing has changed yet.</p>
      ) : (
        <ol aria-label="User history" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
          {entries.map((entry) => (
            <li key={entry.id} className="flex flex-col gap-0.5 px-4 py-2.5 sm:flex-row sm:items-baseline sm:gap-4">
              <p className="min-w-0 flex-1 wrap-break-word">{describeUserEvent(entry)}</p>
              <time dateTime={entry.at} className="shrink-0 text-sm text-copy">
                {formatEasternMoment(entry.at)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

const DIALOG_CLASS =
  "m-auto w-[min(30rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

function DialogFrame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="p-5">
      <h2 className="text-xl leading-tight font-bold">{title}</h2>
      {children}
    </div>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="mt-3 rounded-chip border border-stop bg-stop-wash px-3 py-2 text-[0.9375rem] font-semibold">
      {message}
    </p>
  );
}

function AddUserDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (user: AdminUserRow) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  return (
    <Modal label="Add user" onClose={onClose} className={DIALOG_CLASS} initialFocus="#add-user-email">
      <DialogFrame title="Add user">
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const email = String(data.get("email") ?? "");
            const role = data.get("role") === "admin" ? "admin" : "rep";
            setPending(true);
            setError(null);
            startTransition(async () => {
              const result = await addUserAction(email, role);
              setPending(false);
              if (!result.ok) {
                setError(result.error);
                return;
              }
              onAdded(result.data);
              closeDialogOf(form);
            });
          }}
        >
          <p className="text-[0.9375rem] leading-relaxed text-copy">
            They get straight in the first time they sign in with their properlypr.com Google Workspace account. No
            other addresses can be added.
          </p>
          <label htmlFor="add-user-email" className="mt-4 block text-sm font-semibold">
            Email
          </label>
          <input
            id="add-user-email"
            name="email"
            type="text"
            inputMode="email"
            autoComplete="off"
            required
            placeholder="name@properlypr.com"
            className="mt-1 block min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base"
          />
          <fieldset className="mt-4">
            <legend className="text-sm font-semibold">Role</legend>
            <div className="mt-1 flex flex-wrap gap-4">
              <label className="inline-flex min-h-10 items-center gap-2">
                <input type="radio" name="role" value="rep" defaultChecked className="size-4 accent-carbon" />
                Rep
              </label>
              <label className="inline-flex min-h-10 items-center gap-2">
                <input type="radio" name="role" value="admin" className="size-4 accent-carbon" />
                Admin
              </label>
            </div>
          </fieldset>
          <ErrorLine message={error} />
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
              Cancel
            </button>
            <button type="submit" disabled={pending} className={PRIMARY}>
              {pending ? "Adding…" : "Add user"}
            </button>
          </div>
        </form>
      </DialogFrame>
    </Modal>
  );
}

function ReasonDialog({
  title,
  body,
  confirm,
  onClose,
  run,
  done,
}: {
  title: string;
  body: string;
  confirm: string;
  onClose: () => void;
  run: (reason: string) => Promise<ActionResult<unknown>>;
  done: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS} initialFocus="#reason">
      <DialogFrame title={title}>
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const reason = String(new FormData(form).get("reason") ?? "");
            setPending(true);
            setError(null);
            startTransition(async () => {
              const result = await run(reason);
              setPending(false);
              if (!result.ok) {
                setError(result.error);
                return;
              }
              done();
              closeDialogOf(form);
            });
          }}
        >
          <p className="text-[0.9375rem] leading-relaxed text-copy">{body}</p>
          <label htmlFor="reason" className="mt-4 block text-sm font-semibold">
            Reason <span className="font-normal text-copy">(optional, shown to admins)</span>
          </label>
          <textarea
            id="reason"
            name="reason"
            rows={3}
            maxLength={500}
            className="mt-1 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base"
          />
          <ErrorLine message={error} />
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
              Cancel
            </button>
            <button type="submit" disabled={pending} className={DANGER}>
              {pending ? "Saving…" : confirm}
            </button>
          </div>
        </form>
      </DialogFrame>
    </Modal>
  );
}

function RemoveDialog({ user, onClose, done }: { user: AdminUserRow; onClose: () => void; done: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const title = `Remove ${user.name}?`;
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <DialogFrame title={title}>
        <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
          This deletes the account for {user.email}. It is for people added by mistake or who never used the CRM;
          anyone with leads or history has to be disabled instead, so their name stays on their work. Signing in again
          would make them a new sign-up waiting for approval.
        </p>
        <ErrorLine message={error} />
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
            Cancel
          </button>
          <button
            type="button"
            disabled={pending}
            className={DANGER}
            onClick={(event) => {
              const button = event.currentTarget;
              setPending(true);
              setError(null);
              startTransition(async () => {
                const result = await removeUserAction(user.id);
                setPending(false);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                done();
                closeDialogOf(button);
              });
            }}
          >
            {pending ? "Removing…" : "Remove"}
          </button>
        </div>
      </DialogFrame>
    </Modal>
  );
}

/**
 * Unit 3.31 (docs/done/user-emails.md): a person's sign-in emails. The main
 * one (`users.email`) stays; extra ones can be added and removed. Adding an
 * address that already has its own account offers to merge that account into
 * this one, with a confirmation that says what moves.
 */
function EmailsDialog({
  user,
  onClose,
  mark,
}: {
  user: AdminUserRow;
  onClose: () => void;
  /** Marks the people this screen changes, so their live echo doesn't flash. */
  mark: (id: string) => void;
}) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [taken, setTaken] = useState<MergeCandidate | null>(null);
  const [confirming, setConfirming] = useState(false);
  const title = `Sign-in emails for ${user.name}`;

  function remove(email: string) {
    setPending(`remove:${email}`);
    setError(null);
    mark(user.id);
    startTransition(async () => {
      const result = await removeUserEmailAction(user.id, email);
      setPending(null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast({ message: `${email} no longer signs in as ${user.name}.` });
    });
  }

  function merge(other: MergeCandidate, button: HTMLElement) {
    setPending("merge");
    setError(null);
    mark(user.id);
    mark(other.id);
    startTransition(async () => {
      const result = await mergeUserIntoAction(user.id, other.id);
      setPending(null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast({
        message:
          other.extraEmails.length > 0
            ? `Merged ${other.email} into ${user.name}. All of its emails now sign in as ${user.name}.`
            : `Merged ${other.email} into ${user.name}. Both emails now sign in as ${user.name}.`,
      });
      closeDialogOf(button);
    });
  }

  return (
    // A constant initialFocus: changing it re-runs Modal's effect, which closes and reopens the dialog (and replays its animation).
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS} initialFocus="#add-sign-in-email">
      <DialogFrame title={taken && confirming ? `Merge ${taken.name} into ${user.name}?` : title}>
        {taken && confirming ? (
          <MergeConfirm keep={user} other={taken} />
        ) : (
          <>
            <p className="mt-3 text-[0.9375rem] leading-relaxed text-copy">
              Signing in with any of these properlypr.com Google Workspace accounts opens {user.name}&apos;s CRM: the same
              role, leads, tasks and history. The main email is the one shown across the CRM.
            </p>
            <ul aria-label={`Sign-in emails for ${user.name}`} className="mt-4 divide-y divide-ruling rounded-panel border border-ruling">
              <li className="flex min-w-0 flex-col gap-0.5 px-3 py-2.5" data-sign-in-email={user.email}>
                <span className="font-semibold break-all">{user.email}</span>
                <span className="text-sm text-copy">Main email (stays)</span>
              </li>
              {user.extraEmails.map((email) => (
                <li key={email} className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2" data-sign-in-email={email}>
                  <span className="min-w-0 flex-1 break-all">{email}</span>
                  <button
                    type="button"
                    disabled={pending !== null}
                    onClick={() => remove(email)}
                    className={DANGER}
                    aria-label={`Remove ${email}`}
                  >
                    {pending === `remove:${email}` ? "Removing…" : "Remove"}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {taken ? (
          confirming ? null : (
            <div className="mt-4 rounded-chip border border-ruling bg-sheet px-3 py-3" data-email-taken={taken.email}>
              <p className="text-[0.9375rem] leading-relaxed wrap-break-word">
                <span className="font-semibold break-all">{taken.email}</span> already has its own account:{" "}
                <span className="font-semibold">{taken.name}</span> ({ROLE_LABEL[taken.role]},{" "}
                {STATUS_WORD[taken.status]}). It can&apos;t be added while that account exists.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => setConfirming(true)} className={PRIMARY}>
                  Merge that account into this one
                </button>
                <button type="button" onClick={() => setTaken(null)} className={SECONDARY}>
                  Cancel
                </button>
              </div>
            </div>
          )
        ) : (
          <form
            className="mt-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const email = String(new FormData(form).get("email") ?? "");
              setPending("add");
              setError(null);
              mark(user.id);
              startTransition(async () => {
                const result = await addUserEmailAction(user.id, email);
                setPending(null);
                if (!result.ok) {
                  setError(result.error);
                  return;
                }
                if (result.data.kind === "taken") {
                  setTaken(result.data.other);
                  setConfirming(false);
                  return;
                }
                form.reset();
                toast({ message: `${result.data.email} now signs in as ${user.name}.` });
              });
            }}
          >
            <label htmlFor="add-sign-in-email" className="block text-sm font-semibold">
              Add another email
            </label>
            <div className="mt-1 flex flex-wrap gap-2">
              <input
                id="add-sign-in-email"
                name="email"
                type="text"
                inputMode="email"
                autoComplete="off"
                required
                placeholder="name@properlypr.com"
                className="block min-h-11 min-w-0 flex-1 basis-48 rounded-chip border border-ruling bg-sheet px-3 text-base"
              />
              <button type="submit" disabled={pending !== null} className={PRIMARY}>
                {pending === "add" ? "Adding…" : "Add email"}
              </button>
            </div>
            <p className="mt-1 text-sm text-copy">Only properlypr.com Google Workspace accounts.</p>
          </form>
        )}

        <ErrorLine message={error} />
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {taken && confirming ? (
            <>
              <button type="button" disabled={pending !== null} onClick={() => setConfirming(false)} className={SECONDARY}>
                Back
              </button>
              <button
                type="button"
                disabled={pending !== null}
                onClick={(event) => merge(taken, event.currentTarget)}
                className={DANGER}
              >
                {pending === "merge" ? "Merging…" : `Merge into ${user.name}`}
              </button>
            </>
          ) : (
            <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
              Done
            </button>
          )}
        </div>
      </DialogFrame>
    </Modal>
  );
}

const STATUS_WORD: Record<AdminUserRow["status"], string> = {
  approved: "active",
  pending: "waiting for approval",
  disabled: "disabled",
};

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What merging moves and what stays, in plain words, before the admin confirms. */
function MergeConfirm({ keep, other }: { keep: AdminUserRow; other: MergeCandidate }) {
  const owns = other.owns;
  const emails = [other.email, ...other.extraEmails];
  return (
    <div className="mt-3 text-[0.9375rem] leading-relaxed" data-merge-confirm={other.email}>
      <p className="text-copy">
        <span className="font-semibold break-all text-carbon">{other.email}</span> ({other.name}) has{" "}
        {plural(owns.leads, "lead", "leads")}, {plural(owns.organizations, "organization", "organizations")},{" "}
        {plural(owns.tasks, "task", "tasks")}, {plural(owns.meetings, "meeting", "meetings")} and{" "}
        {plural(owns.timeline, "timeline entry", "timeline entries")}.
      </p>
      <ul className="mt-3 list-disc space-y-1 pl-5">
        <li>
          Everything that account owns moves to {keep.name}: leads, organizations, tasks, meetings, notifications,
          timeline entries, calls, emails sent and its history.
        </li>
        <li>
          {keep.name} keeps their role ({ROLE_LABEL[keep.role]}) and access ({STATUS_WORD[keep.status]}).
        </li>
        <li className="wrap-break-word">
          <span className="break-all">{emails.join(", ")}</span> will sign in as {keep.name};{" "}
          <span className="break-all">{keep.email}</span> stays the main email.
        </li>
        <li className="wrap-break-word">
          The empty <span className="break-all">{other.email}</span> account is deleted and the history records the
          merge. This can&apos;t be undone.
        </li>
      </ul>
    </div>
  );
}
