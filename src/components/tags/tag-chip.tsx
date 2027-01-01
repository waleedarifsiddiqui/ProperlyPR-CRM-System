import { TAG_COLORS, type TagChip } from "@/lib/tags";

/**
 * One tag as a chip, in its colour (unit 3.4b). Long names wrap rather than
 * push the row sideways on a phone. `onRemove` adds a small "Remove" button.
 */
export function TagChipView({
  tag,
  onRemove,
  busy = false,
  size = "md",
}: {
  tag: Pick<TagChip, "name" | "color">;
  onRemove?: () => void;
  busy?: boolean;
  size?: "sm" | "md";
}) {
  const color = TAG_COLORS[tag.color] ?? TAG_COLORS.slate;
  return (
    <span
      data-tag-chip={tag.name}
      className={`inline-flex max-w-full min-w-0 items-center gap-1 rounded-chip border font-semibold [overflow-wrap:anywhere] ${
        size === "sm" ? "px-1.5 py-0 text-2xs leading-5" : "px-2 py-0.5 text-xs"
      }`}
      style={{ backgroundColor: color.background, color: color.text, borderColor: color.border }}
    >
      <span className="min-w-0">{tag.name}</span>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          disabled={busy}
          aria-label={`Remove tag ${tag.name}`}
          className="-my-1 -mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-black/10 disabled:opacity-50"
        >
          <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M3 3l6 6M9 3l-6 6" />
          </svg>
        </button>
      ) : null}
    </span>
  );
}

/** A row of chips (the Organizations list, the merge view); nothing when there are none. */
export function TagChipList({ tags, size = "sm", className = "" }: { tags?: TagChip[]; size?: "sm" | "md"; className?: string }) {
  if (!tags?.length) return null;
  return (
    <ul aria-label="Tags" className={`flex min-w-0 flex-wrap gap-1 ${className}`}>
      {tags.map((t) => (
        <li key={t.id} className="min-w-0">
          <TagChipView tag={t} size={size} />
        </li>
      ))}
    </ul>
  );
}
