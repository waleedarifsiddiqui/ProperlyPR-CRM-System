/**
 * Unit 8.7 (docs/done/rep-workflow-fixes.md section 7, 7A–7C): when the lead
 * slide-over closes over a list, the keyboard focus goes back to the list, at
 * the row of the lead the panel showed last, so the rep carries on from there.
 *
 * The browser's own dialog focus return can't do this: the panel is removed
 * from the page when it closes (Back, Close after a reload, Previous and
 * Next, which open a new panel), and it would return to the row first
 * opened, or to a row that has left the list. So the slide-over host calls
 * this once the panel is gone:
 *
 *  - the lead's row is on screen: focus its open button (`data-lead-open`)
 *    and keep the row in view;
 *  - the lead has left the list (an outcome took it out of the filter, or it
 *    went to Trash): the next row of the list as it was while the panel was
 *    open that is still on screen, else the nearest one before it;
 *  - nothing is left: the list's empty state (`data-lead-list-empty`).
 *
 * A lead that isn't on the list (opened from search, the bell or a link to a
 * lead elsewhere) leaves the focus where the browser put it. A lead whose row
 * is on the page gets its row, however it was opened.
 * Lists opt in by marking the row's open button with `data-lead-open`; rows
 * already carry `data-lead-row` (src/components/workspace/lead-sequence.tsx).
 */

import { leadAfterRemoval } from "@/lib/lead-sequence";

function openButton(leadId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-lead-row="${CSS.escape(leadId)}"] [data-lead-open]`);
}

function focusRow(button: HTMLElement): void {
  button.closest("[data-lead-row]")?.scrollIntoView({ block: "nearest" });
  button.focus({ preventScroll: true });
}

/**
 * Puts the focus back on the list after the panel showing `leadId` closed.
 * `idsWhileOpen`: the list's lead ids (in order) while the panel was open, or
 * null when no list was registered. Answers what it focused, for tests.
 */
export function returnFocusToList(leadId: string, idsWhileOpen: readonly string[] | null): "row" | "neighbour" | "empty" | null {
  const own = openButton(leadId);
  if (own) {
    focusRow(own);
    return "row";
  }
  if (!idsWhileOpen || !idsWhileOpen.includes(leadId)) return null;
  // The same rule as the panel's own move when its lead leaves the list (src/lib/lead-sequence.ts).
  const onScreen = idsWhileOpen.filter((id) => id !== leadId && openButton(id) !== null);
  const neighbour = leadAfterRemoval(idsWhileOpen, onScreen, leadId);
  if (neighbour) {
    focusRow(openButton(neighbour)!);
    return "neighbour";
  }
  const empty = document.querySelector<HTMLElement>("[data-lead-list-empty]");
  if (empty) {
    empty.focus();
    return "empty";
  }
  return null;
}
