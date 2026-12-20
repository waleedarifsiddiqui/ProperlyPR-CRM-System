"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DialerDockProvider } from "@/components/dialer/dialer-dock";
import { EmailComposerProvider } from "@/components/email/email-composer";
import { LeadSlideOver } from "@/components/leads/lead-slide-over";
import { CommandPalette } from "./command-palette";
import { LiveProvider } from "./live";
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
              {children}
              <Suspense fallback={null}>
                <SlideOverHost onClose={closeLead} />
              </Suspense>
              {paletteOpen ? <CommandPalette onClose={() => setPaletteOpen(false)} /> : null}
              {shortcutsOpen ? <ShortcutsSheet onClose={() => setShortcutsOpen(false)} /> : null}
            </WorkspaceContext.Provider>
          </EmailComposerProvider>
        </DialerDockProvider>
      </LiveProvider>
    </ToastProvider>
  );
}

/** Shows the slide-over for ?lead=<id>. Reads search params, so it sits in <Suspense>. */
function SlideOverHost({ onClose }: { onClose: () => void }) {
  const leadId = useSearchParams().get("lead");
  if (!leadId) return null;
  return <LeadSlideOver key={leadId} leadId={leadId} onClose={onClose} />;
}
