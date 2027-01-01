import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { cacheLife } from "next/cache";
import { checkTourCatalog } from "@/lib/tours";
import { TOURS } from "@/tours";
import { loadGuide } from "./guide";

/**
 * Unit 3.35 (first-run-tours.md rule 8): the build checks every tour, as it
 * checks the Help pages. `ToursCheck` (src/components/tours/tours-check.tsx)
 * is in the app layout's static shell, so `next build` calls this while
 * prerendering, and a screen without a tour, a step naming an anchor no
 * element carries, a missing Help page or a new Settings sub-page without a
 * tour fails the build with the list of problems. `next dev` runs it too.
 *
 * The anchors are read from the source: every `data-tour="<name>"` in
 * `src/`. The source folder is only read while building or in development;
 * a production server may not have it, and by then the build has passed.
 * Cached for the life of the server (`max`), like the guide.
 */

const SRC_DIR = path.join(process.cwd(), "src");
const SETTINGS_DIR = path.join(SRC_DIR, "app", "(app)", "settings");
const ANCHOR_ATTRIBUTE = /data-tour="([^"]*)"/g;

export async function checkToursAtBuild(): Promise<number> {
  "use cache";
  cacheLife("max");
  const readSource = process.env.NEXT_PHASE === "phase-production-build" || process.env.NODE_ENV === "development";
  const [anchors, settingsSubPages, guide] = await Promise.all([
    readSource ? findAnchors(SRC_DIR) : Promise.resolve(null),
    readSource ? findSettingsSubPages() : Promise.resolve(null),
    loadGuide(),
  ]);
  const problems = checkTourCatalog(TOURS, {
    anchors,
    settingsSubPages,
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

async function findSettingsSubPages(): Promise<string[]> {
  const folders: string[] = [];
  for (const entry of await readdir(SETTINGS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const page = await stat(path.join(SETTINGS_DIR, entry.name, "page.tsx")).catch(() => null);
    if (page?.isFile()) folders.push(entry.name);
  }
  return folders.sort();
}
