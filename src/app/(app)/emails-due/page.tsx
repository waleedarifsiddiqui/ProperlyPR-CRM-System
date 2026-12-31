import { redirect } from "next/navigation";

/**
 * "Emails due" in the sidebar (unit 5.1): done rule inbox-templates.md 3 puts
 * Emails due on the Sales inbox page, as its second tab, so this entry opens
 * that tab instead of a page of its own.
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
