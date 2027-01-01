import { ADMIN_SECTIONS, SECTIONS, type SectionSlug } from "@/components/shell/sections";
import { screenName } from "@/components/help/screen-name";

/**
 * First-run tours (unit 3.35, `docs/done/first-run-tours.md`). Pure and safe
 * in the browser: the screens that have a tour, how a path maps to one, the
 * shape of a tour, which steps a role sees, and the checks every tour must
 * pass. The tour text is in `src/tours/` (rule 8); the person's state is on
 * their `users` row (src/server/tours.ts, rule 4); the build runs
 * `checkTourCatalog` over every tour with the anchors found in the code and
 * the Help pages in `docs/guide/` (src/server/tours-check.ts), so a screen
 * can't ship without a tour, and a step can't name an anchor that isn't on
 * any screen.
 *
 * A step points at a part of the screen by name: the element that carries
 * `data-tour="<name>"` (the first one that is visible when there are two,
 * as with the phone and desktop headers). A step whose part isn't on the
 * screen right now (an empty list, a card only admins see) still shows,
 * attached to the page, so a tour never breaks.
 */

/**
 * The Settings sub-pages (`src/app/(app)/settings/<slug>/page.tsx`), and
 * whether only admins can open them. The build checks this list against the
 * folders on disk, so a new sub-page can't ship without a tour.
 */
export const SETTINGS_SUB_PAGES = {
  "api-keys": { adminOnly: true },
  "calls-and-emails": { adminOnly: false },
  instantly: { adminOnly: true },
  justcall: { adminOnly: true },
  n8n: { adminOnly: true },
  "outreach-removals": { adminOnly: true },
  users: { adminOnly: true },
  webhooks: { adminOnly: true },
} as const satisfies Record<string, { adminOnly: boolean }>;

export type SettingsSubPage = keyof typeof SETTINGS_SUB_PAGES;

// ---- Unit 3.35d (first-run-tours.md rule 12): Import, Add organization, and the drill-downs ----

/**
 * Screens below a sidebar section that have a tour of their own: the CSV
 * import (`/organizations/import`) and Add organization
 * (`/organizations/new`). Each key is also the seen-state key, and the build
 * checks each one's `page.tsx` is on disk (src/server/tours-check.ts).
 */
export const SUB_SCREEN_TOURS = ["organizations/import", "organizations/new"] as const;

export type SubScreenTour = (typeof SUB_SCREEN_TOURS)[number];

export function isSubScreenTour(value: unknown): value is SubScreenTour {
  return typeof value === "string" && (SUB_SCREEN_TOURS as readonly string[]).includes(value);
}

/**
 * Sections whose one-level drill-down (`/<section>/<id>`: a person's
 * scorecard, a person's Sales Analytics) is the same screen for tours: the
 * parent's tour shows there if it hasn't been seen, and nothing extra.
 */
const DRILL_DOWN_PARENTS: ReadonlySet<string> = new Set<SectionSlug>(["leaderboard", "sales-analytics"]);

/** The 3.35d screen for a path's parts, or null when the path isn't one of them. */
function subScreenTourFor(parts: readonly string[]): TourScreen | null {
  if (parts.length !== 2) return null;
  const sub = `${parts[0]}/${parts[1]}`;
  if (isSubScreenTour(sub)) return sub;
  if (DRILL_DOWN_PARENTS.has(parts[0])) return parts[0] as SectionSlug;
  return null;
}

// ---- end of unit 3.35d ----

// ---- Unit 3.35e (first-run-tours.md rule 12): the overlays and Emails due ----

/**
 * Windows over any screen that have a tour of their own: the email composer,
 * the dialer dock and the Merge duplicates dialog. Like the lead panel
 * (3.35c) none is a path, so `tourScreenFor` never returns them: each starts
 * from its own `OverlayTour` (src/components/tours/overlay-tour.tsx) the
 * first time the window opens. Each key is also the seen-state key. Each
 * tour looks only inside its window, so the build checks its anchors are in
 * the window's own files (`OVERLAY_TOUR_FILES` in src/server/tours-check.ts).
 */
export const OVERLAY_TOURS = ["email-composer", "dialer-dock", "merge-duplicates"] as const;

export type OverlayTour = (typeof OVERLAY_TOURS)[number];

export function isOverlayTour(value: unknown): value is OverlayTour {
  return typeof value === "string" && (OVERLAY_TOURS as readonly string[]).includes(value);
}

/** Only admins can merge (the Merge button on Review is theirs), so only admins get, and count, that tour. */
const ADMIN_ONLY_OVERLAYS: ReadonlySet<OverlayTour> = new Set<OverlayTour>(["merge-duplicates"]);

const OVERLAY_NAMES: Record<OverlayTour, string> = {
  "email-composer": "Write email",
  "dialer-dock": "Dialer",
  "merge-duplicates": "Merge duplicates",
};

/**
 * The Sales inbox's Emails due tab (`/sales-inbox?tab=due`; `/emails-due`
 * redirects there). A screen of its own for tours: `tourScreenFor` maps the
 * path with `tab=due` to it (open question 970); the inbox tab keeps the
 * Sales inbox tour.
 */
export const EMAILS_DUE_TOUR = "emails-due";

/** The 3.35e screen for a path's parts and its `tab` query, or null. */
function tabTourFor(parts: readonly string[], tab: string | null): TourScreen | null {
  return parts.length === 1 && parts[0] === "sales-inbox" && tab === "due" ? EMAILS_DUE_TOUR : null;
}

// ---- end of unit 3.35e ----

/**
 * A screen with a tour: every sidebar section (admin-only ones included), the
 * sidebar's Help entry (the guide at `/help`, which sits below the sections in
 * its own slot, so it isn't in `sections.ts`), every Settings sub-page, a
 * lead's record (`/organizations/<id>`), the screen reps use most, though it
 * isn't in the sidebar, and the lead panel. Unit 3.35d: Import and Add
 * organization too (`SUB_SCREEN_TOURS`).
 *
 * Unit 3.35c (rule 11): `lead-panel` is the slide-over a list row opens, not
 * a path: it has one tour and one seen key whichever list it was opened
 * from, started by `LeadPanelTour` (src/components/tours/lead-panel-tour.tsx)
 * rather than by the path, so `tourScreenFor` never returns it.
 *
 * Unit 3.35e (rule 12): the three overlays (`OVERLAY_TOURS`, started by
 * their own windows, never by the path) and Emails due (`emails-due`, the
 * Sales inbox with `?tab=due`).
 */
export type TourScreen =
  | SectionSlug
  | "help"
  | `settings/${SettingsSubPage}`
  | "lead-record"
  | "lead-panel"
  | SubScreenTour
  | OverlayTour
  | typeof EMAILS_DUE_TOUR;

/** The lead panel's tour key (unit 3.35c). */
export const LEAD_PANEL_TOUR = "lead-panel" satisfies TourScreen;

const ALL_SECTIONS = [...SECTIONS, ...ADMIN_SECTIONS];

export const TOUR_SCREENS: readonly TourScreen[] = [
  ...ALL_SECTIONS.map((s) => s.slug as SectionSlug),
  "help",
  ...(Object.keys(SETTINGS_SUB_PAGES) as SettingsSubPage[]).map((s) => `settings/${s}` as const),
  "lead-record",
  ...SUB_SCREEN_TOURS,
  LEAD_PANEL_TOUR,
  ...OVERLAY_TOURS,
  EMAILS_DUE_TOUR,
];

export function isTourScreen(value: unknown): value is TourScreen {
  return typeof value === "string" && (TOUR_SCREENS as readonly string[]).includes(value);
}

/** Paths under /organizations that are screens of their own, not a lead's record. */
const ORGANIZATION_SUB_SCREENS = new Set(["import", "new"]);

/**
 * The screen a pathname is, or null when it has no tour (a single Help page,
 * anything unknown). Import and Add organization have their own; a person's
 * scorecard (`/leaderboard/<id>`) and Sales Analytics
 * (`/sales-analytics/<id>`) are their parent's screen (unit 3.35d). No
 * hash or trailing slash matters, and of the query only `tab`: the Sales
 * inbox with `tab=due` is Emails due (unit 3.35e). The tab is `tab`, or read
 * from the path's own query when `tab` is left out.
 */
export function tourScreenFor(pathname: string, tab?: string | null): TourScreen | null {
  const [bare, query = ""] = pathname.split("#")[0].split("?");
  if (!bare.startsWith("/") || bare.length > 512) return null;
  const parts = bare.split("/").filter(Boolean);
  const tabTour = tabTourFor(parts, tab === undefined ? new URLSearchParams(query).get("tab") : tab);
  if (tabTour) return tabTour;
  if (parts.length === 1 && parts[0] === "help") return "help";
  if (parts.length === 1) {
    const section = ALL_SECTIONS.find((s) => s.slug === parts[0]);
    return section ? (section.slug as SectionSlug) : null;
  }
  if (parts.length === 2 && parts[0] === "settings" && Object.hasOwn(SETTINGS_SUB_PAGES, parts[1])) {
    return `settings/${parts[1] as SettingsSubPage}`;
  }
  const subScreen = subScreenTourFor(parts);
  if (subScreen) return subScreen;
  if (parts.length === 2 && parts[0] === "organizations" && !ORGANIZATION_SUB_SCREENS.has(parts[1])) return "lead-record";
  return null;
}

/** Whether only admins can open the screen (the Audit log, most Settings sub-pages). */
export function isAdminOnlyScreen(screen: TourScreen): boolean {
  if (isOverlayTour(screen)) return ADMIN_ONLY_OVERLAYS.has(screen);
  if (screen === EMAILS_DUE_TOUR) return false;
  if (screen === "lead-record" || screen === LEAD_PANEL_TOUR || screen === "help" || isSubScreenTour(screen)) return false;
  if (screen.startsWith("settings/")) return SETTINGS_SUB_PAGES[screen.slice("settings/".length) as SettingsSubPage].adminOnly;
  return ALL_SECTIONS.find((s) => s.slug === screen)?.adminOnly === true;
}

/**
 * The screen's name, as the Help panel titles it ("Settings: API keys", "Lead record"); the panel is "Lead panel",
 * the overlays "Write email", "Dialer" and "Merge duplicates", and the Sales inbox's tab "Emails due" (3.35e).
 */
export function tourScreenName(screen: TourScreen): string {
  if (screen === "lead-record") return screenName("/organizations/lead");
  if (screen === LEAD_PANEL_TOUR) return "Lead panel";
  if (isOverlayTour(screen)) return OVERLAY_NAMES[screen];
  if (screen === EMAILS_DUE_TOUR) return "Emails due";
  return screenName(`/${screen}`);
}

/** One step of a tour, as written in `src/tours/`. */
export interface TourStep {
  /** The `data-tour` name of the part this step points at; null for the screen as a whole. */
  anchor: string | null;
  /** A few words: what this part is. */
  title: string;
  /** A sentence or two: what it does and what to do there. */
  body: string;
  /** Only admins see this step (rule 2). */
  admin?: boolean;
  /**
   * Unit 3.35b (rule 10): for a step everyone sees, the text admins see
   * instead, when the part does more for admins (the bell's daily digest).
   * Reps get `body`; admins get this, with the Admins tag. Used where a tour
   * is at the step cap, so the admin part can't be a step of its own.
   */
  adminBody?: string;
}

/** A screen's tour. */
export interface Tour {
  /** The Help page the last step links to (rule 7), as its `/help/<section>/<slug>` path. */
  help: `/help/reps/${string}` | `/help/admins/${string}`;
  steps: readonly TourStep[];
}

/** Every screen's tour; the type makes a missing screen a build error too. */
export type TourCatalog = Record<TourScreen, Tour>;

/** A step as the browser gets it. */
export interface TourStepView {
  anchor: string | null;
  title: string;
  body: string;
  admin: boolean;
}

/** A tour as the browser gets it: only the steps the person's role sees. */
export interface TourView {
  screen: TourScreen;
  name: string;
  steps: TourStepView[];
  help: { href: string; title: string };
}

/** What GET /api/tours answers for one screen. */
export interface TourAnswer {
  /** The person's Tours switch. */
  enabled: boolean;
  /** Whether they have already seen this screen's tour. */
  seen: boolean;
  /** The tour, when it should start now (tours on, not seen); null otherwise. */
  tour: TourView | null;
}

/** The person's own tour settings, for the Tours card on Settings. */
export interface TourSettings {
  enabled: boolean;
  /** How many screens' tours they have seen. */
  seenCount: number;
  /** How many screens have a tour they can open. */
  total: number;
}

/**
 * The steps a role sees: reps the rep steps, admins every step. A step with
 * an `adminBody` shows it to admins, tagged Admins; reps get its `body`.
 */
export function stepsFor(tour: Tour, role: "admin" | "rep"): TourStepView[] {
  return tour.steps
    .filter((s) => role === "admin" || !s.admin)
    .map((s) => {
      const adminText = role === "admin" ? s.adminBody : undefined;
      return { anchor: s.anchor, title: s.title, body: adminText ?? s.body, admin: s.admin === true || adminText !== undefined };
    });
}

/** The screens a role can open, so the count on Settings is about tours they can see. */
export function screensFor(role: "admin" | "rep"): TourScreen[] {
  return TOUR_SCREENS.filter((s) => role === "admin" || !isAdminOnlyScreen(s));
}

/** A stored seen map, whatever was in the column: only known screens with a string time. */
export function parseToursSeen(value: unknown): Partial<Record<TourScreen, string>> {
  const out: Partial<Record<TourScreen, string>> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
    if (isTourScreen(key) && typeof at === "string") out[key] = at;
  }
  return out;
}

export const ANCHOR_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MIN_STEPS = 2;
const MAX_STEPS = 8;
const MAX_TITLE = 60;
const MAX_BODY = 320;

export interface TourCheckInput {
  /** Every `data-tour` name found in the code; null to skip the anchor check (no source at hand). */
  anchors: ReadonlySet<string> | null;
  /**
   * Unit 3.35c: the `data-tour` names in the lead panel's own file. The panel's
   * tour only looks inside the panel, so its anchors must be there, not just
   * somewhere in src/. Null or left out to skip that check.
   */
  panelAnchors?: ReadonlySet<string> | null;
  /** Every Help page: its `/help/...` path and section. */
  helpPages: ReadonlyMap<string, "reps" | "admins">;
  /** The Settings sub-page folders on disk; null to skip that check. */
  settingsSubPages: readonly string[] | null;
  /** Unit 3.35d: the `SUB_SCREEN_TOURS` keys whose `page.tsx` is on disk; null or absent to skip that check. */
  subScreenPages?: readonly string[] | null;
  /**
   * Unit 3.35e: each overlay's `data-tour` names, read from the overlay's own files. An overlay's tour only
   * looks inside its window, so its anchors must be there. Null, absent, or an overlay left out, to skip.
   */
  overlayAnchors?: Partial<Record<OverlayTour, ReadonlySet<string>>> | null;
}

/**
 * Everything wrong with the tours, as sentences; empty when they pass (rule
 * 8). Every screen has a tour of 2 to 8 steps, a rep sees at least two steps
 * on any screen a rep can open, every step has a title and a short body,
 * every anchor is on some screen (the lead panel's in the panel itself, an
 * overlay's in its own files; unit 3.35e), and the last step's Help page
 * exists (a reps page on a screen reps open, so a rep can read it).
 */
export function checkTourCatalog(catalog: Partial<Record<string, Tour>>, input: TourCheckInput): string[] {
  const problems: string[] = [];
  for (const screen of TOUR_SCREENS) {
    const tour = catalog[screen];
    if (!tour) {
      problems.push(
        `${screen}: no tour. Every screen in the sidebar, every Settings sub-page, the lead record, the lead panel, Import, Add organization, Emails due, the email composer, the dialer dock and Merge duplicates need one (src/tours/).`,
      );
      continue;
    }
    const adminOnly = isAdminOnlyScreen(screen);
    if (tour.steps.length < MIN_STEPS || tour.steps.length > MAX_STEPS) {
      problems.push(`${screen}: ${tour.steps.length} steps; a tour has ${MIN_STEPS} to ${MAX_STEPS}.`);
    }
    if (!adminOnly && tour.steps.filter((s) => !s.admin).length < MIN_STEPS) {
      problems.push(`${screen}: reps open this screen, so at least ${MIN_STEPS} steps must be for everyone.`);
    }
    if (adminOnly && tour.steps.some((s) => s.admin)) {
      problems.push(`${screen}: only admins open this screen; don't mark its steps "admin".`);
    }
    tour.steps.forEach((step, i) => {
      const where = `${screen}, step ${i + 1}`;
      if (!step.title.trim()) problems.push(`${where}: no title.`);
      if (step.title.length > MAX_TITLE) problems.push(`${where}: the title is longer than ${MAX_TITLE} characters.`);
      if (!step.body.trim()) problems.push(`${where}: no text.`);
      if (step.body.length > MAX_BODY) problems.push(`${where}: the text is longer than ${MAX_BODY} characters; keep it to a sentence or two.`);
      if (step.adminBody !== undefined) {
        if (!step.adminBody.trim()) problems.push(`${where}: the admins' text is empty.`);
        if (step.adminBody.length > MAX_BODY) problems.push(`${where}: the admins' text is longer than ${MAX_BODY} characters; keep it to a sentence or two.`);
        if (step.admin) problems.push(`${where}: an "admin" step has no separate admins' text; put it in the body.`);
        if (adminOnly) problems.push(`${where}: only admins open this screen; put the admins' text in the body.`);
      }
      if (step.anchor !== null) {
        if (!ANCHOR_NAME.test(step.anchor)) problems.push(`${where}: "${step.anchor}" isn't an anchor name (lower case words joined by hyphens).`);
        else if (input.anchors && !input.anchors.has(step.anchor)) {
          problems.push(`${where}: no element in src/ has data-tour="${step.anchor}".`);
        } else if (screen === LEAD_PANEL_TOUR && input.panelAnchors && !input.panelAnchors.has(step.anchor)) {
          problems.push(`${where}: the lead panel's tour only looks inside the panel, and no element in it has data-tour="${step.anchor}".`);
        } else if (isOverlayTour(screen) && input.overlayAnchors?.[screen] && !input.overlayAnchors[screen].has(step.anchor)) {
          problems.push(`${where}: this tour only looks inside its window, and no element in the window's files has data-tour="${step.anchor}".`);
        }
      }
    });
    const section = input.helpPages.get(tour.help);
    if (!section) problems.push(`${screen}: the Help page ${tour.help} doesn't exist in docs/guide/.`);
    else if (!adminOnly && section !== "reps") problems.push(`${screen}: reps open this screen, so its Help link must be a reps page, not ${tour.help}.`);
  }
  for (const key of Object.keys(catalog)) {
    if (!isTourScreen(key)) problems.push(`${key}: a tour for a screen that doesn't exist.`);
  }
  if (input.settingsSubPages) {
    for (const folder of input.settingsSubPages) {
      if (!Object.hasOwn(SETTINGS_SUB_PAGES, folder)) {
        problems.push(`settings/${folder}: a Settings sub-page with no tour. Add it to SETTINGS_SUB_PAGES in src/lib/tours.ts and write its tour.`);
      }
    }
    for (const listed of Object.keys(SETTINGS_SUB_PAGES)) {
      if (!input.settingsSubPages.includes(listed)) problems.push(`settings/${listed}: listed in SETTINGS_SUB_PAGES but there is no such page.`);
    }
  }
  if (input.subScreenPages) {
    for (const listed of SUB_SCREEN_TOURS) {
      if (!input.subScreenPages.includes(listed)) problems.push(`${listed}: listed in SUB_SCREEN_TOURS but there is no such page.`);
    }
  }
  return problems;
}
