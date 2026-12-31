"use client";

import Link from "next/link";
import {
  startTransition,
  useCallback,
  useEffect,
  useId,
  useOptimistic,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  BOARD_STATUSES,
  boardMinWidth,
  countByStatus,
  openAfterPinsChange,
  splitBoard,
  toggleOpenParked,
} from "@/lib/board-layout";
import { matchesQuery, type LeadQuery } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { PIPELINE_ORDER, STATUS_META } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { describeDue, easternDate } from "@/lib/time";
import { TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { useFlashKey, useLiveLeads } from "@/components/workspace/live";
import { Modal } from "@/components/workspace/modal";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { useBoardPins } from "./board-pins";
import { DoNotCallMark, StatusLamp } from "./status";
import { useLeadActions } from "./use-lead-actions";

/**
 * The pipeline: one column per status (done rule 2, "dragging a lead between
 * columns saves it").
 *
 * - Computer (unit 1.2c, docs/done/board-layout.md): the board never scrolls
 *   sideways. The person's pinned statuses are full columns sharing the width;
 *   the rest are parked in the "Parked" rail on the right, each with its
 *   colour, name and count. Clicking a rail row opens that status as a column
 *   beside the rail (the others shrink; one open at a time); clicking it again
 *   or the column's Close collapses it. Do not call isn't on it. The pins come
 *   from the person's own row (`useBoardPins`, the Columns control). Whether
 *   the columns fit is decided in CSS: the `board:` variant
 *   (src/app/globals.css) applies only when the window is `lg` or wider and
 *   the board is at least `boardMinWidth(pins)` wide; otherwise the board is
 *   the phone's list, so the server HTML is already right and nothing jumps
 *   after hydration.
 * - Drag a card with the mouse onto a column or a rail row. The card moves at
 *   once (useOptimistic), the status is saved by a Server Action that also
 *   writes the timeline, and the card rolls back with a message if the save is
 *   refused. Dropping on a rail row moves the lead without opening the row.
 *   Escape cancels.
 * - Everywhere: each card has "Move to", which opens a list of statuses with
 *   an optional note saved with the change (unit 1.6). That is the touch and
 *   keyboard path. Dragging stays one step, without a note.
 * - Phones (below 1024px), and computer windows too narrow for the pins: one
 *   column at a time, chosen from a status list, so nothing scrolls sideways.
 *   The list is unavailable until the board is hydrated (useHydrated), so a
 *   column chosen early can't be reset. Unit 1.2c changes nothing here.
 */

interface Props {
  leads: LeadSummary[];
  query: LeadQuery;
  today: string;
  truncated: boolean;
}

interface DragState {
  lead: LeadSummary;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  width: number;
  active: boolean;
  x: number;
  y: number;
}

const DRAG_THRESHOLD = 6;

/** Every status with a section: the board's, then Do not call (in the phone's list only). */
const SECTIONS: readonly LeadStatus[] = [...BOARD_STATUSES, "do_not_call"];

const noSubscribe = () => () => {};

/**
 * False in the server HTML and while React hydrates it, true after. The board
 * streams in its own Suspense boundary, so it can still be plain HTML after
 * the rest of the page (the top bar, the live signal) is interactive. A
 * column picked in that window would be lost: hydration puts the select back
 * to the state React rendered. So the column select stays unavailable until
 * the board is hydrated, and a choice made then always sticks.
 */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/** The status a drop at this point lands on: a column, or a row of the Parked rail. */
function dropTargetAt(x: number, y: number): LeadStatus | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const data = (el as HTMLElement).dataset;
    const status = data?.column ?? data?.railStatus;
    if (status) return status as LeadStatus;
  }
  return null;
}

export function PipelineBoard({ leads: serverLeads, query, today, truncated }: Props) {
  const include = useCallback(
    (lead: LeadSummary) => matchesQuery(lead, { ...query, statuses: [] }, today),
    [query, today],
  );
  const live = useLiveLeads(serverLeads, include);
  const [leads, moveOptimistic] = useOptimistic(live, (list, action: { id: string; status: LeadStatus }) =>
    list.map((l) => (l.id === action.id ? { ...l, status: action.status } : l)),
  );
  const { changeStatus } = useLeadActions();
  const { openLead } = useWorkspace();
  const [phoneColumn, setPhoneColumn] = useState<LeadStatus>(() => query.statuses[0] ?? "new");
  const hydrated = useHydrated();
  const [moveFor, setMoveFor] = useState<LeadSummary | null>(null);
  const idPrefix = useId();

  const { pins } = useBoardPins();
  const { pinned, parked } = splitBoard(pins);
  const pinnedSet = new Set(pinned);
  const [openParked, setOpenParked] = useState<LeadStatus | null>(null);
  // A status pinned while it was open is a column now; don't bring it back open if it's unpinned later.
  const [pinsSeen, setPinsSeen] = useState(pins);
  if (pins !== pinsSeen) {
    setPinsSeen(pins);
    setOpenParked(openAfterPinsChange(openParked, pins));
  }
  const open = openAfterPinsChange(openParked, pins);
  const railRows = useRef(new Map<LeadStatus, HTMLButtonElement>());

  const [dragging, setDragging] = useState<{ lead: LeadSummary; width: number } | null>(null);
  const [overColumn, setOverColumn] = useState<LeadStatus | null>(null);
  const drag = useRef<DragState | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  const [pressed, setPressed] = useState(false);

  const moveLead = useCallback(
    (lead: LeadSummary, to: LeadStatus, note?: string) => {
      if (lead.status === to) return;
      startTransition(async () => {
        moveOptimistic({ id: lead.id, status: to });
        await changeStatus(lead, to, { note });
      });
    },
    [changeStatus, moveOptimistic],
  );

  // Pointer dragging (mouse and pen; touch uses "Move to").
  useEffect(() => {
    if (!pressed) return;

    const placeGhost = () => {
      const d = drag.current;
      if (!d || !ghostRef.current) return;
      ghostRef.current.style.transform = `translate(${d.x - d.offsetX}px, ${d.y - d.offsetY}px) rotate(1.5deg)`;
    };

    const onMove = (event: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.x = event.clientX;
      d.y = event.clientY;
      if (!d.active) {
        if (Math.hypot(d.x - d.startX, d.y - d.startY) < DRAG_THRESHOLD) return;
        d.active = true;
        setDragging({ lead: d.lead, width: d.width });
        document.body.style.userSelect = "none";
      }
      placeGhost();
      setOverColumn(dropTargetAt(d.x, d.y));
    };
    const finish = (commit: boolean) => {
      const d = drag.current;
      drag.current = null;
      document.body.style.userSelect = "";
      setPressed(false);
      setDragging(null);
      setOverColumn(null);
      if (!d?.active) return;
      suppressClick.current = true;
      setTimeout(() => (suppressClick.current = false), 0);
      if (!commit) return;
      // A rail row only moves the lead: it doesn't open (rule 4).
      const target = dropTargetAt(d.x, d.y);
      if (target) moveLead(d.lead, target);
    };
    const onUp = () => finish(true);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") finish(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKey);
    };
  }, [pressed, moveLead]);

  // Put the ghost under the pointer as soon as it mounts.
  useEffect(() => {
    const d = drag.current;
    if (dragging && d && ghostRef.current) {
      ghostRef.current.style.transform = `translate(${d.x - d.offsetX}px, ${d.y - d.offsetY}px) rotate(1.5deg)`;
    }
  }, [dragging]);

  function onPointerDown(event: React.PointerEvent<HTMLElement>, lead: LeadSummary) {
    if (event.button !== 0 || event.pointerType === "touch") return;
    if ((event.target as HTMLElement).closest("[data-no-drag]")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    drag.current = {
      lead,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      active: false,
      x: event.clientX,
      y: event.clientY,
    };
    setPressed(true);
  }

  function toggleParked(status: LeadStatus) {
    setOpenParked((current) => toggleOpenParked(current, status, pins));
  }

  /** The open column's Close: collapse it and put focus back on its rail row (the button it had is gone). */
  function closeParked(status: LeadStatus) {
    setOpenParked(null);
    railRows.current.get(status)?.focus();
  }

  // The leads here already match the search and filters (server query, then `include` for live changes).
  const counts = countByStatus(leads);
  const sectionId = (status: LeadStatus) => `${idPrefix}-column-${status}`;
  const isDropTarget = (status: LeadStatus) =>
    overColumn === status && dragging !== null && dragging.lead.status !== status;

  return (
    <>
      {/* The `pipeline` container: its width and data-board-min decide between columns and the phone list. */}
      <div className="mt-5 @container/pipeline" data-board-min={boardMinWidth(pinned.length)}>
        {/* A computer window too narrow for the pinned columns shows the phone's list; say why and what to do. */}
        <p className="mb-3 hidden text-sm text-copy lg:block board:hidden" data-board-too-narrow>
          This window is too narrow to show {pinned.length} pinned {pinned.length === 1 ? "status" : "statuses"} side by
          side, so the board shows one status at a time. Unpin some in Columns, or widen the window, to see the columns.
        </p>
        <div className="mb-3 flex flex-col gap-2 board:hidden">
          <label htmlFor="board-column" className="text-sm font-semibold">
            Show leads at
          </label>
          <div className="flex items-center gap-2">
            <StatusLamp status={phoneColumn} className="size-3" />
            <select
              id="board-column"
              value={phoneColumn}
              disabled={!hydrated}
              onChange={(event) => setPhoneColumn(event.target.value as LeadStatus)}
              className="min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base font-semibold"
            >
              {PIPELINE_ORDER.map((status) => (
                <option key={status} value={status}>
                  {STATUS_META[status].label} ({counts.get(status) ?? 0})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div role="region" aria-label="Pipeline board" className="flex flex-col gap-3 board:flex-row board:items-start board:gap-[8px]">
          {/* In the order they show (pinned, then the open parked one beside the rail), so the tab order matches. */}
          {[...pinned, ...(open ? [open] : []), ...SECTIONS.filter((s) => !pinnedSet.has(s) && s !== open)].map((status) => {
            const columnLeads = leads.filter((l) => l.status === status);
            const isOpen = status === open;
            const onBoard = pinnedSet.has(status) || isOpen;
            return (
              <section
                key={status}
                id={sectionId(status)}
                data-column={status}
                data-parked={isOpen ? "open" : undefined}
                aria-label={STATUS_META[status].label}
                className={[
                  "flex-col rounded-panel bg-wash p-2",
                  status === phoneColumn ? "flex" : "hidden",
                  onBoard
                    ? "board:flex board:max-h-[calc(100dvh-13rem)] board:min-w-0 board:flex-1 board:basis-0"
                    : "board:hidden",
                  isOpen ? "board:animate-rise board:ring-1 board:ring-focus" : "",
                  isDropTarget(status) ? "outline-2 outline-offset-2 outline-focus" : "",
                ].join(" ")}
              >
                <h2 className="flex items-center gap-2 px-2 pt-1 pb-2 text-sm font-semibold">
                  <StatusLamp status={status} />
                  {/* Narrow board columns wrap a long name ("Callback requested") rather than cut it off. */}
                  <span className="min-w-0 flex-1 truncate board:overflow-visible board:leading-snug board:break-words board:whitespace-normal">
                    {STATUS_META[status].label}
                  </span>
                  <span className="text-copy tabular-nums" aria-label={`${columnLeads.length} leads`}>
                    {columnLeads.length}
                  </span>
                  {isOpen ? (
                    <button
                      type="button"
                      onClick={() => closeParked(status)}
                      aria-label={`Close ${STATUS_META[status].label}`}
                      className="-my-1 -mr-1 hidden size-7 shrink-0 items-center justify-center rounded-chip text-copy hover:bg-sheet hover:text-carbon board:inline-flex"
                    >
                      <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.6">
                        <path d="M3 3l6 6M9 3l-6 6" />
                      </svg>
                    </button>
                  ) : null}
                </h2>
                <ul className="flex min-h-16 flex-col gap-2 board:overflow-y-auto board:pr-0.5">
                  {columnLeads.map((lead) => (
                    <li key={lead.id}>
                      <BoardCard
                        lead={lead}
                        today={today}
                        lifted={dragging?.lead.id === lead.id}
                        onPointerDown={(event) => onPointerDown(event, lead)}
                        onOpen={() => {
                          if (!suppressClick.current) openLead(lead.id);
                        }}
                        onMove={() => setMoveFor(lead)}
                      />
                    </li>
                  ))}
                  {columnLeads.length === 0 ? (
                    <li className="rounded-chip border border-dashed border-ruling px-3 py-4 text-center text-sm text-copy">
                      <span className="hidden board:inline">Drag a lead here to move it to {STATUS_META[status].label}.</span>
                      <span className="board:hidden">No leads at {STATUS_META[status].label}. Choose another status above.</span>
                    </li>
                  ) : null}
                </ul>
              </section>
            );
          })}

          {pinned.length === 0 && !open ? (
            <p className="hidden rounded-panel border border-dashed border-ruling px-4 py-6 text-center text-sm text-copy board:block board:flex-1">
              No statuses are pinned. Open one from Parked, or pin some in Columns.
            </p>
          ) : null}

          {parked.length ? (
            <aside
              aria-label="Parked statuses"
              className="hidden w-[184px] shrink-0 flex-col rounded-panel bg-wash p-2 board:flex"
            >
              <div className="px-2 pt-1 pb-2">
                <h2 className="text-sm font-semibold">Parked</h2>
                <p className="mt-0.5 text-2xs leading-snug text-copy">Click one to open it. Drop a lead on one to move it there.</p>
              </div>
              <ul className="flex flex-col gap-0.5">
                {parked.map((status) => {
                  const isOpen = status === open;
                  const count = counts.get(status) ?? 0;
                  return (
                    <li key={status}>
                      <button
                        type="button"
                        ref={(el) => {
                          if (el) railRows.current.set(status, el);
                          else railRows.current.delete(status);
                        }}
                        data-rail-status={status}
                        aria-expanded={isOpen}
                        aria-controls={sectionId(status)}
                        aria-label={`${STATUS_META[status].label}, ${count} ${count === 1 ? "lead" : "leads"}`}
                        onClick={() => toggleParked(status)}
                        className={[
                          "flex min-h-11 w-full items-center gap-1.5 rounded-chip px-1.5 py-1.5 text-left text-sm",
                          isOpen ? "bg-sheet font-semibold shadow-[inset_2px_0_0_var(--color-focus)]" : "hover:bg-sheet/60",
                          isDropTarget(status) ? "outline-2 outline-offset-1 outline-focus" : "",
                        ].join(" ")}
                      >
                        <StatusLamp status={status} />
                        <span className="min-w-0 flex-1 leading-snug break-words">{STATUS_META[status].label}</span>
                        <span className="text-copy tabular-nums">{count}</span>
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 12 12"
                          className={`size-3 shrink-0 text-copy transition-transform ${isOpen ? "rotate-180" : ""}`}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                        >
                          <path d="M4.5 3l3 3-3 3" />
                        </svg>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <p className="mt-auto border-t border-ruling px-2 pt-2 text-2xs leading-snug text-copy">Choose what&apos;s pinned in Columns.</p>
            </aside>
          ) : null}
        </div>

        {truncated ? (
          <p className="mt-2 text-sm text-copy">The board shows the first 500 leads. Filter by rep or work tab to see the rest.</p>
        ) : null}
      </div>

      {dragging ? (
        <div
          ref={ghostRef}
          aria-hidden="true"
          className="pointer-events-none fixed top-0 left-0 z-50"
          style={{ width: dragging.width }}
        >
          <CardBody lead={dragging.lead} today={today} flow className="shadow-[0_16px_36px_rgb(18_21_49/0.3)]" />
        </div>
      ) : null}

      {moveFor ? (
        <MoveToDialog
          lead={leads.find((l) => l.id === moveFor.id) ?? moveFor}
          onPick={(to, note) => moveLead(leads.find((l) => l.id === moveFor.id) ?? moveFor, to, note)}
          onClose={() => setMoveFor(null)}
        />
      ) : null}
    </>
  );
}

function BoardCard({
  lead,
  today,
  lifted,
  onPointerDown,
  onOpen,
  onMove,
}: {
  lead: LeadSummary;
  today: string;
  lifted: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onOpen: () => void;
  onMove: () => void;
}) {
  const flashKey = useFlashKey(lead.id);
  return (
    <article
      key={flashKey}
      data-lead-card={lead.id}
      aria-label={lead.organizationName}
      onPointerDown={onPointerDown}
      className={`relative ${lifted ? "opacity-40" : ""} ${flashKey ? "animate-flash rounded-panel" : ""} lg:cursor-grab`}
    >
      <CardBody
        lead={lead}
        today={today}
        actions={
          <>
            <Link
              href={`/organizations/${lead.organizationId}`}
              data-no-drag
              draggable={false}
              aria-label={`Full record of ${lead.organizationName}`}
              className="inline-flex min-h-9 items-center rounded-chip px-2 text-xs font-semibold text-copy underline underline-offset-2 hover:text-carbon"
            >
              Record
            </Link>
            <button
              type="button"
              data-no-drag
              onClick={onMove}
              aria-label={`Move ${lead.organizationName} to another status`}
              className="min-h-9 rounded-chip border border-ruling bg-sheet px-2.5 text-xs font-semibold hover:border-copy"
            >
              Move to
            </button>
          </>
        }
      >
        <button
          type="button"
          onClick={onOpen}
          className="text-left font-semibold leading-snug break-words after:absolute after:inset-0 after:rounded-panel after:content-['']"
        >
          {lead.organizationName}
        </button>
      </CardBody>
    </article>
  );
}

/**
 * A card's content. On a phone (and in the phone list) the rep and the
 * actions sit on one bottom line, as before unit 1.2c. In the computer
 * board's columns, which can be as narrow as 160 px, everything flows top to
 * bottom and wraps instead (`board:` classes): name, person, phone and due
 * line, rep, then Record and Move to. The drag ghost is drawn outside the
 * board, so it asks for the column look with `flow`.
 */
function CardBody({
  lead,
  today,
  className = "",
  flow = false,
  actions,
  children,
}: {
  lead: LeadSummary;
  today: string;
  className?: string;
  flow?: boolean;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const overdue = lead.dueDate !== null && lead.dueDate < today && !lead.doNotCall && lead.status !== "not_interested";
  const agreedToday = lead.agreedTime && easternDate(new Date(lead.agreedTime)) === today;
  const zone = useLeadZone(lead);
  return (
    <div className={`rounded-panel bg-sheet px-3 pt-2.5 text-sm ${flow ? "pb-2.5" : "pb-12 board:pb-2.5"} ${className}`}>
      {children ?? <p className="font-semibold leading-snug break-words">{lead.organizationName}</p>}
      {lead.personName ? <p className="mt-0.5 truncate text-copy">{lead.personName}</p> : null}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        {lead.doNotCall ? <DoNotCallMark /> : lead.phone ? <span className="tabular-nums">{formatPhone(lead.phone)}</span> : null}
        {/* Unit 3.0: the lead's zone first, the viewer's muted after it. */}
        {agreedToday ? <TwoZoneTime instant={lead.agreedTime!} zone={zone} leadClassName="font-semibold" /> : null}
        {lead.dueDate && !agreedToday ? (
          <span className={overdue ? "font-semibold text-stop" : "text-copy"}>{describeDue(lead.dueDate, today)}</span>
        ) : null}
      </div>
      <p
        className={
          flow
            ? "mt-2 text-xs break-words text-copy"
            : "absolute bottom-3.5 left-3 max-w-[38%] truncate text-xs text-copy board:static board:mt-2 board:max-w-none board:overflow-visible board:break-words board:whitespace-normal"
        }
      >
        {lead.assignedRepName ?? "Unassigned"}
      </p>
      {actions ? (
        <div className="absolute right-2 bottom-2 z-10 flex items-center gap-1 board:relative board:right-auto board:bottom-auto board:-mr-1 board:mt-1.5 board:flex-wrap board:justify-end">
          {actions}
        </div>
      ) : null}
    </div>
  );
}

function MoveToDialog({
  lead,
  onPick,
  onClose,
}: {
  lead: LeadSummary;
  onPick: (status: LeadStatus, note?: string) => void;
  onClose: () => void;
}) {
  const noteId = useId();
  const [note, setNote] = useState("");
  return (
    <Modal
      label={`Move ${lead.organizationName}`}
      onClose={onClose}
      initialFocus="[data-autofocus]"
      className="m-0 mt-auto w-full max-w-none rounded-t-panel bg-sheet p-0 text-carbon sm:m-auto sm:w-[24rem] sm:rounded-panel"
    >
      <div className="flex items-center justify-between gap-3 border-b border-ruling px-4 py-2">
        <h2 className="min-w-0 truncate text-base font-bold">Move {lead.organizationName} to</h2>
        <button
          type="button"
          data-autofocus
          onClick={(event) => event.currentTarget.closest("dialog")?.close()}
          className="min-h-11 shrink-0 rounded-chip border border-ruling px-4 text-sm font-semibold"
        >
          Cancel
        </button>
      </div>
      <div className="border-b border-ruling px-4 py-3">
        <label htmlFor={noteId} className="text-sm font-semibold">
          Note with the change (optional)
        </label>
        <textarea
          id={noteId}
          rows={2}
          maxLength={2000}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="What happened on the call?"
          className="mt-1 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy"
        />
      </div>
      <ul className="max-h-[55dvh] overflow-y-auto p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {PIPELINE_ORDER.map((status) => (
          <li key={status}>
            <button
              type="button"
              disabled={status === lead.status}
              onClick={(event) => {
                onPick(status, note.trim() || undefined);
                event.currentTarget.closest("dialog")?.close();
              }}
              className="flex min-h-12 w-full items-center gap-3 rounded-chip px-3 text-left text-base hover:bg-wash disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
            >
              <StatusLamp status={status} />
              <span className="flex-1">{STATUS_META[status].label}</span>
              {status === lead.status ? <span className="text-sm text-copy">Current</span> : null}
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
