import Link from "next/link";

/** Table or Board, as two links (the choice is in the URL: ?view=board). */
export function ViewSwitch({ view, params }: { view: "table" | "board"; params: URLSearchParams }) {
  const table = new URLSearchParams(params);
  table.delete("view");
  table.delete("page");
  const board = new URLSearchParams(params);
  board.set("view", "board");
  board.delete("page");
  const link = (active: boolean) =>
    [
      "inline-flex min-h-10 items-center rounded-chip px-3 text-sm font-semibold",
      active ? "bg-sheet text-carbon shadow-[0_1px_2px_rgb(18_21_49/0.15)]" : "text-copy hover:text-carbon",
    ].join(" ");
  return (
    <nav aria-label="View" className="inline-flex gap-1 rounded-chip bg-wash p-1" data-tour="org-view-switch">
      <Link href={`/organizations${table.size ? `?${table}` : ""}`} aria-current={view === "table" ? "page" : undefined} className={link(view === "table")}>
        Table
      </Link>
      <Link href={`/organizations?${board}`} aria-current={view === "board" ? "page" : undefined} className={link(view === "board")}>
        Board
      </Link>
    </nav>
  );
}
