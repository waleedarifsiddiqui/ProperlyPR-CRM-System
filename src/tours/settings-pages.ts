import type { Tour } from "@/lib/tours";

/**
 * Tours for the Settings sub-pages (unit 3.35). All but "My calls and
 * emails" are for admins only, so their steps aren't marked `admin`. See
 * src/tours/work.ts for how a step is written.
 */

const backToSettings = {
  anchor: "settings-breadcrumb",
  title: "Back to Settings",
  body: "Settings has the rest of the CRM's set-up. This link takes you back to it.",
} as const;

export const apiKeys: Tour = {
  help: "/help/admins/api-and-webhooks",
  steps: [
    {
      anchor: "page-header",
      title: "API keys",
      body: "Keys that let another tool, such as a reporting dashboard, read the CRM's organizations, leads, calls, emails, tasks and team. Nothing can change the CRM through them.",
    },
    {
      anchor: "api-keys-manager",
      title: "Make, use and revoke keys",
      body: "Make one key per tool and copy it straight away: it is shown once. Each key shows when it was last used; revoke it the moment a tool no longer needs it.",
    },
    backToSettings,
  ],
};

export const callsAndEmails: Tour = {
  help: "/help/reps/dock",
  steps: [
    {
      anchor: "page-header",
      title: "Calls and emails from the dock",
      body: "The dock is the JustCall and Email buttons at the bottom right of every page. This page lists what you sent from it to numbers and addresses that aren't on any lead.",
    },
    {
      anchor: "dock-log",
      title: "The list",
      body: "Newest first. Calls and emails to a lead aren't here: they're on that lead's timeline. Admins see everyone's.",
    },
    {
      anchor: "dock",
      title: "The dock",
      body: "Press JustCall to call any number or Email to write to anyone, from any page, without opening a lead first.",
    },
    backToSettings,
  ],
};

export const instantly: Tour = {
  help: "/help/admins/instantly",
  steps: [
    {
      anchor: "page-header",
      title: "Instantly",
      body: "Instantly sends the team's email campaigns. Connected, it reports every campaign email on the lead's timeline.",
    },
    {
      anchor: "instantly-manager",
      title: "Connect and assign campaigns",
      body: "Connect Instantly's events, see what each event does and the latest deliveries, and choose which reps can add leads to each campaign.",
    },
    backToSettings,
  ],
};

export const justcall: Tour = {
  help: "/help/admins/campaign-import",
  steps: [
    {
      anchor: "page-header",
      title: "JustCall campaign import",
      body: "Contacts loaded into a Sales Dialer campaign straight in JustCall aren't in the CRM, so their calls land on Review.",
    },
    {
      anchor: "justcall-import",
      title: "Import a campaign",
      body: "Pick the campaign and import its contacts as leads, so every number has its lead and calls reach it instead of Review.",
    },
    backToSettings,
  ],
};

export const n8n: Tour = {
  help: "/help/admins/n8n",
  steps: [
    {
      anchor: "page-header",
      title: "N8N",
      body: "N8N workflows push research into the CRM: notes, new organizations and empty fields filled in.",
    },
    {
      anchor: "n8n-manager",
      title: "One key per workflow",
      body: "Make a key for each workflow, revoke it when the workflow stops, and see the latest pushes each key made.",
    },
    backToSettings,
  ],
};

export const outreachRemovals: Tour = {
  help: "/help/admins/leaving-outreach",
  steps: [
    {
      anchor: "page-header",
      title: "Leaving outreach",
      body: "When a lead becomes do not call, is paused or goes to Trash, the CRM takes it out of JustCall and Instantly campaigns by itself.",
    },
    {
      anchor: "removals-manager",
      title: "How each removal went",
      body: "The latest removals and whether they worked. Press Retry on a failed one, or queue leads that were blocked before this existed.",
    },
    backToSettings,
  ],
};

export const users: Tour = {
  help: "/help/admins/users",
  steps: [
    {
      anchor: "page-header",
      title: "Users",
      body: "Nobody gets into the CRM until an admin lets them in. This is where you do it.",
    },
    {
      anchor: "users-mailbox",
      title: "The shared mailbox",
      body: "Every email from the CRM goes out from one shared mailbox. This line says whether it is connected.",
    },
    {
      anchor: "users-manager",
      title: "Approve and manage people",
      body: "Approve new sign-ups, add someone ahead of time, change roles and permissions, add sign-in emails, and disable or remove accounts.",
    },
    backToSettings,
  ],
};

export const webhooks: Tour = {
  help: "/help/admins/api-and-webhooks",
  steps: [
    {
      anchor: "page-header",
      title: "Webhooks",
      body: "Addresses the CRM tells when a lead is created, changes status or gets a rep, a call is logged, or a lead replies.",
    },
    {
      anchor: "webhooks-manager",
      title: "Add, test and watch",
      body: "Add an address with the events it wants, press Send test to check it, and see the latest deliveries with their answers. Pause one without deleting it.",
    },
    backToSettings,
  ],
};
