"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DialerDockProvider, useDialerDock, type DockStore } from "@/components/dialer/dialer-dock";
import { EmailComposerProvider, useEmailComposer, type ComposerStore } from "@/components/email/email-composer";
import { LeadSlideOver } from "@/components/leads/lead-slide-over";
import { LeadPanelTour } from "@/components/tours/lead-panel-tour";
import { DOCK_KEYS } from "@/lib/dock";
import { leadAfterRemoval, sequencePlace } from "@/lib/lead-sequence";
import { CommandPalette } from "./command-palette";
import { LeadSequenceProvider, useLeadSequence } from "./lead-sequence";
import { LiveProvider } from "./live";
import { returnFocusToList } from "./return-focus";
import { ShortcutsSheet } from "./shortcuts-sheet";
import { ToastProvider } from "./toasts";

/**
 * Everything the signed-in workspace shares across pages: live updates, the
 * lead slide-over (opened from the board, the table, Today or the palette,
 * without leaving the page; its id is in the URL as ?lead=), the command
 * palette, the shortcuts sheet, toasts, the JustCall dialer dock on computers
 * (unit 2.6b, src/components/dialer/dialer-dock.tsx), the email compose panel
 * (unit 2.10, src/components/email/email-composer.tsx) and the keyboard shortcuts:
 *
 *   Ctrl/Cmd+K or /   search
 *   g then t / o / i / b   Today / Organizations / Interested leads / the board
 *   ?                 the shortcuts sheet
 *   c / e             the always-on dock (unit 2.14): call a number / write an email
 */

interface WorkspaceContextValue {
  openLead: (leadId: string) => void;
  openPalette: () => void;
  openShortcuts: () => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace needs <WorkspaceProvider>.");
  return value;
}

/**
 * Unit 3.26: opens a lead in the slide-over from anywhere. The JustCall dock and the compose panel sit
 * above the workspace's context (their providers wrap it, so a call or a draft survives moving between
 * pages), and the dock's call outcome prompt (unit 3.25) renders the outcome buttons there. Inside the workspace it is
 * `openLead`; outside it, the same address change (`?lead=`, replacing the entry when a lead is already
 * open, as `openLead` does), which the slide-over host reads.
 */
export function useOpenLead(): (leadId: string) => void {
  const workspace = useContext(WorkspaceContext);
  return useCallback(
    (leadId: string) => {
      if (workspace) {
        workspace.openLead(leadId);
        return;
      }
      const url = new URL(window.location.href);
      const replacing = url.searchParams.has("lead");
      url.searchParams.set("lead", leadId);
      if (replacing) window.history.replaceState(null, "", url);
      else window.history.pushState(null, "", url);
    },
    [workspace],
  );
}

export const GO_TO: Record<string, string> = {
  t: "/today",
  o: "/organizations",
  i: "/interested",
  b: "/organizations?view=board",
};

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

export function WorkspaceProvider({
  children,
  testDialer = false,
}: {
  children: React.ReactNode;
  /** The e2e tests' fake JustCall dialer instead of JustCall's SDK (only where the test routes are on). */
  testDialer?: boolean;
}) {
  const router = useRouter();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const pushedLead = useRef(false);
  // The dock and the compose panel live below this provider; their stores reach the shortcuts through these.
  const dockRef = useRef<DockStore | null>(null);
  const composerRef = useRef<ComposerStore | null>(null);

  const openLead = useCallback((leadId: string) => {
    const url = new URL(window.location.href);
    const replacing = url.searchParams.has("lead");
    url.searchParams.set("lead", leadId);
    // A history entry, so Back closes the slide-over. Next.js syncs
    // useSearchParams with history.pushState, but only for state it doesn't
    // recognise as its own: pass null, never window.history.state.
    if (replacing) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
    pushedLead.current = !replacing || pushedLead.current;
  }, []);

  const closeLead = useCallback(() => {
    if (pushedLead.current) {
      pushedLead.current = false;
      window.history.back();
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete("lead");
    window.history.replaceState(null, "", url);
  }, []);

  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const openShortcuts = useCallback(() => setShortcutsOpen(true), []);

  useEffect(() => {
    let pendingG: number | null = null;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTyping(event.target) || document.querySelector("dialog[open]")) return;

      if (pendingG !== null && Date.now() - pendingG < 1200) {
        pendingG = null;
        const href = GO_TO[event.key.toLowerCase()];
        if (href) {
          event.preventDefault();
          router.push(href);
        }
        return;
      }
      pendingG = null;
      if (event.key === "g") {
        pendingG = Date.now();
      } else if (event.key === "/") {
        event.preventDefault();
        setPaletteOpen(true);
      } else if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen(true);
      } else if (event.key === DOCK_KEYS.call && dockRef.current) {
        // Unit 2.14: the always-on dock (src/lib/dock.ts, DOCK_KEYS).
        event.preventDefault();
        dockRef.current.openToDial();
      } else if (event.key === DOCK_KEYS.email && composerRef.current) {
        event.preventDefault();
        composerRef.current.openNew();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [router]);

  const value = useMemo(() => ({ openLead, openPalette, openShortcuts }), [openLead, openPalette, openShortcuts]);

  return (
    <ToastProvider>
      <LiveProvider>
        {/* The JustCall dock lives here, in the shell, so a call survives moving between pages. */}
        <DialerDockProvider testDialer={testDialer}>
          {/* The email compose panel (unit 2.10) lives here too, so a draft survives moving between pages. */}
          <EmailComposerProvider>
            <WorkspaceContext.Provider value={value}>
              <DockHandles dockRef={dockRef} composerRef={composerRef} />
              {/* Run 4, R10: the list on screen, for the slide-over's Previous and Next. */}
              <LeadSequenceProvider>
                {children}
                <Suspense fallback={null}>
                  <SlideOverHost onClose={closeLead} onOpen={openLead} />
                </Suspense>
              </LeadSequenceProvider>
              {paletteOpen ? <CommandPalette onClose={() => setPaletteOpen(false)} /> : null}
              {shortcutsOpen ? <ShortcutsSheet onClose={() => setShortcutsOpen(false)} /> : null}
            </WorkspaceContext.Provider>
          </EmailComposerProvider>
        </DialerDockProvider>
      </LiveProvider>
    </ToastProvider>
  );
}

/** Hands the dock's and the compose panel's stores up to the keyboard shortcuts. Renders nothing. */
function DockHandles({
  dockRef,
  composerRef,
}: {
  dockRef: React.RefObject<DockStore | null>;
  composerRef: React.RefObject<ComposerStore | null>;
}) {
  const dock = useDialerDock();
  const composer = useEmailComposer();
  useEffect(() => {
    dockRef.current = dock;
    composerRef.current = composer;
  }, [dock, composer, dockRef, composerRef]);
  return null;
}

/**
 * Shows the slide-over for ?lead=<id>. Reads search params, so it sits in <Suspense>.
 *
 * Run 4, R10 (done rule second-walkthrough-runs.md R10): Previous and Next
 * move through the list on screen (`useLeadSequence`, its current filter,
 * search and sort) by replacing ?lead=, so Close (and Back) still returns to
 * the list as it was; the open lead's row is kept in view behind the panel.
 * When the open lead leaves the list (R10-B: an outcome took it out of the
 * filter, and the list dropped the row), the panel moves to the next lead
 * still in the list, or closes when none is left.
 */
function SlideOverHost({ onClose, onOpen }: { onClose: () => void; onOpen: (leadId: string) => void }) {
  const leadId = useSearchParams().get("lead");
  const ids = useLeadSequence();
  const place = leadId ? sequencePlace(ids, leadId) : null;
  const before = useRef<{ ids: readonly string[] | null; leadId: string | null }>({ ids: null, leadId: null });

  useEffect(() => {
    const previous = before.current;
    before.current = { ids, leadId };
    if (!leadId || !ids || !previous.ids || previous.leadId !== leadId) return;
    if (previous.ids.includes(leadId) && !ids.includes(leadId)) {
      const next = leadAfterRemoval(previous.ids, ids, leadId);
      if (next) onOpen(next);
      else onClose();
    }
  }, [ids, leadId, onOpen, onClose]);

  const inList = place !== null;
  useEffect(() => {
    // Keep the open lead's row in view behind the panel, so closing it leaves the list where the rep is.
    if (!leadId || !inList) return;
    document.querySelector(`[data-lead-row="${CSS.escape(leadId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [leadId, inList]);

  // Unit 8.7 (rep-workflow-fixes.md 7A–7C): once the panel closes (Close, Escape, Back, or nothing left in the
  // list), the focus goes back to the list at the lead it showed last, or the next row still there
  // (src/components/workspace/return-focus.ts). Only on the page the panel was open over.
  const pathname = usePathname();
  const shown = useRef<{ leadId: string; ids: readonly string[] | null; pathname: string } | null>(null);
  useEffect(() => {
    if (leadId) {
      // A lead that just left the list keeps the list as it was with it, to find the row after it.
      const left = shown.current?.leadId === leadId && ids && !ids.includes(leadId);
      shown.current = { leadId, ids: left ? shown.current!.ids : ids, pathname };
      return;
    }
    const last = shown.current;
    shown.current = null;
    if (last && last.pathname === pathname) returnFocusToList(last.leadId, last.ids);
  }, [leadId, ids, pathname]);

  return (
    <>
      {leadId ? (
        <LeadSlideOver
          key={leadId}
          leadId={leadId}
          onClose={onClose}
          place={place ? { index: place.index, total: place.total } : null}
          onPrevious={place?.previous ? () => onOpen(place.previous!) : null}
          onNext={place?.next ? () => onOpen(place.next!) : null}
        />
      ) : null}
      {/* Unit 3.35c: the panel's first-run tour, outside the panel so Previous / Next (a new panel each) keep it. */}
      <LeadPanelTour leadId={leadId} />
    </>
  );
}
