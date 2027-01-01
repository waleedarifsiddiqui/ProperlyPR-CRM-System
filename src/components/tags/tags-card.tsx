"use client";

import { startTransition, useId, useState } from "react";
import { createTagAction, deleteTagAction, updateTagAction } from "@/app/actions/tags";
import { useToast } from "@/components/workspace/toasts";
import { parseTagName, TAG_COLOR_KEYS, TAG_COLORS, TAG_NAME_MAX, type TagAdminView, type TagColor } from "@/lib/tags";
import { TagChipView } from "./tag-chip";

/**
 * Settings → "Tags" (unit 3.4b; done rule duplicates.md 6). Admins only: the
 * page shows it to admins, and every action checks again on the server.
 * Create a tag (a name and a colour from the fixed palette), rename it,
 * recolour it, or delete it: deleting asks first, saying how many leads carry
 * it, because it comes off all of them.
 */
export function TagsCard({ initial }: { initial: TagAdminView[] }) {
  const id = useId();
  const toast = useToast();
  const [list, setList] = useState(initial);
  const [name, setName] = useState("");
  const [color, setColor] = useState<TagColor>("blue");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const sorted = (items: TagAdminView[]) => [...items].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));

  function onCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseTagName(name);
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof createTagAction>>;
      try {
        result = await createTagAction(parsed.name, color);
      } catch {
        result = { ok: false, error: "The tag wasn't created. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setList((l) => sorted([...l, result.data]));
      setName("");
      toast({ message: `Created the tag “${result.data.name}”.` });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4 md:col-span-2" data-tags-card>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Tags
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        Labels anyone who can edit a lead can put on it, from the record and the slide-over. The Organizations list shows them and
        filters by them. Only admins create, rename, recolour and delete them.
      </p>

      <form onSubmit={onCreate} noValidate aria-label="New tag" className="mt-3 space-y-3">
        <div>
          <label htmlFor={`${id}-name`} className="text-sm font-semibold">
            New tag
          </label>
          <input
            id={`${id}-name`}
            type="text"
            value={name}
            maxLength={TAG_NAME_MAX + 20}
            autoComplete="off"
            aria-invalid={problem ? true : undefined}
            placeholder="Board member"
            onChange={(event) => setName(event.target.value)}
            className={`mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base sm:max-w-sm ${problem ? "border-stop" : "border-ruling"}`}
          />
          {problem ? (
            <p role="alert" className="mt-1 text-sm font-semibold text-stop">
              {problem}
            </p>
          ) : null}
        </div>
        <ColorChoice name={`${id}-color`} value={color} onChange={setColor} />
        <button type="submit" disabled={busy} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
          {busy ? "Creating" : "Create tag"}
        </button>
      </form>

      <h3 className="mt-5 text-sm font-semibold text-copy">{list.length ? `${list.length} ${list.length === 1 ? "tag" : "tags"}` : "No tags yet"}</h3>
      {list.length ? (
        <ul className="mt-1 divide-y divide-ruling border-y border-ruling" data-tags-list>
          {list.map((tag) => (
            <TagRow
              key={tag.id}
              tag={tag}
              onSaved={(saved) => setList((l) => sorted(l.map((t) => (t.id === saved.id ? saved : t))))}
              onDeleted={(deletedId) => setList((l) => l.filter((t) => t.id !== deletedId))}
              onCountChanged={(tagId, leadCount) => setList((l) => l.map((t) => (t.id === tagId ? { ...t, leadCount } : t)))}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ColorChoice({ name, value, onChange }: { name: string; value: TagColor; onChange: (c: TagColor) => void }) {
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="text-sm font-semibold">Colour</legend>
      <div className="mt-1 flex flex-wrap gap-1.5">
        {TAG_COLOR_KEYS.map((key) => {
          const spec = TAG_COLORS[key];
          return (
            <label
              key={key}
              className={`inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-chip border px-2 text-sm font-semibold ${
                value === key ? "outline-2 outline-offset-1 outline-carbon" : ""
              }`}
              style={{ backgroundColor: spec.background, color: spec.text, borderColor: spec.border }}
            >
              <input type="radio" name={name} value={key} checked={value === key} onChange={() => onChange(key)} className="size-4 accent-carbon" />
              {spec.label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function TagRow({
  tag,
  onSaved,
  onDeleted,
  onCountChanged,
}: {
  tag: TagAdminView;
  onSaved: (tag: TagAdminView) => void;
  onDeleted: (id: string) => void;
  onCountChanged: (id: string, leadCount: number) => void;
}) {
  const id = useId();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(tag.name);
  const [color, setColor] = useState<TagColor>(tag.color);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseTagName(name);
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    const changes: { name?: string; color?: string } = {};
    if (parsed.name !== tag.name) changes.name = parsed.name;
    if (color !== tag.color) changes.color = color;
    if (!Object.keys(changes).length) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof updateTagAction>>;
      try {
        result = await updateTagAction(tag.id, changes);
      } catch {
        result = { ok: false, error: "The tag wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onSaved(result.data);
      setEditing(false);
      toast({ message: `Saved the tag “${result.data.name}”.` });
    });
  }

  function remove() {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof deleteTagAction>>;
      try {
        result = await deleteTagAction(tag.id, tag.leadCount);
      } catch {
        result = { ok: false, error: "The tag wasn't deleted. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        // Put on more leads since the question: ask again with the new number.
        const more = /is now on (\d+)/.exec(result.error);
        if (more) onCountChanged(tag.id, Number(more[1]));
        toast({ message: result.error, tone: "error" });
        return;
      }
      onDeleted(tag.id);
      toast({
        message:
          result.data.removedFrom > 0
            ? `Deleted “${tag.name}” and removed it from ${result.data.removedFrom} ${result.data.removedFrom === 1 ? "lead" : "leads"}.`
            : `Deleted “${tag.name}”.`,
      });
    });
  }

  if (editing) {
    return (
      <li className="py-3">
        <form onSubmit={save} noValidate aria-label={`Edit tag ${tag.name}`} className="space-y-3">
          <div>
            <label htmlFor={`${id}-name`} className="text-sm font-semibold">
              Name
            </label>
            <input
              id={`${id}-name`}
              type="text"
              value={name}
              autoComplete="off"
              aria-invalid={problem ? true : undefined}
              onChange={(event) => setName(event.target.value)}
              className={`mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base sm:max-w-sm ${problem ? "border-stop" : "border-ruling"}`}
            />
            {problem ? (
              <p role="alert" className="mt-1 text-sm font-semibold text-stop">
                {problem}
              </p>
            ) : null}
          </div>
          <ColorChoice name={`${id}-color`} value={color} onChange={setColor} />
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
              {busy ? "Saving" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setName(tag.name);
                setColor(tag.color);
                setProblem(null);
              }}
              className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
            >
              Cancel
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" data-tag-row={tag.name}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <TagChipView tag={tag} />
        <span className="text-sm text-copy">
          {tag.leadCount === 0 ? "On no leads" : `On ${tag.leadCount} ${tag.leadCount === 1 ? "lead" : "leads"}`}
        </span>
      </div>
      {confirming ? (
        <div role="alertdialog" aria-label={`Delete ${tag.name}?`} className="flex min-w-0 flex-col gap-2 sm:items-end">
          <p className="text-sm font-semibold">
            {tag.leadCount > 0
              ? `Delete “${tag.name}”? It comes off ${tag.leadCount} ${tag.leadCount === 1 ? "lead" : "leads"}.`
              : `Delete “${tag.name}”? No lead has it.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={remove} disabled={busy} className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60">
              {busy ? "Deleting" : tag.leadCount > 0 ? `Delete and remove from ${tag.leadCount}` : "Delete"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
            >
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setEditing(true)}
            aria-label={`Rename or recolour ${tag.name}`}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            Edit
          </button>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            aria-label={`Delete ${tag.name}`}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold text-stop hover:border-stop"
          >
            Delete
          </button>
        </div>
      )}
    </li>
  );
}
