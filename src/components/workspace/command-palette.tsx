"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { LeadSummary, TeamMember } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import type { LeadStatus } from "@/lib/status-values";
import { StatusLamp } from "@/components/leads/status";
import { SECTIONS } from "@/components/shell/sections";
import { Modal } from "./modal";
import { readRecent, rememberRecent, type RecentItem } from "./recent";
import { useWorkspace } from "./workspace-provider";

/**
 * Ctrl/Cmd+K (or / , or the Search button): jump to an organization, a lead,
 * a teammate's leads or a section. Arrow keys move, Enter opens, Escape
 * closes. With nothing typed it shows recent items.
 */

interface Item {
  key: string;
  group: "Recent" | "Organizations" | "People" | "Sections";
  label: string;
  detail?: string;
  status?: LeadStatus;
  run: () => void;
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { openLead } = useWorkspace();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ q: string; leads: LeadSummary[]; people: TeamMember[] } | null>(null);
  const [active, setActive] = useState(0);
  const [recent] = useState<RecentItem[]>(() => (typeof window === "undefined" ? [] : readRecent()));
  const dialogRef = useRef<HTMLDivElement>(null);
  const term = query.trim();

  useEffect(() => {
    if (term.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) return;
        const body = (await response.json()) as { leads: LeadSummary[]; people: TeamMember[] };
        setResults({ q: term, ...body });
      } catch {
        // Aborted by the next keystroke, or offline: keep the last results.
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term]);

  const close = () => dialogRef.current?.closest("dialog")?.close();

  const items = useMemo<Item[]>(() => {
    const goSection = (s: (typeof SECTIONS)[number]) => () => {
      rememberRecent({ kind: "section", id: s.slug, label: s.label, href: s.href });
      close();
      router.push(s.href);
    };
    const goLead = (id: string, label: string) => () => {
      rememberRecent({ kind: "lead", id, label });
      close();
      openLead(id);
    };
    const lower = term.toLowerCase();
    if (!term) {
      const recentItems: Item[] = recent.map((r) => ({
        key: `recent-${r.kind}-${r.id}`,
        group: "Recent",
        label: r.label,
        detail: r.kind === "section" ? "Section" : "Lead",
        run:
          r.kind === "section"
            ? () => {
                close();
                router.push(r.href ?? "/today");
              }
            : goLead(r.id, r.label),
      }));
      const sections: Item[] = SECTIONS.map((s) => ({
        key: `section-${s.slug}`,
        group: "Sections",
        label: s.label,
        run: goSection(s),
      }));
      return [...recentItems, ...sections];
    }
    const sections: Item[] = SECTIONS.filter((s) => s.label.toLowerCase().includes(lower)).map((s) => ({
      key: `section-${s.slug}`,
      group: "Sections",
      label: s.label,
      run: goSection(s),
    }));
    const fresh = results && results.q === term ? results : null;
    const leads: Item[] = (fresh?.leads ?? []).map((l) => ({
      key: `lead-${l.id}`,
      group: "Organizations",
      label: l.organizationName,
      // Like the table and the board, a do-not-call lead shows the mark, not its number.
      detail:
        [l.personName, l.doNotCall ? "Do not call" : l.phone ? formatPhone(l.phone) : null]
          .filter(Boolean)
          .join(", ") || undefined,
      status: l.status,
      run: goLead(l.id, l.organizationName),
    }));
    const people: Item[] = (fresh?.people ?? []).map((p) => ({
      key: `person-${p.id}`,
      group: "People",
      label: p.name,
      // listTeam returns approved people only: the ones leads can be given to.
      detail: `${p.role === "admin" ? "Admin" : "Rep"}: show their leads`,
      run: () => {
        close();
        router.push(`/organizations?rep=${p.id}`);
      },
    }));
    return [...leads, ...people, ...sections];
  }, [term, results, recent, router, openLead]);

  const activeIndex = Math.min(active, Math.max(0, items.length - 1));
  const searching = term.length >= 2 && (!results || results.q !== term);

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => (items.length ? (Math.min(i, items.length - 1) + 1) % items.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => (items.length ? (Math.min(i, items.length - 1) - 1 + items.length) % items.length : 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      items[activeIndex]?.run();
    }
  }

  useEffect(() => {
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listId]);

  let lastGroup: Item["group"] | null = null;

  return (
    <Modal
      label="Search"
      onClose={onClose}
      initialFocus="input"
      className="m-0 mx-auto mt-0 h-dvh max-h-dvh w-full max-w-none bg-sheet p-0 text-carbon sm:mt-[12vh] sm:h-auto sm:max-h-[70vh] sm:w-[36rem] sm:rounded-panel sm:shadow-[0_24px_60px_rgb(18_21_49/0.35)]"
    >
      <div ref={dialogRef} className="flex h-full max-h-[inherit] flex-col">
        <div className="flex items-center gap-2 border-b border-ruling px-3">
          <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0 text-copy" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="8.5" cy="8.5" r="5.5" />
            <path d="M13 13l4 4" />
          </svg>
          <input
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={items.length ? `${listId}-${activeIndex}` : undefined}
            aria-label="Search organizations, people and sections"
            placeholder="Search organizations, people and sections"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            className="min-h-14 min-w-0 flex-1 bg-transparent text-base placeholder:text-copy focus-visible:outline-none"
          />
          <button
            type="button"
            onClick={close}
            className="min-h-11 shrink-0 rounded-chip px-3 text-sm font-semibold text-copy hover:bg-wash sm:hidden"
          >
            Close
          </button>
        </div>
        <ul id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-2">
          {items.map((item, index) => {
            const header = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <li key={item.key} role="presentation">
                {header ? (
                  <p role="presentation" className="px-4 pt-3 pb-1 text-xs font-semibold text-copy">
                    {header}
                  </p>
                ) : null}
                <div
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  onMouseMove={() => setActive(index)}
                  onClick={() => item.run()}
                  className={[
                    "mx-2 flex min-h-11 cursor-pointer items-center gap-3 rounded-chip px-3 py-2",
                    index === activeIndex ? "bg-wash" : "",
                  ].join(" ")}
                >
                  {item.status ? <StatusLamp status={item.status} /> : null}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold">{item.label}</span>
                    {item.detail ? <span className="block truncate text-sm text-copy">{item.detail}</span> : null}
                  </span>
                </div>
              </li>
            );
          })}
          {items.length === 0 && !searching ? (
            <li className="px-4 py-6 text-sm text-copy">
              Nothing matches &ldquo;{term}&rdquo;. Try an organization name, a person or a phone number.
            </li>
          ) : null}
          {searching ? (
            <li className="px-4 py-3 text-sm text-copy" aria-live="polite">
              Searching
            </li>
          ) : null}
        </ul>
        <p className="hidden border-t border-ruling px-4 py-2 text-xs text-copy sm:block">
          Arrow keys to move, Enter to open, Esc to close.
        </p>
      </div>
    </Modal>
  );
}
