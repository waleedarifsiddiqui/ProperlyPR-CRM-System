"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { addCommentAction, deleteCommentAction, editCommentAction } from "@/app/actions/comments";
import {
  activeMentionQuery,
  bodyToDraft,
  commentAnchor,
  commentParts,
  composeBody,
  COMMENT_MAX_LENGTH,
  filterMentionChoices,
  mentionLabel,
  type CommentView,
  type MentionChoice,
  type PickedMention,
} from "@/lib/comments";
import { easternDate, formatEasternTime, formatShortDate } from "@/lib/time";
import { useToast } from "@/components/workspace/toasts";

/**
 * Comments with @mentions on a lead (unit 3.5; done rules
 * `docs/done/comments.md`), on the organization record and the slide-over:
 *
 * - `LeadCommentComposer`: "Add a comment" for anyone who can see the lead
 *   (rule 1). Typing "@" opens a list of approved users (name and email) that
 *   works with the keyboard (arrows, Enter or Tab to pick, Escape to close)
 *   and by touch; picking one puts "@Name" in the box, saved as the person's
 *   id (rule 2).
 * - `commentTimelineItems`: the comments as timeline rows, merged by
 *   `LeadTimeline` in order with its other entries: author, time in US
 *   Eastern (as every timeline row; open question 300 on rule 1's "PKT"), the
 *   text with its line breaks, mentions as highlighted names, "edited", and
 *   Edit / Remove for those allowed; a removed one says "Comment removed".
 * - `MentionAccessBanner`: rule 4's "You can see this lead because <author>
 *   mentioned you".
 * - `CommentScroller`: a mention notification's link (`#comment-<id>`)
 *   scrolls the record to the comment and flashes it.
 *
 * The server (src/server/comments.ts) checks everything again.
 */

/** Rule 4: why a rep who isn't the lead's sees it, and that it is read-only for them. */
export function MentionAccessBanner({ access, className = "" }: { access: { authorName: string } | null; className?: string }) {
  if (!access) return null;
  return (
    <p
      role="note"
      data-mention-access
      className={`rounded-panel border border-ruling bg-slip-wash px-4 py-3 text-[0.9375rem] leading-relaxed text-carbon ${className}`}
    >
      <span className="font-semibold">You can see this lead because {access.authorName} mentioned you.</span>{" "}
      You can read it and add comments; only its rep or an admin can change it, call, email or text it.
    </p>
  );
}

/** "Add a comment" (rule 1), with the "@" picker (rule 2). */
export function LeadCommentComposer({
  leadId,
  choices,
  onSaved,
}: {
  leadId: string;
  choices: MentionChoice[];
  /** After a comment was saved (the slide-over re-reads the lead; the record refreshes from the action). */
  onSaved?: () => void;
}) {
  const toast = useToast();
  // A new editor after each saved comment: an empty box and no picked people left over.
  const [round, setRound] = useState(0);
  return (
    <CommentEditor
      key={round}
      label="Add a comment"
      placeholder="Write a comment. Type @ to mention someone."
      choices={choices}
      submitLabel="Comment"
      busyLabel="Saving"
      onSubmit={async (body) => {
        const result = await addCommentAction(leadId, body);
        if (!result.ok) {
          toast({ message: result.error, tone: "error" });
          return false;
        }
        setRound((n) => n + 1);
        onSaved?.();
        return true;
      }}
    />
  );
}

/**
 * One box for writing or editing a comment. `onSubmit` gets the stored body
 * (mentions as tokens) and says whether it was saved.
 */
function CommentEditor({
  label,
  placeholder,
  choices,
  initialText = "",
  initialPicked = [],
  submitLabel,
  busyLabel,
  autoFocus = false,
  onSubmit,
  onCancel,
}: {
  label: string;
  placeholder?: string;
  choices: MentionChoice[];
  initialText?: string;
  initialPicked?: PickedMention[];
  submitLabel: string;
  busyLabel: string;
  autoFocus?: boolean;
  onSubmit: (body: string) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const id = useId();
  const listId = `${id}-people`;
  const hintId = `${id}-hint`;
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(initialText);
  const [picked, setPicked] = useState<PickedMention[]>(initialPicked);
  const [query, setQuery] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const matches = useMemo(() => (query ? filterMentionChoices(choices, query.query) : []), [choices, query]);
  const open = query !== null && matches.length > 0;
  const activeIndex = Math.min(active, Math.max(matches.length - 1, 0));
  const body = composeBody(text, picked).trim();
  const left = COMMENT_MAX_LENGTH - body.length;

  useEffect(() => {
    if (autoFocus) boxRef.current?.focus();
  }, [autoFocus]);

  // On a phone the list can open below the fold (or under the keyboard): bring it into view once it opens.
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (open) listRef.current?.scrollIntoView({ block: "nearest" });
  }, [open]);

  /** Re-reads the "@…" before the caret after typing, clicking or moving the caret. */
  function track(box: HTMLTextAreaElement) {
    const next = box.selectionStart === box.selectionEnd ? activeMentionQuery(box.value, box.selectionStart) : null;
    setQuery((previous) => (previous?.start === next?.start && previous?.query === next?.query ? previous : next));
    if (!next || next.query !== query?.query) setActive(0);
  }

  function pick(choice: MentionChoice) {
    const box = boxRef.current;
    if (!box || !query) return;
    const label = mentionLabel(choice, choices);
    const caret = box.selectionStart;
    const before = text.slice(0, query.start);
    const after = text.slice(caret);
    const insert = `${label}${after.startsWith(" ") ? "" : " "}`;
    const next = `${before}${insert}${after}`;
    setText(next);
    setPicked((list) => (list.some((p) => p.id === choice.id && p.label === label) ? list : [...list, { id: choice.id, label }]));
    setQuery(null);
    setActive(0);
    const position = before.length + insert.length;
    requestAnimationFrame(() => {
      box.focus();
      box.setSelectionRange(position, position);
    });
  }

  async function submit() {
    if (busy) return;
    if (!body) {
      setProblem("Write something first.");
      boxRef.current?.focus();
      return;
    }
    if (left < 0) {
      setProblem(`That comment is too long: at most ${COMMENT_MAX_LENGTH} characters (each mention counts as 39).`);
      return;
    }
    setProblem(null);
    setBusy(true);
    const saved = await onSubmit(body);
    setBusy(false);
    if (!saved) boxRef.current?.focus();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (open) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive((activeIndex + 1) % matches.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive((activeIndex - 1 + matches.length) % matches.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(matches[activeIndex]);
        return;
      }
      if (event.key === "Escape") {
        // Close the list only; the slide-over stays open.
        event.preventDefault();
        event.stopPropagation();
        setQuery(null);
        return;
      }
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <form
      data-comment-form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={id} className="text-sm font-semibold text-copy">
        {label}
      </label>
      <div className="relative mt-2">
        <textarea
          id={id}
          ref={boxRef}
          rows={3}
          value={text}
          placeholder={placeholder}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={open ? `${listId}-${matches[activeIndex].id}` : undefined}
          aria-describedby={hintId}
          data-comment-box
          onChange={(event) => {
            setText(event.target.value);
            setProblem(null);
            track(event.target);
          }}
          onSelect={(event) => track(event.currentTarget)}
          onKeyDown={onKeyDown}
          onBlur={() => setQuery(null)}
          className="block w-full resize-y rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy"
        />
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="People to mention"
          hidden={!open}
          data-mention-list
          className="absolute top-full right-0 left-0 z-20 mt-1 max-h-64 overflow-y-auto rounded-chip border border-ruling bg-sheet py-1 shadow-[0_8px_24px_rgb(18_21_49/0.18)]"
        >
          {open
            ? matches.map((choice, index) => (
                <li
                  key={choice.id}
                  id={`${listId}-${choice.id}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  data-mention-option={choice.id}
                  // Keep the caret in the box (a tap or click would blur it and close the list first).
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(choice)}
                  className={`flex min-h-11 cursor-pointer flex-col justify-center px-3 py-1.5 ${index === activeIndex ? "bg-wash" : "hover:bg-pad"}`}
                >
                  <span className="text-[0.9375rem] font-semibold wrap-break-word">{choice.name}</span>
                  <span className="text-sm break-all text-copy">{choice.email}</span>
                </li>
              ))
            : null}
        </ul>
      </div>
      <p id={hintId} className="mt-1 text-xs text-copy">
        Plain text; line breaks are kept. Type @ to mention someone: they get a bell notification.
        {left < 200 ? (
          <span className={`ml-1 font-semibold ${left < 0 ? "text-stop" : ""}`} data-comment-left>
            {left < 0 ? `${-left} characters too long.` : `${left} characters left.`}
          </span>
        ) : null}
      </p>
      {problem ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? busyLabel : submitLabel}
        </button>
        {onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
          >
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

/** A comment as `LeadTimeline`'s extra row: its id, when, and what to show. */
export interface TimelineExtra {
  id: string;
  at: string;
  node: React.ReactNode;
}

/** Rule 1: the lead's comments as timeline rows (`LeadTimeline`'s `extraItems`). */
export function commentTimelineItems(
  comments: CommentView[],
  { choices, onChanged }: { choices: MentionChoice[]; onChanged?: () => void },
): TimelineExtra[] {
  return comments.map((comment) => ({
    id: `comment-${comment.id}`,
    at: comment.at,
    node: <CommentItem key={`comment-${comment.id}`} comment={comment} choices={choices} onChanged={onChanged} />,
  }));
}

function CommentItem({ comment, choices, onChanged }: { comment: CommentView; choices: MentionChoice[]; onChanged?: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const at = new Date(comment.at);
  const when = `${formatShortDate(easternDate(at))}, ${formatEasternTime(at)} ET`;

  if (comment.removed) {
    return (
      <li id={commentAnchor(comment.id)} data-comment={comment.id} data-comment-removed className="relative scroll-mt-24 border-l-2 border-ruling pb-4 pl-4 last:pb-0">
        <span aria-hidden="true" className="absolute top-1.5 -left-[5px] size-2 rounded-full bg-ruling" />
        <p className="text-[0.9375rem] text-copy italic">Comment removed</p>
        <p className="mt-1 text-xs text-copy">
          <time dateTime={comment.at}>{when}</time>
        </p>
      </li>
    );
  }

  const draft = editing ? bodyToDraft(comment.body, comment.mentions, comment.names, choices) : null;

  return (
    <li id={commentAnchor(comment.id)} data-comment={comment.id} className="relative scroll-mt-24 rounded-chip border-l-2 border-ruling pb-4 pl-4 last:pb-0">
      <span aria-hidden="true" className="absolute top-1.5 -left-[5px] size-2 rounded-full bg-slip" />
      <p className="text-[0.9375rem] leading-snug break-words">
        <span className="font-semibold">{comment.authorName}</span> commented
      </p>
      {draft ? (
        <div className="mt-2">
          <CommentEditor
            label="Edit the comment"
            choices={choices}
            initialText={draft.text}
            initialPicked={draft.picked}
            submitLabel="Save"
            busyLabel="Saving"
            autoFocus
            onCancel={() => setEditing(false)}
            onSubmit={async (body) => {
              const result = await editCommentAction(comment.id, body);
              if (!result.ok) {
                toast({ message: result.error, tone: "error" });
                return false;
              }
              setEditing(false);
              onChanged?.();
              return true;
            }}
          />
        </div>
      ) : (
        <p className="mt-1 rounded-chip bg-pad px-3 py-2 text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-wrap" data-comment-body>
          {commentParts(comment.body, comment.mentions, comment.names).map((part, index) =>
            part.kind === "text" ? (
              <span key={index}>{part.text}</span>
            ) : (
              <mark key={index} data-mention={part.userId} className="rounded-sm bg-slip-wash px-0.5 font-semibold text-carbon">
                @{part.name}
              </mark>
            ),
          )}
        </p>
      )}
      <p className="mt-1 text-xs text-copy">
        <time dateTime={comment.at}>{when}</time>
        {comment.editedAt ? (
          <span data-comment-edited title={`Edited ${formatShortDate(easternDate(new Date(comment.editedAt)))}, ${formatEasternTime(comment.editedAt)} ET`}>
            {" "}
            · edited
          </span>
        ) : null}
      </p>
      {!editing && (comment.canEdit || comment.canDelete) ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {confirming ? (
            <>
              <span className="text-sm">Remove this comment?</span>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  const result = await deleteCommentAction(comment.id);
                  setBusy(false);
                  if (!result.ok) {
                    toast({ message: result.error, tone: "error" });
                    return;
                  }
                  setConfirming(false);
                  onChanged?.();
                }}
                className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60"
              >
                {busy ? "Removing" : "Remove"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming(false)}
                className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
              >
                Keep it
              </button>
            </>
          ) : (
            <>
              {comment.canEdit ? (
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="min-h-10 rounded-chip px-2 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
                >
                  Edit
                </button>
              ) : null}
              {comment.canDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirming(true)}
                  className="min-h-10 rounded-chip px-2 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
                >
                  Remove
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </li>
  );
}

/**
 * Rule 3: a mention notification opens `/organizations/<id>#comment-<id>`.
 * The record streams in after the navigation, so the browser's own jump to
 * the anchor can miss it: once the comment is on screen (and whenever the
 * hash changes), scroll to it and flash it.
 */
export function CommentScroller({ commentIds }: { commentIds: string[] }) {
  const key = commentIds.join(",");
  // The anchor already scrolled to: a refresh (a new comment arriving) doesn't jump back to it.
  const done = useRef<string | null>(null);
  useEffect(() => {
    const ids = new Set(key ? key.split(",") : []);
    const go = (event?: Event) => {
      const hash = decodeURIComponent(window.location.hash.slice(1));
      if (!hash.startsWith("comment-") || !ids.has(hash.slice("comment-".length))) return;
      if (!event && done.current === hash) return;
      done.current = hash;
      const element = document.getElementById(hash);
      if (!element) return;
      element.scrollIntoView({ block: "center" });
      element.classList.remove("animate-flash");
      // Restart the flash on a repeat visit to the same comment.
      void element.offsetWidth;
      element.classList.add("animate-flash");
    };
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, [key]);
  return null;
}
