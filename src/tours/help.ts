import type { Tour } from "@/lib/tours";

/**
 * The tour of the Help guide (`/help`), the last entry in the sidebar (unit
 * 3.35). A single Help page (`/help/<section>/<slug>`) has no tour of its own.
 * See src/tours/work.ts for how a step is written.
 */

export const help: Tour = {
  help: "/help/reps/help-for-this-screen",
  steps: [
    {
      anchor: "page-header",
      title: "The guide",
      body: "How to do each job in the CRM, one page per job. Each page gives the steps, what happens next by itself, and what to do if something went wrong.",
    },
    {
      anchor: "help-search",
      title: "Search the guide",
      body: "Type a word you see on a screen, such as voicemail or import. The list narrows to the matching pages as you type.",
    },
    {
      anchor: "help-pages",
      title: "For reps",
      body: "Every page, grouped by who it is for. Press a page to read it.",
    },
    {
      anchor: "help-pages",
      title: "For admins",
      body: "Admins also get the For admins pages: connections, users, imports and the team's rules. Reps don't see them.",
      admin: true,
    },
    {
      anchor: "help-button",
      title: "Help for this screen",
      body: "On any screen, press Help at the top right for just the pages about that screen, without leaving it.",
    },
  ],
};
