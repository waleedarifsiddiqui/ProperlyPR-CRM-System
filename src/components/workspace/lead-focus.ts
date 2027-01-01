"use client";

import { useEffect, type RefObject } from "react";

/**
 * Unit 3.26 (done rules sales-small-fixes.md 1 and 3): open a lead in the
 * slide-over at a given part of it. The bell's "They answered → log outcome"
 * asks for the outcome buttons (pinned at the top of the panel), and the
 * toast's "Open step" for the Follow-up panel. The caller opens the lead
 * (`useWorkspace().openLead`) and calls `requestLeadFocus`; the slide-over's
 * record, once it shows that lead, scrolls the part into view and focuses it
 * (`useLeadFocusTarget`). The request is one-shot: the first matching part
 * takes it. If the panel already shows the lead, it moves at once.
 */

export type LeadFocusTarget = "outcomes" | "follow-up";

/** A request the panel hasn't taken within this long (the lead didn't load) is dropped. */
const REQUEST_MS = 15_000;

let pending: { leadId: string; target: LeadFocusTarget; at: number } | null = null;
const listeners = new Set<() => void>();

const requestWatchers = new Set<() => void>();

export function requestLeadFocus(leadId: string, target: LeadFocusTarget): void {
  pending = { leadId, target, at: Date.now() };
  for (const watcher of [...requestWatchers]) watcher();
  for (const listener of [...listeners]) listener();
}

/**
 * Called whenever a lead is about to open at a part of it: the bell's panel
 * closes, so a toast's "Open step" pressed over it doesn't leave the panel on
 * top of the slide-over.
 */
export function useOnLeadFocusRequest(callback: () => void): void {
  useEffect(() => {
    requestWatchers.add(callback);
    return () => {
      requestWatchers.delete(callback);
    };
  }, [callback]);
}

/**
 * In the slide-over's record: when a request for this lead and target is
 * pending (now, or later while mounted), bring `ref` into view and focus it
 * (for the outcome buttons, the first button; give the element tabIndex -1).
 */
export function useLeadFocusTarget(leadId: string, target: LeadFocusTarget, ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const check = () => {
      const element = ref.current;
      if (pending && Date.now() - pending.at > REQUEST_MS) pending = null;
      if (!element || !pending || pending.leadId !== leadId || pending.target !== target) return;
      pending = null;
      // The slide-over keeps the lead's header pinned at the top of its scroll area: land below it.
      const container = element.closest<HTMLElement>("[data-slide-over-scroll]");
      const pinned = container?.querySelector<HTMLElement>("[data-lead-pinned]");
      if (container && pinned && !pinned.contains(element)) {
        const top = element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - pinned.offsetHeight - 8;
        container.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      } else {
        element.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
      // The outcome buttons: the first one. The Follow-up panel: the panel itself (it has tabIndex -1).
      const focusable = (target === "outcomes" ? element.querySelector<HTMLElement>("button:not([disabled])") : null) ?? element;
      focusable.focus({ preventScroll: true });
    };
    check();
    listeners.add(check);
    return () => {
      listeners.delete(check);
    };
  }, [leadId, target, ref]);
}
