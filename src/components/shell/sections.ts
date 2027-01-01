/**
 * The sidebar sections, in the order of docs/decisions.md ("Sections"), less
 * "Emails due": the user took it out of the sidebar (unit 5.1b, decisions.md
 * "Sidebar: 'Emails due' link removed") because the Sales inbox's Emails due
 * tab is the way in; `/emails-due` still redirects to that tab.
 * `group` splits the list into runs of related sections (shown with space
 * between them, without labels). `phase` is the roadmap phase that builds the
 * section (docs/roadmap.md); null means "Later".
 */
export type SectionGroup = "work" | "outreach" | "records" | "planning";

export interface Section {
  slug: string;
  href: `/${string}`;
  label: string;
  group: SectionGroup;
  description: string;
  phase: 1 | 2 | 3 | 4 | null;
}

const GROUP_OF: Record<string, SectionGroup> = {
  today: "work",
  overview: "work",
  organizations: "work",
  interested: "work",
  calls: "outreach",
  "sales-analytics": "outreach",
  leaderboard: "outreach",
  "sales-dialer": "outreach",
  "sales-inbox": "outreach",
  meetings: "outreach",
  nurture: "outreach",
  review: "records",
  "do-not-call": "records",
  trash: "records",
  forecast: "planning",
  settings: "planning",
};

const list = [
  {
    slug: "today",
    label: "Today",
    description: "Your calls, follow-ups and agreed call-back times for today, in US Eastern time.",
    phase: 1,
  },
  {
    slug: "overview",
    label: "Overview",
    description: "Today's activity, the pipeline by status, follow-up health and the team goal, each number linking to its list. Reps see their own numbers against the team average.",
    phase: 3,
  },
  {
    slug: "organizations",
    label: "Organizations",
    description: "Every imported organization: import by CSV, search, filter by work tab and rep, assign reps and download CSV.",
    phase: 1,
  },
  {
    slug: "interested",
    label: "Interested leads",
    description: "Leads that want to hear more, with their next step and due date.",
    phase: 1,
  },
  {
    slug: "calls",
    label: "Calls",
    description: "Calls logged by JustCall, with recordings, AI notes and transcripts on each lead.",
    phase: 2,
  },
  {
    slug: "sales-analytics",
    label: "Sales Analytics",
    description: "Call volumes and outcomes by rep and by period.",
    phase: 3,
  },
  {
    // Unit 4.5a (reporting.md 13): built, next to the reporting placeholders.
    slug: "leaderboard",
    label: "Leaderboard",
    description: "Who is ahead today, this week and this month, one goal at a time. Reps see their own rank and the team average.",
    phase: 4,
  },
  {
    slug: "sales-dialer",
    label: "Sales Dialer",
    description: "Work through a list of leads and call them one after another.",
    phase: null,
  },
  {
    slug: "sales-inbox",
    label: "Sales inbox",
    description: "Email and SMS replies from leads, in one place.",
    phase: 4,
  },
  {
    slug: "meetings",
    label: "Meetings",
    description: "Meetings booked with leads on the company meetings calendar: upcoming and past, with how each went.",
    phase: null,
  },
  {
    slug: "nurture",
    label: "Nurture",
    description: "Leads to follow up with again about 90 days after the last contact.",
    phase: null,
  },
  {
    slug: "review",
    label: "Review",
    description: "Records that need attention, each with a reason: wrong number, duplicates, unmatched calls or CSV rows to check.",
    phase: 1,
  },
  {
    slug: "do-not-call",
    label: "Do Not Call",
    description: "Leads marked do-not-call. The app will not call, text or email them, or export them to JustCall.",
    phase: 1,
  },
  {
    slug: "trash",
    label: "Trash",
    description: "Deleted organizations and leads, which can be restored.",
    phase: 1,
  },
  {
    slug: "forecast",
    label: "Forecast",
    description: "Expected deals from the current pipeline.",
    phase: 3,
  },
  {
    slug: "settings",
    label: "Settings",
    description: "Users and roles: approve new sign-ins, add or remove users, and change permissions.",
    phase: 1,
  },
] as const satisfies ReadonlyArray<Omit<Section, "href" | "group">>;

export type SectionSlug = (typeof list)[number]["slug"];

export const SECTIONS: readonly Section[] = list.map((section) => ({
  ...section,
  href: `/${section.slug}` as const,
  group: GROUP_OF[section.slug] ?? "planning",
}));

export function getSection(slug: SectionSlug): Section {
  const section = SECTIONS.find((s) => s.slug === slug);
  if (!section) throw new Error(`Unknown section: ${slug}`);
  return section;
}

/**
 * Sections built so far (phase 1, plus Calls from unit 2.3, the Sales inbox
 * with its Emails due tab from unit 5.1, Meetings from unit 5.6, the
 * Sales Dialer page from unit 2.18, Nurture from unit 3.7d, Forecast from
 * unit 4.4, the Leaderboard from unit 4.5a and the Overview from unit 4.2);
 * the rest are placeholders.
 */
export function isBuilt(section: Section): boolean {
  return (
    section.phase === 1 ||
    section.slug === "today" ||
    section.slug === "calls" ||
    section.slug === "sales-inbox" ||
    section.slug === "meetings" ||
    section.slug === "sales-dialer" ||
    section.slug === "nurture" ||
    section.slug === "forecast" ||
    section.slug === "sales-analytics" ||
    section.slug === "leaderboard" ||
    section.slug === "overview"
  );
}

/** Whether a pathname is inside a section, e.g. /organizations/123 is in Organizations. */
export function isInSection(pathname: string, section: Section): boolean {
  return pathname === section.href || pathname.startsWith(`${section.href}/`);
}
