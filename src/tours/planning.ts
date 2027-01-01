import type { Tour } from "@/lib/tours";

/**
 * Tours for Forecast, Settings and the Audit log (unit 3.35). See
 * src/tours/work.ts for how a step is written.
 */

export const forecast: Tour = {
  help: "/help/reps/forecast",
  steps: [
    {
      anchor: "page-header",
      title: "Deals you can expect to close",
      body: "Built from each lead's deal value and expected close date, weighted by how likely its status is to close. Download CSV or Send to Google Sheet takes it all.",
    },
    {
      anchor: "forecast-cards",
      title: "This month and the next two",
      body: "What could close in each month, and the weighted amount. Press a month to see the leads in it.",
    },
    {
      anchor: "forecast-by-person",
      title: "By person",
      body: "Each rep's months side by side, with the team total. Open a name to see only that person's forecast.",
      admin: true,
    },
    {
      anchor: "forecast-undated",
      title: "Undated deals",
      body: "Deals with a value but no expected close date. Give them a date on the lead so they count in a month.",
    },
  ],
};

export const settings: Tour = {
  help: "/help/reps/your-settings",
  steps: [
    {
      anchor: "page-header",
      title: "Settings",
      body: "Your own account and preferences. Admins also run the team and the CRM's connections from here.",
    },
    {
      anchor: "settings-your-access",
      title: "Your access",
      body: "The account you're signed in with, your role, and whether you can assign reps. Ask an admin to change any of it.",
    },
    {
      anchor: "settings-google-sheets",
      title: "Google Sheets",
      body: "Connect your own Google account once, so you can send any export to a Google Sheet and import leads from a Sheet link. The team's live reporting Sheet is linked here too, once social@properlypr.com has connected it.",
    },
    {
      anchor: "settings-your-details",
      title: "Your details",
      body: "Your own phone number, kept with your account.",
    },
    {
      anchor: "settings-tours",
      title: "Tours",
      body: "Turn these tours off or back on, or press Restart tours to see every screen's tour again from the start.",
    },
    {
      anchor: "settings-calls-and-emails",
      title: "Calls and emails from the dock",
      body: "Calls and emails you made from the dock to numbers and addresses that aren't on any lead.",
    },
    {
      anchor: "settings-users",
      title: "Users and connections",
      body: "Users is where you approve people who sign up, add someone ahead of time, change roles and turn accounts off. N8N, API keys, webhooks, Instantly and JustCall each have their own page beside it, and Leaving outreach shows leads the CRM took out of campaigns.",
      admin: true,
    },
    {
      anchor: "settings-follow-up-times",
      title: "The team's rules",
      body: "The cards below set how the CRM works for everyone: follow-up times and templates, goals, tags, lead rotation, the mailbox and calendar, workflow rules and the full export.",
      admin: true,
    },
  ],
};

export const audit: Tour = {
  help: "/help/admins/audit-log",
  steps: [
    {
      anchor: "page-header",
      title: "Who changed what",
      body: "Every change made through the CRM, newest first: who, what, which record, before and after, and when. Kept forever, and only admins can see it.",
    },
    {
      anchor: "audit-filters",
      title: "Find a change",
      body: "Search a record or action, then narrow by person, kind of action and dates.",
    },
    {
      anchor: "audit-rows",
      title: "Each change",
      body: "Each row says who did it, to which record, and the values before and after where there are any. A lead's own timeline is still on its record.",
    },
    {
      anchor: "audit-download",
      title: "Download CSV",
      body: "Downloads the changes the filters show, newest first.",
    },
  ],
};
