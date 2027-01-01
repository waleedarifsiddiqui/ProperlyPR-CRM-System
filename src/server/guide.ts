import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { cacheLife } from "next/cache";
import {
  checkGuideLinks,
  GUIDE_SECTIONS,
  guideSectionsFor,
  isGuideSection,
  parseGuidePage,
  type GuidePage,
  type GuidePageMeta,
  type GuideSearchEntry,
  type GuideSection,
} from "@/lib/guide";
import { helpForScreen, type ScreenHelp } from "@/lib/help-for-screen";
import { requireUser } from "./auth";

/**
 * The Help guide (unit 3.12, `docs/done/help.md`). The pages are the markdown
 * files in `docs/guide/reps/` and `docs/guide/admins/`, read from the repo
 * folder on the server, so the guide ships with the version of the app it
 * describes (rule 1). Nothing here runs in the browser.
 *
 * `loadGuide` is cached for the life of the server (`use cache`, `max`): the
 * files only change with a deploy. The build reads them too (the page route's
 * `generateStaticParams`), so a page with bad front matter, raw HTML, a
 * missing block or a broken link fails `next build` (src/lib/guide.ts).
 * In `next dev`, restart the server to see an edited page.
 *
 * Who sees what (rule 2) is decided here, on the server, from the signed-in
 * user's role: `listGuideFor` and `getGuidePageFor` only ever return pages of
 * the sections the role may read, and the search index sent to the browser is
 * built from that list. A rep asking for an admin page gets `null`, exactly as
 * for a page that doesn't exist, and the route answers with the app's
 * not-found.
 */

const GUIDE_DIR = path.join(process.cwd(), "docs", "guide");

export async function loadGuide(): Promise<GuidePage[]> {
  "use cache";
  cacheLife("max");
  const pages: GuidePage[] = [];
  for (const section of GUIDE_SECTIONS) {
    const dir = path.join(GUIDE_DIR, section);
    const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
    for (const file of files) {
      const source = await readFile(path.join(dir, file), "utf8");
      pages.push(parseGuidePage(`${section}/${file}`, source));
    }
  }
  checkGuideLinks(pages);
  return pages.sort(
    (a, b) =>
      GUIDE_SECTIONS.indexOf(a.section) - GUIDE_SECTIONS.indexOf(b.section) ||
      a.order - b.order ||
      a.title.localeCompare(b.title),
  );
}

/** Every page's route params, for the build. */
export async function guideRouteParams(): Promise<{ section: string; slug: string }[]> {
  return (await loadGuide()).map((p) => ({ section: p.section, slug: p.slug }));
}

export interface GuideListing {
  sections: { section: GuideSection; pages: GuidePageMeta[] }[];
  /** The search index: only the pages this person may read. */
  index: GuideSearchEntry[];
}

/** The pages the signed-in person may read, by section, with their search index. */
export async function listGuideFor(): Promise<GuideListing> {
  const user = await requireUser();
  const allowed = guideSectionsFor(user.role);
  const pages = (await loadGuide()).filter((p) => allowed.includes(p.section));
  return {
    sections: allowed.map((section) => ({
      section,
      pages: pages.filter((p) => p.section === section).map(toMeta),
    })),
    index: pages.map((p) => ({ section: p.section, href: p.href, title: p.title, summary: p.summary, text: p.text })),
  };
}

/** One page, or null when it doesn't exist or the signed-in person may not read it. */
export async function getGuidePageFor(section: string, slug: string): Promise<GuidePage | null> {
  const user = await requireUser();
  if (!isGuideSection(section) || !guideSectionsFor(user.role).includes(section)) return null;
  return (await loadGuide()).find((p) => p.section === section && p.slug === slug) ?? null;
}

/**
 * Unit 3.34 (help-for-this-page.md rules 4-6): the Help pages about one
 * screen, for the top bar's Help panel. The same role filter as
 * `listGuideFor`, on the server: a rep's answer never holds an admins page.
 * The pages and their order come only from the guide files (`screens` lines
 * and `/help` order, src/lib/help-for-screen.ts).
 */
export async function getHelpForScreen(screen: string): Promise<ScreenHelp> {
  const user = await requireUser();
  const allowed = guideSectionsFor(user.role);
  const pages = (await loadGuide()).filter((p) => allowed.includes(p.section));
  const matched = helpForScreen(pages, screen).map((p) => ({ ...toMeta(p), body: p.body, match: p.match }));
  return { path: screen, pages: matched };
}

function toMeta(page: GuidePage): GuidePageMeta {
  const { section, slug, title, order, screens, summary, href } = page;
  return { section, slug, title, order, screens, summary, href };
}
