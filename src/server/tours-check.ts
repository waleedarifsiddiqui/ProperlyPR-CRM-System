import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { cacheLife } from "next/cache";
import { checkTourCatalog, SUB_SCREEN_TOURS } from "@/lib/tours";
import { TOURS } from "@/tours";
import { loadGuide } from "./guide";

/**
 * Unit 3.35 (first-run-tours.md rule 8): the build checks every tour, as it
 * checks the Help pages. `ToursCheck` (src/components/tours/tours-check.tsx)
 * is in the app layout's static shell, so `next build` calls this while
 * prerendering, and a screen without a tour, a step naming an anchor no
 * element carries, a missing Help page, a new Settings sub-page without a
 * tour, or a sub-screen tour (Import, Add organization; unit 3.35d) whose
 * page is gone fails the build with the list of problems. `next dev` runs
 * it too.
 *
 * The anchors are read from the source: every `data-tour="<name>"` in
 * `src/`; the lead panel's tour (unit 3.35c) looks only inside the panel, so
 * its anchors must be in the panel's own file (`LEAD_PANEL_FILE`).
 * The source folder is only read while building or in development;
 * a production server may not have it, and by then the build has passed.
 * Cached for the life of the server (`max`), like the guide.
 */

const SRC_DIR = path.join(process.cwd(), "src");
const APP_DIR = path.join(SRC_DIR, "app", "(app)");
const SETTINGS_DIR = path.join(APP_DIR, "settings");
/** Unit 3.35c: the lead panel. Its tour looks only inside the panel, so its anchors are checked against this file. */
const LEAD_PANEL_FILE = path.join(SRC_DIR, "components", "leads", "lead-slide-over.tsx");
const ANCHOR_ATTRIBUTE = /data-tour="([^"]*)"/g;

export async function checkToursAtBuild(): Promise<number> {
  "use cache";
  cacheLife("max");
  const readSource = process.env.NEXT_PHASE === "phase-production-build" || process.env.NODE_ENV === "development";
  const [anchors, panelAnchors, settingsSubPages, subScreenPages, guide] = await Promise.all([
    readSource ? findAnchors(SRC_DIR) : Promise.resolve(null),
    readSource ? anchorsIn(LEAD_PANEL_FILE) : Promise.resolve(null),
    readSource ? findSettingsSubPages() : Promise.resolve(null),
    readSource ? findSubScreenPages() : Promise.resolve(null),
    loadGuide(),
  ]);
  const problems = checkTourCatalog(TOURS, {
    anchors,
    panelAnchors,
    settingsSubPages,
    subScreenPages,
    helpPages: new Map(guide.map((p) => [p.href, p.section])),
  });
  if (problems.length) {
    throw new Error(`First-run tours (src/tours/) failed the check:\n- ${problems.join("\n- ")}`);
  }
  return Object.keys(TOURS).length;
}

async function findAnchors(dir: string, found = new Set<string>()): Promise<Set<string>> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await findAnchors(full, found);
    else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) {
      const text = await readFile(full, "utf8");
      for (const match of text.matchAll(ANCHOR_ATTRIBUTE)) found.add(match[1]);
    }
  }
  return found;
}

async function anchorsIn(file: string): Promise<Set<string>> {
  const text = await readFile(file, "utf8");
  return new Set(Array.from(text.matchAll(ANCHOR_ATTRIBUTE), (match) => match[1]));
}

async function findSettingsSubPages(): Promise<string[]> {
  const folders: string[] = [];
  for (const entry of await readdir(SETTINGS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const page = await stat(path.join(SETTINGS_DIR, entry.name, "page.tsx")).catch(() => null);
    if (page?.isFile()) folders.push(entry.name);
  }
  return folders.sort();
}

/** Unit 3.35d: the sub-screens with a tour of their own (Import, Add organization) whose page is on disk. */
async function findSubScreenPages(): Promise<string[]> {
  const found: string[] = [];
  for (const screen of SUB_SCREEN_TOURS) {
    const page = await stat(path.join(APP_DIR, ...screen.split("/"), "page.tsx")).catch(() => null);
    if (page?.isFile()) found.push(screen);
  }
  return found;
}
