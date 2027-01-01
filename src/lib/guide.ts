/**
 * The in-app Help guide (unit 3.12, `docs/done/help.md`): pure helpers for the
 * markdown pages in `docs/guide/`. Reading the folder is in
 * src/server/guide.ts; this file only parses and checks one page's text, so it
 * has no file system or request access.
 *
 * A page is a markdown file with front matter:
 *
 * ```
 * ---
 * title: After a call: log what happened
 * section: reps
 * order: 40
 * screens: /today, /organizations
 * ---
 * One short paragraph saying what the page is for (the summary on /help).
 *
 * ## Steps
 * ...
 * ## What happens next, by itself
 * ...
 * ## If something went wrong
 * ...
 * ```
 *
 * `parseGuidePage` refuses a page that breaks the rules a later unit is most
 * likely to break by accident (no raw HTML, the three blocks, links that go
 * nowhere), so a bad page fails the build instead of shipping.
 */

export const GUIDE_SECTIONS = ["reps", "admins"] as const;
export type GuideSection = (typeof GUIDE_SECTIONS)[number];

export const GUIDE_SECTION_LABEL: Record<GuideSection, string> = {
  reps: "For reps",
  admins: "For admins",
};

/** The three blocks every task page ends with, in this order (help.md reference page). */
export const GUIDE_BLOCKS = ["Steps", "What happens next, by itself", "If something went wrong"] as const;

/**
 * The app's top-level paths a page may link to or name under `screens`. A link
 * to anything else is a typo (or a screen that doesn't exist yet) and fails
 * the build.
 */
const APP_ROOTS = new Set([
  "today",
  "overview",
  "organizations",
  "interested",
  "calls",
  "sales-analytics",
  // Unit 4.5a: the leaderboard (named by the goals pages).
  "leaderboard",
  "sales-dialer",
  "sales-inbox",
  "meetings",
  "nurture",
  "review",
  "do-not-call",
  "trash",
  "forecast",
  "settings",
  // Unit 6.3: the audit log (admins only; only an admins page may link to it).
  "audit",
  "help",
]);

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface GuidePageMeta {
  section: GuideSection;
  slug: string;
  title: string;
  order: number;
  /** App paths the page is about, e.g. `/today`. */
  screens: string[];
  /** The first paragraph, as plain text. */
  summary: string;
  /** `/help/<section>/<slug>` */
  href: string;
}

export interface GuidePage extends GuidePageMeta {
  /** The markdown after the front matter. */
  body: string;
  /** The body as plain text, for search. */
  text: string;
}

export class GuidePageError extends Error {
  constructor(file: string, message: string) {
    super(`docs/guide/${file}: ${message}`);
    this.name = "GuidePageError";
  }
}

export function guideHref(section: GuideSection, slug: string): string {
  return `/help/${section}/${slug}`;
}

export function isGuideSection(value: string): value is GuideSection {
  return (GUIDE_SECTIONS as readonly string[]).includes(value);
}

export function isGuideSlug(value: string): boolean {
  return SLUG.test(value);
}

/** Sections a role may read: reps see only theirs, admins both (help.md rule 2). */
export function guideSectionsFor(role: "admin" | "rep"): readonly GuideSection[] {
  return role === "admin" ? GUIDE_SECTIONS : ["reps"];
}

/**
 * Parses one page. `file` is the path inside `docs/guide/`, e.g.
 * `reps/log-a-call.md`; its folder must match the `section` front matter.
 */
export function parseGuidePage(file: string, source: string): GuidePage {
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new GuidePageError(file, "the page must start with front matter between two --- lines.");
  const [, head, rawBody] = match;
  const body = rawBody.replace(/\r\n/g, "\n").trim();

  const fields = new Map<string, string>();
  for (const line of head.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = line.indexOf(":");
    if (at <= 0) throw new GuidePageError(file, `front matter line "${line}" is not "key: value".`);
    const key = line.slice(0, at).trim();
    if (fields.has(key)) throw new GuidePageError(file, `front matter has "${key}" twice.`);
    fields.set(key, line.slice(at + 1).trim());
  }
  for (const key of fields.keys()) {
    if (!["title", "section", "order", "screens"].includes(key)) {
      throw new GuidePageError(file, `unknown front matter "${key}" (allowed: title, section, order, screens).`);
    }
  }

  const title = unquote(fields.get("title") ?? "");
  if (!title) throw new GuidePageError(file, "front matter needs a title.");

  const section = fields.get("section") ?? "";
  if (!isGuideSection(section)) throw new GuidePageError(file, `section must be "reps" or "admins", not "${section}".`);

  const parts = file.split("/");
  if (parts.length !== 2 || parts[0] !== section || !parts[1].endsWith(".md")) {
    throw new GuidePageError(file, `a "${section}" page belongs in docs/guide/${section}/<slug>.md.`);
  }
  const slug = parts[1].slice(0, -3);
  if (!isGuideSlug(slug)) throw new GuidePageError(file, "the file name must be lowercase words joined by hyphens.");

  const order = Number(fields.get("order"));
  if (!Number.isInteger(order) || order < 0) throw new GuidePageError(file, "order must be a whole number.");

  const screens = (fields.get("screens") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (screens.length === 0) throw new GuidePageError(file, "screens must name at least one app path, e.g. /today.");
  for (const screen of screens) {
    if (!isAppPath(screen)) throw new GuidePageError(file, `screens: "${screen}" is not a screen of the app.`);
  }

  if (/<\/?[A-Za-z!?][^>]*>/.test(stripCode(body))) {
    throw new GuidePageError(file, "raw HTML (or an <autolink>) is not allowed; write plain markdown.");
  }
  if (/^#\s/m.test(body)) throw new GuidePageError(file, "don't use a # heading; the title comes from front matter.");
  // Reference-style links ([text][ref] with "[ref]: url" below) would bypass checkGuideLinks, which reads inline links.
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(stripCode(body))) {
    throw new GuidePageError(file, "write links inline, [text](url); reference-style link definitions aren't allowed.");
  }

  const headings = [...body.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1]);
  const blocks = headings.filter((h) => (GUIDE_BLOCKS as readonly string[]).includes(h));
  if (blocks.join("|") !== GUIDE_BLOCKS.join("|") || headings.slice(-3).join("|") !== GUIDE_BLOCKS.join("|")) {
    throw new GuidePageError(
      file,
      `the page must end with the three blocks, once each and in this order: ${GUIDE_BLOCKS.map((b) => `"## ${b}"`).join(", ")}.`,
    );
  }

  const summary = toPlainText(firstParagraph(body));
  if (!summary) throw new GuidePageError(file, "start the page with a short paragraph saying what it is for.");

  return {
    section,
    slug,
    title,
    order,
    screens,
    summary,
    href: guideHref(section, slug),
    body,
    text: toPlainText(body),
  };
}

/**
 * Checks every page's links once all pages are parsed: a link to another page
 * must reach one that exists, and a page for reps may not link to a page for
 * admins (a rep would land on "not found"). App links must start with a
 * screen of the app.
 */
export function checkGuideLinks(pages: readonly GuidePage[]): void {
  const known = new Set(pages.map((p) => p.href));
  for (const page of pages) {
    const file = `${page.section}/${page.slug}.md`;
    for (const target of linkTargets(page.body)) {
      const resolved = resolveGuideLink(target, page.section);
      if (resolved === null) {
        throw new GuidePageError(file, `link "${target}" is neither an app screen (/today) nor another guide page.`);
      }
      if (resolved.startsWith("http") || resolved.startsWith("mailto:")) continue;
      if (resolved.startsWith("/help/")) {
        const path = resolved.split(/[?#]/)[0];
        if (!known.has(path)) throw new GuidePageError(file, `link "${target}" goes to a guide page that doesn't exist.`);
        if (page.section === "reps" && path.startsWith("/help/admins/")) {
          throw new GuidePageError(file, `link "${target}": a page for reps can't link to a page for admins.`);
        }
      }
    }
  }
}

/**
 * Where a link in a page goes: app paths stay as they are (`/today`), other
 * pages can be linked as `/help/reps/slug`, `slug.md` or `../admins/slug.md`
 * (so the links also work when reading the files on GitHub). `null` for
 * anything else. External `https:` and `mailto:` links pass through.
 */
export function resolveGuideLink(href: string, from: GuideSection): string | null {
  if (/^https:\/\//.test(href) || /^mailto:/.test(href)) return href;
  if (href.startsWith("#")) return href;
  if (href.startsWith("/")) return isAppPath(href) ? href : null;
  const md = /^(?:\.\/)?(?:\.\.\/(reps|admins)\/)?([a-z0-9-]+)\.md(#[\w-]*)?$/.exec(href);
  if (md) {
    const section = (md[1] as GuideSection | undefined) ?? from;
    return `${guideHref(section, md[2])}${md[3] ?? ""}`;
  }
  return null;
}

function isAppPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  const root = path.slice(1).split(/[/?#]/)[0];
  return APP_ROOTS.has(root);
}

function linkTargets(body: string): string[] {
  return [...stripCode(body).matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]);
}

function stripCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

function unquote(value: string): string {
  const m = /^(["'])(.*)\1$/.exec(value);
  return m ? m[2] : value;
}

function firstParagraph(body: string): string {
  const lines: string[] = [];
  for (const line of body.split("\n")) {
    if (!line.trim()) {
      if (lines.length) break;
      continue;
    }
    if (/^(#{1,6}\s|[-*+]\s|\d+\.\s|>|\|)/.test(line.trim())) {
      if (lines.length) break;
      // The summary is the first plain paragraph; a page that opens with a list has none.
      return "";
    }
    lines.push(line.trim());
  }
  return lines.join(" ");
}

/** Markdown to searchable plain text: no markup, links reduced to their words. */
export function toPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, " ")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

export interface GuideSearchEntry {
  section: GuideSection;
  href: string;
  title: string;
  summary: string;
  text: string;
}

export interface GuideSearchHit {
  entry: GuideSearchEntry;
  /** A short piece of the page around the first match, or the summary. */
  snippet: string;
  /** Where in `snippet` the first matched word is, for highlighting; null when none. */
  mark: { start: number; end: number } | null;
}

/**
 * Filters the pages a person can see by a query typed in the search box:
 * case-insensitive, every word must appear in the title, summary or body.
 * Title matches come first. An empty query returns nothing (the page list
 * shows instead).
 */
export function searchGuide(entries: readonly GuideSearchEntry[], query: string): GuideSearchHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hits: { hit: GuideSearchHit; rank: number; index: number }[] = [];
  entries.forEach((entry, index) => {
    const title = entry.title.toLowerCase();
    const haystack = `${title}\n${entry.summary.toLowerCase()}\n${entry.text.toLowerCase()}`;
    if (!words.every((w) => haystack.includes(w))) return;
    const rank = words.filter((w) => title.includes(w)).length;
    hits.push({ hit: { entry, ...snippetFor(entry, words) }, rank, index });
  });
  return hits.sort((a, b) => b.rank - a.rank || a.index - b.index).map((h) => h.hit);
}

const SNIPPET_BEFORE = 50;
const SNIPPET_LENGTH = 160;

function snippetFor(entry: GuideSearchEntry, words: string[]): Pick<GuideSearchHit, "snippet" | "mark"> {
  const lower = entry.text.toLowerCase();
  let at = -1;
  let word = "";
  for (const w of words) {
    const i = lower.indexOf(w);
    if (i !== -1 && (at === -1 || i < at)) {
      at = i;
      word = w;
    }
  }
  if (at === -1) return { snippet: entry.summary, mark: null };
  let start = Math.max(0, at - SNIPPET_BEFORE);
  if (start > 0) {
    const space = entry.text.indexOf(" ", start);
    if (space !== -1 && space < at) start = space + 1;
  }
  let end = Math.min(entry.text.length, start + SNIPPET_LENGTH);
  if (end < entry.text.length) {
    const space = entry.text.lastIndexOf(" ", end);
    if (space > at + word.length) end = space;
  }
  const prefix = start > 0 ? "… " : "";
  const suffix = end < entry.text.length ? " …" : "";
  const snippet = `${prefix}${entry.text.slice(start, end)}${suffix}`;
  const markStart = prefix.length + (at - start);
  return { snippet, mark: { start: markStart, end: markStart + word.length } };
}
