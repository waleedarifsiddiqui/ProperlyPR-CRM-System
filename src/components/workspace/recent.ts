"use client";

import { useEffect } from "react";

/**
 * Recently opened items for the command palette, kept in this browser's
 * localStorage. They are only shortcuts (a name and an id; opening one still
 * goes through the server's access check), but they belong to the person who
 * opened them: the list is stored with its owner's user id and is ignored and
 * replaced when someone else signs in on the same browser.
 */
export interface RecentItem {
  kind: "lead" | "section";
  id: string;
  label: string;
  /** Section path, for sections. */
  href?: string;
}

interface Stored {
  owner: string;
  items: RecentItem[];
}

const KEY = "ppcrm:recent";
const MAX = 6;

/** The signed-in user's id, set by <RecentOwner />. Nothing is read or kept until it is known. */
let owner: string | null = null;

function readStored(): Stored | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as Partial<Stored> | null;
    if (!parsed || typeof parsed.owner !== "string" || !Array.isArray(parsed.items)) return null;
    return { owner: parsed.owner, items: parsed.items };
  } catch {
    return null;
  }
}

export function readRecent(): RecentItem[] {
  if (!owner) return [];
  const stored = readStored();
  return stored && stored.owner === owner ? stored.items.slice(0, MAX) : [];
}

export function rememberRecent(item: RecentItem): void {
  if (!owner) return;
  try {
    const list = readRecent().filter((r) => !(r.kind === item.kind && r.id === item.id));
    const next: Stored = { owner, items: [item, ...list].slice(0, MAX) };
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: recent items are a convenience only.
  }
}

/** Marks whose recent items this browser keeps; another person's list is dropped. */
export function RecentOwner({ userId }: { userId: string }) {
  useEffect(() => {
    owner = userId;
    const stored = readStored();
    if (window.localStorage.getItem(KEY) !== null && (!stored || stored.owner !== userId)) {
      try {
        window.localStorage.removeItem(KEY);
      } catch {
        // Blocked storage: readRecent already ignores another owner's list.
      }
    }
  }, [userId]);
  return null;
}
