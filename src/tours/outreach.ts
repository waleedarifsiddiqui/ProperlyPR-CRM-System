import type { Tour } from "@/lib/tours";

/**
 * Tours for the outreach screens: Calls, Sales Analytics, Leaderboard, Sales
 * Dialer, Sales inbox, Meetings and Nurture (unit 3.35). See src/tours/work.ts
 * for how a step is written.
 */

export const calls: Tour = {
  help: "/help/reps/calls-list",
  steps: [
    {
      anchor: "page-header",
      title: "Every call JustCall reports",
      body: "Newest first: who called whom, when (US Eastern), how long, and how it went. Reps see their own calls and the calls on their leads.",
    },
    {
      anchor: "calls-filters",
      title: "Find a call",
      body: "Search by organization, person or number, then narrow by rep, disposition or day.",
    },
    {
      anchor: "calls-rows",
      title: "Open the lead",
      body: "Press the organization on a row to open its lead, where the call's notes and transcript are.",
    },
    {
      anchor: "calls-from-justcall",
      title: "Recording, AI notes, transcript",
      body: "Shows what JustCall has for the call. They arrive a few minutes after the call ends.",
    },
  ],
};

export const salesAnalytics: Tour = {
  help: "/help/reps/read-your-numbers",
  steps: [
    {
      anchor: "page-header",
      title: "Your numbers",
      body: "Calls, conversions, follow-up, emails and call coaching for a period, next to the team average, and further down how each lead source converts. Admins see every person and the team total. Download CSV or Send to Google Sheet takes the table as it is.",
    },
    {
      anchor: "period-picker",
      title: "Pick the period",
      body: "Today, this week, this month, or your own dates. Days are US Eastern.",
    },
    {
      anchor: "analytics-table",
      title: "The table",
      body: "One row per person, one column per number. On a phone, slide it sideways. Open a row for its eight-week trend.",
    },
    {
      anchor: "analytics-definitions",
      title: "How each number is counted",
      body: "Open this when a number surprises you: it says exactly what is counted and when.",
    },
  ],
};

export const leaderboard: Tour = {
  help: "/help/reps/contests-and-scorecard",
  steps: [
    {
      anchor: "page-header",
      title: "Who is ahead",
      body: "The team ranked on one goal at a time. Reps see their own rank and the team average; admins see everyone.",
    },
    {
      anchor: "leaderboard-picker",
      title: "Period and goal",
      body: "Switch between today, this week and this month, and pick which goal to rank by.",
    },
    {
      anchor: "leaderboard-ranking",
      title: "The ranking",
      body: "Where each person stands for the period you picked. Open a name for that person's scorecard (yours is Your scorecard).",
    },
  ],
};

export const salesDialer: Tour = {
  help: "/help/reps/justcall-and-campaigns",
  steps: [
    {
      anchor: "page-header",
      title: "Sales Dialer campaigns",
      body: "JustCall campaigns that call a list of leads one after another, from the CRM's own records. Reps see the campaigns that hold their leads.",
    },
    {
      anchor: "dialer-campaigns",
      title: "The campaigns",
      body: "Open a campaign to see its leads, who was removed and each lead's last call. Add leads to a campaign from a lead, or tick them on Organizations.",
    },
  ],
};

export const salesInbox: Tour = {
  help: "/help/reps/sales-inbox",
  steps: [
    {
      anchor: "page-header",
      title: "Replies from leads",
      body: "When a lead writes back, the email lands here and on the lead's timeline. You answer it from the CRM.",
    },
    {
      anchor: "inbox-tabs",
      title: "Inbox and Emails due",
      body: "Inbox has the replies. Emails due has the follow-up emails you owe today, with what is blocking any of them.",
    },
    {
      anchor: "inbox-filters",
      title: "Find an email",
      body: "Search sender and subject, or show only the ones nobody has answered.",
    },
    {
      anchor: "inbox-emails",
      title: "Read and answer",
      body: "Press an email to read it beside the list and reply. Unread ones are marked until you open them.",
    },
  ],
};

export const meetings: Tour = {
  help: "/help/reps/manage-a-meeting",
  steps: [
    {
      anchor: "page-header",
      title: "Meetings with leads",
      body: "Meetings on the company meetings calendar, with Hunza as the host, and agreed times still waiting for their invite. Times are US Eastern with the lead's own time.",
    },
    {
      anchor: "meetings-tabs",
      title: "Upcoming and past",
      body: "Upcoming shows what is next, starting with slots that still need an invite. Past is where you log how each meeting went.",
    },
    {
      anchor: "meetings-organizer",
      title: "Booked by",
      body: "Show only the meetings one person booked.",
      admin: true,
    },
    {
      anchor: "meetings-list",
      title: "Each meeting",
      body: "Move or cancel a meeting, or say how it went once it is over. The lead's record has the same controls.",
    },
  ],
};

export const nurture: Tour = {
  help: "/help/reps/nurture",
  steps: [
    {
      anchor: "page-header",
      title: "Leads to check in with later",
      body: "People who aren't ready yet. The CRM plans a check-in about every 90 days, so they stay warm without you having to remember.",
    },
    {
      anchor: "nurture-list",
      title: "Who is next",
      body: "Soonest check-in first, with the last contact and how many check-ins are done. Open a lead to do its check-in or change its status.",
    },
  ],
};
