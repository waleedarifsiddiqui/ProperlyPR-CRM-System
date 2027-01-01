import type { Tour } from "@/lib/tours";

/**
 * Unit 3.35e (first-run-tours.md rule 12): the tours of the windows that open
 * over a screen (the email composer, the dialer dock, Merge duplicates) and
 * of the Sales inbox's Emails due tab. See src/tours/work.ts for how a step
 * is written. An overlay's tour looks for its parts only inside its window,
 * and the build checks its anchors are in the window's own files. A step
 * whose part isn't there right now (no follow-up step on the email, no
 * script for the call, no outcome prompt until the call ends, the summary
 * before a record is picked) shows without a ring, as on every tour.
 */

export const emailComposer: Tour = {
  help: "/help/reps/write-an-email",
  steps: [
    {
      anchor: "composer-status",
      title: "Whether this email can go",
      body: "This line says where the email sends from. When it can't go (the lead is do not email, a contact stop, or the shared mailbox isn't connected) it turns red and says why, and there is no way to send.",
    },
    {
      anchor: "composer-to",
      title: "Who it goes to",
      body: "The lead's working email, the primary contact's. With two or more contacts that have an email, pick the person here. It always goes from Hunza Khan, hunza.k@properlypr.com, whoever writes it.",
    },
    {
      anchor: "composer-template",
      title: "The follow-up step's template",
      body: "Written for a follow-up step, the email starts from the step's template or its AI draft. Replace anything still in curly brackets, and leave the step ticked so sending completes it.",
    },
    {
      anchor: "composer-ai",
      title: "Draft with AI, then check every word",
      body: "The AI drafts the subject and message from the lead's calls, emails and outcomes. The note says what it used. Check every word before you send; Undo puts your own text back.",
    },
    {
      anchor: "composer-message",
      title: "Subject and message",
      body: "Write or edit the subject and the message here. Nothing is sent until you press Send.",
    },
    {
      anchor: "composer-signature",
      title: "The signature is added for you",
      body: "Hunza's signature goes under your message when it is sent. You see it here but can't change it, so don't type one yourself.",
    },
    {
      anchor: "composer-send",
      title: "Send, or keep the draft",
      body: "Press Send, or Ctrl+Enter. Minimise (Esc) keeps the draft in a pill at the bottom right while you move around; Discard throws it away.",
    },
  ],
};

export const dialerDock: Tour = {
  help: "/help/reps/call-a-lead",
  steps: [
    {
      anchor: "dock-status",
      title: "Who you are calling",
      body: "The top line says the lead (or the number) and how the call is going: Ringing, On a call 0:42, Call ended.",
    },
    {
      anchor: "dock-frame",
      title: "Mute and hang up in JustCall's dialer",
      body: "This is JustCall's own dialer. Press call there if the call hasn't started, and use its mute, keypad and hang up buttons. The first time, sign in to JustCall here.",
    },
    {
      anchor: "dock-script",
      title: "The script beside the call",
      body: "While the call rings or is on, its script shows beside the dock (inside it on a smaller screen): the opener, questions to tick as you ask them, and answers to objections. None shows when no script applies.",
    },
    {
      anchor: "dock-outcome",
      title: "How did the call go?",
      body: "When the call ends, the dock asks. Press the outcome, with a short note if you like: that logs the call and sets the next step, as on the lead. Skip if you'll log it later from the lead's Calls.",
    },
    {
      anchor: "dock-minimise",
      title: "The dock stays while you move around",
      body: "Minimise it to the JustCall pill at the bottom right. The call goes on while you open other screens and leads; press the pill to bring the dock back.",
    },
  ],
};

export const mergeDuplicates: Tour = {
  help: "/help/admins/merge-organizations",
  steps: [
    {
      anchor: "merge-intro",
      title: "Two records, one organization",
      body: "Merging keeps one of the two and moves everything from the other onto it. Nothing changes until you press Merge; Cancel leaves both as they are.",
    },
    {
      anchor: "merge-sides",
      title: "Pick the one that wins",
      body: "Choose the record to keep with its round button (it says Keep this one once chosen), usually the one with more history or the right rep. Fields that differ are shaded. The kept one keeps its name, status and filled fields.",
    },
    {
      anchor: "merge-summary",
      title: "What is kept from the other",
      body: "Fields marked Filled from the other are copied in where the kept one is empty. Calls, emails, tasks, notes, meetings and tags move across, and do not call or do not email carries over.",
    },
    {
      anchor: "merge-summary",
      title: "No undo, but a record of it",
      body: "The other goes to Trash with \u201cMerged into\u201d on its timeline, and the kept one's timeline lists what moved and who merged. There is no undo: restoring it from Trash doesn't move anything back.",
    },
    {
      anchor: "merge-confirm",
      title: "Merge into the one you kept",
      body: "The button names the organization you picked. Afterwards the result lists what was filled and moved, and offers to change the status if the other was further along.",
    },
  ],
};

export const emailsDue: Tour = {
  help: "/help/reps/email-step",
  steps: [
    {
      anchor: "emails-due-list",
      title: "The follow-up emails you owe",
      body: "Every email step of a follow-up due today or overdue, most overdue first: email requests, meeting reminders and invitations. A row stays until its email (or invite) is sent.",
    },
    {
      anchor: "emails-due-rep",
      title: "Everyone's, or one rep's",
      body: "You see every rep's emails due. Pick a rep to see only theirs.",
      admin: true,
    },
    {
      anchor: "emails-due-time",
      title: "When it is due",
      body: "The due time in US Eastern, with the lead's own time under it. Overdue ones are red and say how late; the clock keeps running while a row is blocked.",
    },
    {
      anchor: "emails-due-action",
      title: "Send it from here",
      body: "Press Write email: it opens with the step's template, or the AI draft when the row says AI draft ready. Sending completes the step. A row that can't go yet has no button here: a box on it says why and offers the fix, such as Add email.",
    },
    {
      anchor: "emails-due-lead",
      title: "Open the lead",
      body: "Press the organization's name to open the lead in the side panel, with its history, the outcome buttons and Call.",
    },
  ],
};
