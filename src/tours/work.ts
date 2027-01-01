import type { Tour } from "@/lib/tours";

/**
 * Tours for the work screens: Today, Overview, Organizations, Interested
 * leads and a lead's record (unit 3.35), and the lead panel that a list row
 * opens (unit 3.35c). Each step points at the element with
 * `data-tour="<anchor>"`; `admin: true` steps are for admins only. The last
 * step links to `help`. The build checks every anchor and Help page
 * (src/server/tours-check.ts).
 */

export const today: Tour = {
  help: "/help/reps/work-through-today",
  steps: [
    {
      anchor: "today-header",
      title: "Your day at a glance",
      body: "Today's date and what is overdue, counted two ways: overdue follow-ups (calls, emails, callbacks and meetings) and overdue tasks. Press a count to see only those rows. Below it, today's agreed callbacks and meetings. Times are US Eastern.",
    },
    {
      anchor: "today-work",
      title: "Your work, in the order to do it",
      body: "Missed agreed times first, then overdue tasks, upcoming agreed times, emails to send, follow-up calls and first calls. Each row has the phone number, a Call button and the outcome buttons, so you can log a call without opening the lead.",
    },
    {
      anchor: "today-scope",
      title: "Mine or Everyone",
      body: "Switch to Everyone to see the whole team's list, each row labelled with whose it is. Mine is your own work, as a rep sees it.",
      admin: true,
    },
    {
      anchor: "today-tasks",
      title: "Later and other tasks",
      body: "Tasks due later, and steps paused after a reply. Overdue tasks are higher up, under missed agreed times. Tick one off when it's done.",
    },
    {
      anchor: "today-pace",
      title: "Your pace",
      body: "How you're doing against your goals today, this week and this month, and your streak, under your work. It only shows once an admin has set you a goal.",
    },
    {
      anchor: "search",
      title: "Search, jump to, and the phone's Menu",
      // Unit 3.35d (rule 12): Today is at the 8-step cap, so Ctrl K and the phone's Menu are told in the top bar's step.
      body: "Find any organization, person, phone number or screen and open it in one step. Ctrl K (or / ) opens it from anywhere. On a phone, Search is the magnifier at the top, and Menu at the top right holds every screen in the sidebar.",
    },
    {
      anchor: "bell",
      title: "The bell",
      body: "Your own overdue and due-today tasks, tasks someone gave you, and notifications such as replies and mentions. The number counts those tasks plus what you haven't read yet.",
      // Unit 3.35b (rule 10): Today is at the 8-step cap, so the admin digest is told in this step, for admins only.
      adminBody:
        'Your own overdue and due-today tasks, tasks someone gave you, replies and mentions. As an admin you also get a daily digest: one line per person with overdue follow-ups, such as "Hunza Khan has 4 overdue follow-ups". Press it to open Today filtered to them. Reps see only their own work.',
    },
    {
      anchor: "help-button",
      title: "Help for this screen",
      body: "Opens the Help pages about the screen you're on, without leaving it. Every screen has one, and its own short tour like this.",
    },
  ],
};

export const overview: Tour = {
  help: "/help/reps/overview",
  steps: [
    {
      anchor: "page-header",
      title: "Where you stand today",
      body: "One page with your activity, pipeline, follow-up and goals, each next to the team average. Admins see the whole team and every person.",
    },
    {
      anchor: "overview-activity",
      title: "Today's activity",
      body: "Calls, calls that connected, emails, texts and meetings booked, today and this week. Press a number to open the list behind it.",
    },
    {
      anchor: "overview-follow-up",
      title: "Follow-up health",
      body: "Overdue steps, leads without a next step and replies nobody has answered yet. These are the first things to clear.",
    },
    {
      anchor: "overview-pipeline",
      title: "Pipeline by status",
      body: "How many leads sit in each status. Press a status to open those leads on Organizations.",
    },
    {
      anchor: "overview-goal",
      title: "Goals and leaders",
      body: "The team goal for the period and who is ahead this week. The Leaderboard has the full ranking.",
    },
  ],
};

export const organizations: Tour = {
  help: "/help/reps/find-leads",
  steps: [
    {
      anchor: "page-header",
      title: "Every organization and its lead",
      body: "This is the full list of leads you can see. Add one by hand, import a CSV, or switch between the table and the board from here.",
    },
    {
      anchor: "list-filters",
      title: "Search and filter",
      body: "Search by name, phone or email, then narrow by status, state, rep, due time or tag. The filters stay in the address, so Back and a shared link keep them.",
    },
    {
      anchor: "list-rows",
      title: "Open a lead",
      body: "Press a row to open the lead in the side panel, with Previous and Next to move through this list. Tick rows to change status, assign or send many at once.",
    },
    {
      anchor: "list-saved-views",
      title: "Saved views",
      body: "Save the filters you use every day and get back to them in one click.",
    },
    {
      anchor: "list-download",
      title: "Download CSV or send to a Sheet",
      body: "Download CSV takes exactly what the list shows now; Send to Google Sheet puts the same rows in a new Sheet in your Drive. Do-not-call leads are always left out.",
    },
    {
      anchor: "org-view-switch",
      title: "Table or board",
      body: "The board shows the same leads as columns by status. Drag a card to another column, or use its Move to, to change its status.",
    },
    {
      anchor: "org-import",
      title: "Import a CSV",
      body: "Bring in a spreadsheet of organizations. The CRM checks each row, and rows it isn't sure about go to Review.",
    },
    {
      anchor: "org-assign-unassigned",
      title: "Assign unassigned leads",
      body: "Shares out every lead with no rep using the assignment rules on Settings. You see who gets what before anything changes.",
      admin: true,
    },
  ],
};

export const interested: Tour = {
  help: "/help/reps/interested-leads",
  steps: [
    {
      anchor: "page-header",
      title: "Your warm leads",
      body: "Leads that are interested, or are owed an email, a callback or a meeting. This is the list to clear before cold calls.",
    },
    {
      anchor: "list-filters",
      title: "Narrow the list",
      body: "Search, filter by status, rep or due time. Due today includes anything already late, so nothing slips.",
    },
    {
      anchor: "list-rows",
      title: "What's next on each lead",
      body: "Each row shows what you owe, when it is due (US Eastern) and the agreed time. Press a row to open the lead in the side panel.",
    },
    {
      anchor: "list-download",
      title: "Download CSV or send to a Sheet",
      body: "Download CSV or Send to Google Sheet takes the list as it is filtered now, without do-not-call leads.",
    },
  ],
};

export const leadRecord: Tour = {
  help: "/help/reps/log-a-call",
  steps: [
    {
      anchor: "record-header",
      title: "The lead's record",
      body: "The organization and the person you talk to. Add a task or edit the details from the buttons here.",
    },
    {
      anchor: "record-contact",
      title: "Contacts: call or email",
      body: "Everyone you talk to at this organization, each with their own Call and Email, under the lead's local time. The primary contact's phone and email are the lead's own.",
    },
    {
      anchor: "record-outcome",
      title: "Log what happened",
      body: "After every call, press the outcome: No answer, Voicemail, Email requested, Callback requested, Meeting booked, Not interested or Do not call. That one click sets up the follow-up for you.",
    },
    {
      anchor: "record-work",
      title: "What's next",
      body: "The lead's next step, when it's due and who owns it. If something is owed (an email, a callback, a meeting), it shows here first.",
    },
    {
      anchor: "record-follow-up",
      title: "Follow-up steps",
      body: "The calls and emails the CRM has planned after the last outcome, with their days. They appear on Today when due.",
    },
    {
      anchor: "record-notes",
      title: "Notes",
      body: "Write what they said in your own words. The AI reads your notes when it drafts emails for this lead.",
    },
    {
      anchor: "record-timeline",
      title: "The timeline",
      body: "Everything that happened on this lead, newest first: calls, emails, status changes, notes and comments.",
    },
  ],
};

/**
 * Unit 3.35c (rule 11): the lead panel, the slide-over a list row opens. The
 * same ideas as the record's tour, at the panel's scale and in the panel's
 * order: the pinned top (who, Call and Email, the outcome buttons, the
 * script), then Contacts and Outreach below it, and last the controls that
 * move through the list or close the panel. The anchors are in
 * src/components/leads/lead-slide-over.tsx (the build checks they are there).
 */
export const leadPanel: Tour = {
  help: "/help/reps/open-a-lead",
  steps: [
    {
      anchor: "panel-header",
      title: "The lead at a glance",
      body: "The organization, the person you talk to, the lead's state and its Source: where it came from. New task adds a to-do for this lead. This part stays at the top while you scroll.",
    },
    {
      anchor: "panel-reach",
      title: "Call or email",
      body: "The phone number with Call, and Email to write to them from the CRM. No email yet? Press Add email and type the address in.",
    },
    {
      anchor: "panel-status",
      title: "Log what happened",
      body: "After every call, type a line in the outcome note if you like, then press the outcome: No answer, Voicemail, Callback requested and the rest. That one click sets up the follow-up.",
    },
    {
      anchor: "panel-script",
      title: "The call script",
      body: "When this call has a script, Script opens it here: what to say, with a tick box for each question you ask. It's for calls made in JustCall's own window or app; a call from Call shows it beside the dialer.",
    },
    {
      anchor: "panel-contacts",
      title: "Contacts",
      body: "Everyone you talk to at this organization, each with their own Call and Email. Press Add contact to add a gatekeeper or a second decision maker.",
    },
    {
      anchor: "panel-outreach",
      title: "Outreach and Edit details",
      body: "Whether the lead may be emailed, and where it is in JustCall and Instantly. Edit details changes the organization's name, phone, email and the rest. Keep scrolling for tags, tasks, notes and the timeline.",
    },
    {
      anchor: "panel-nav",
      title: "Next lead, or back to the list",
      body: "Previous and Next move through the list behind the panel, with its filters and sort, without closing it. Close takes you back to the list where you left it.",
    },
  ],
};
