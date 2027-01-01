import { getSection, SECTIONS, ADMIN_SECTIONS } from "@/components/shell/sections";

/**
 * Unit 3.34 (help-for-this-page.md rule 2): the name of the screen a path is,
 * for the Help panel's title ("Help: Organizations"). Sub-screens with a name
 * of their own are listed; any other path under a section takes the
 * section's name, as the sidebar marks it.
 */
const SUB_SCREENS: Record<string, string> = {
  "/organizations/import": "Import organizations",
  "/organizations/new": "Add organization",
  "/settings/api-keys": "Settings: API keys",
  "/settings/calls-and-emails": "Settings: My calls and emails",
  "/settings/instantly": "Settings: Instantly",
  "/settings/justcall": "Settings: JustCall",
  "/settings/n8n": "Settings: N8N",
  "/settings/outreach-removals": "Settings: Leaving outreach",
  "/settings/users": "Settings: Users",
  "/settings/webhooks": "Settings: Webhooks",
};

/** Dynamic pages under a section that are a thing of their own. */
const DEEPER_SCREENS: { prefix: string; name: string }[] = [
  { prefix: "/organizations/", name: "Lead record" },
  { prefix: "/leaderboard/", name: "Scorecard" },
];

export function screenName(path: string): string {
  if (SUB_SCREENS[path]) return SUB_SCREENS[path];
  const deeper = DEEPER_SCREENS.find((d) => path.startsWith(d.prefix) && path.length > d.prefix.length);
  if (deeper) return deeper.name;
  if (path === "/help" || path.startsWith("/help/")) return "Help guide";
  if (path === "/emails-due") return getSection("sales-inbox").label;
  const section = [...SECTIONS, ...ADMIN_SECTIONS].find((s) => path === s.href || path.startsWith(`${s.href}/`));
  return section ? section.label : "This screen";
}
