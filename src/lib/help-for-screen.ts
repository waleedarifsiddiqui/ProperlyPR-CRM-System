/**
 * Help for this page (unit 3.34, `docs/done/help-for-this-page.md`): which
 * Help pages belong to the screen the person is on. Pure: no file system, no
 * session; src/server/guide.ts feeds it the pages the signed-in person may
 * read, already in `/help` order (section, reps before admins, then `order`,
 * then title).
 *
 * A page is listed for a screen its `screens` line names (an exact match) and
 * for every deeper path under one it names (a parent match): `/organizations`
 * is listed on `/organizations/<id>`, `/settings` on `/settings/api-keys`
 * (rule 4). The pages that name the exact screen come first, then the pages
 * that name a parent screen; each run is in `/help` order, so reps pages come
 * before admins pages within it (rules 4 and 5). On `/settings/api-keys` an
 * admin gets the API keys page first, then every Settings page. Nothing else
 * is added: a screen no page names gets an empty list (rule 6).
 */

import type { GuidePageMeta } from "./guide";

export type ScreenMatch = "exact" | "parent";

/** The longest path the Help button asks about; anything longer is not a screen of the app. */
export const MAX_SCREEN_PATH = 512;

/**
 * A pathname as a screen: no query or hash, no trailing slash (except `/`).
 * Returns null for anything that isn't an absolute path inside the app.
 */
export function toScreenPath(pathname: string): string | null {
  const bare = pathname.split(/[?#]/)[0];
  if (!bare.startsWith("/") || bare.startsWith("//") || bare.length > MAX_SCREEN_PATH) return null;
  return bare.length > 1 ? bare.replace(/\/+$/, "") || "/" : bare;
}

/** How a page's `screens` line matches a screen: "exact", "parent", or null when it doesn't. */
export function matchScreen(screens: readonly string[], path: string): ScreenMatch | null {
  let match: ScreenMatch | null = null;
  for (const screen of screens) {
    const bare = toScreenPath(screen);
    if (!bare) continue;
    if (bare === path) return "exact";
    if (bare !== "/" && path.startsWith(`${bare}/`)) match = "parent";
  }
  return match;
}

/** One page in the Help panel: its meta, its markdown, and how it matched. */
export interface ScreenHelpPage extends GuidePageMeta {
  /** The markdown after the front matter, rendered in the panel exactly as on `/help`. */
  body: string;
  match: ScreenMatch;
}

/** What GET /api/help answers: the pages about one screen, for the signed-in person. */
export interface ScreenHelp {
  /** The screen asked about, e.g. `/organizations/<id>`. */
  path: string;
  /** Exact matches, then parent matches, each in `/help` order; empty when no page names the screen. */
  pages: ScreenHelpPage[];
}

/**
 * The pages for a screen: exact matches first, then parent matches, each in
 * the order `pages` came in (the caller passes them in `/help` order, and
 * only the sections the person may read).
 */
export function helpForScreen<P extends Pick<GuidePageMeta, "screens">>(
  pages: readonly P[],
  path: string,
): (P & { match: ScreenMatch })[] {
  const exact: (P & { match: ScreenMatch })[] = [];
  const parent: (P & { match: ScreenMatch })[] = [];
  for (const page of pages) {
    const match = matchScreen(page.screens, path);
    if (match === "exact") exact.push({ ...page, match });
    else if (match === "parent") parent.push({ ...page, match });
  }
  return [...exact, ...parent];
}
