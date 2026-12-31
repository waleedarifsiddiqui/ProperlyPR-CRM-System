import { redirect } from "next/navigation";

/**
 * `/emails-due`: done rule inbox-templates.md 3 puts Emails due on the Sales
 * inbox page, as its second tab, so this address opens that tab instead of a
 * page of its own (unit 5.1). The sidebar no longer links here (unit 5.1b,
 * docs/done/emails-due-sidebar.md); the redirect stays so saved links, and
 * "Emails due" in a person's recent Ctrl+K items, still work.
 *
 * `instant = false`: this page only redirects, so there is nothing to render
 * instantly. Without it, dev-only instant-navigation validation reports the
 * redirect as an error in the overlay
 * (node_modules/next/dist/docs/app/api-reference/file-conventions/route-segment-config/instant.md,
 * "Disabling instant").
 */
export const instant = false;

export default function EmailsDuePage() {
  redirect("/sales-inbox?tab=due");
}
